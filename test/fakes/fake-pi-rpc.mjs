#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const sessionFile = getArg('--session');
const provider = getArg('--provider') ?? 'fake-provider';
const model = getArg('--model') ?? 'fake-model';
let thinkingLevel = getArg('--thinking') ?? 'medium';
const logFile = process.env.FAKE_RPC_LOG;
let isStreaming = false;
let lastAssistantText = null;
let timer = null;
let history = [];
// Queued prompts run inside the current session-level run, as in Pi: one agent_settled after the queue drains.
let steering = [];
let followUps = [];
let contextTokens = Number(process.env.FAKE_CONTEXT_TOKENS ?? 1000);
const contextWindow = Number(process.env.FAKE_CONTEXT_WINDOW ?? 200000);
let compactions = 0;

if (sessionFile) {
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  if (fs.existsSync(sessionFile)) {
    for (const line of fs.readFileSync(sessionFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (item.type === 'fake-turn') {
          history.push(item);
          lastAssistantText = item.response ?? lastAssistantText;
        }
      } catch {}
    }
  }
}

function log(command) {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, command }) + '\n');
}

function write(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function response(cmd, success, data, error) {
  const out = { type: 'response', command: cmd.type, success };
  if (cmd.id) out.id = cmd.id;
  if (data !== undefined) out.data = data;
  if (error !== undefined) out.error = error;
  write(out);
}

function persistTurn(message, text) {
  const item = { type: 'fake-turn', message, response: text };
  history.push(item);
  if (sessionFile) fs.appendFileSync(sessionFile, JSON.stringify(item) + '\n');
}

function complete(message, prefix = 'ECHO') {
  if (message === '__CRASH__') {
    setTimeout(() => process.exit(9), 10);
    return;
  }
  if (message === '__PROVIDER_ERROR__') {
    write({type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage:'The usage limit has been reached',usage:{input:0,output:0,cacheRead:0,cacheWrite:0}}});
    isStreaming=false; write({type:'agent_settled', aborted: false}); return;
  }
  if (message === '__RETRY_THEN_OK__') {
    write({type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage:'overloaded',usage:{input:0,output:0,cacheRead:0,cacheWrite:0}}});
    message = 'recovered';
  }
  let text;
  if (message === '__APP_ATTRIBUTION__') {
    text = process.env.PI_PERSISTENT_OPENROUTER_ATTRIBUTION ?? '{}';
  } else if (message === '__LAUNCH__') {
    // What this process was started with, as an agent definition shapes it.
    const promptFile = getArg('--append-system-prompt');
    text = JSON.stringify({
      model,
      appendedPrompt: promptFile ? fs.readFileSync(promptFile, 'utf8') : null,
      noSkills: args.includes('--no-skills'),
      skills: args.flatMap((a, i) => a === '--skill' ? [args[i + 1]] : []),
      tools: args.includes('--no-tools') ? [] : getArg('--tools')?.split(',') ?? null,
    });
  } else if (message === '__REMEMBER__') {
    text = history.at(-1)?.response ?? 'NOTHING';
  } else {
    text = `${prefix}:${message}`;
  }
  lastAssistantText = text;
  persistTurn(message, text);
  write({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', usage: { input: 10, output: 3, cacheRead: history.length > 1 ? 7 : 0, cacheWrite: 0, totalTokens: 13, cost: { total: 0.001 } } } });
  const next = steering.shift() ?? followUps.shift();
  if (next) {
    timer = setTimeout(() => { timer = null; complete(next.message, next.prefix); }, 15);
    return;
  }
  isStreaming = false;
  write({ type: 'agent_end', messages: [] });
  write({ type: 'agent_settled', aborted: false });
  if (message === '__DUPLICATE_SETTLED__') write({type:'agent_settled', aborted: false});
}

function startTurn(message, prefix = 'ECHO', delay = 15) {
  isStreaming = true;
  write({ type: 'agent_start' });
  timer = setTimeout(() => {
    timer = null;
    complete(message, prefix);
  }, delay);
}

async function handle(cmd) {
  log(cmd);
  switch (cmd.type) {
    case 'get_state':
      response(cmd, true, {
        model: { provider, id: model },
        thinkingLevel,
        isStreaming,
        isCompacting: false,
        sessionFile: sessionFile ?? null,
        sessionId: `fake-${process.pid}`,
        messageCount: history.length * 2,
        pendingMessageCount: 0,
        pid: process.pid,
      });
      break;
    case 'get_last_assistant_text':
      response(cmd, true, { text: lastAssistantText });
      break;
    case 'set_thinking_level':
      thinkingLevel = cmd.level;
      response(cmd, true, {});
      break;
    case 'prompt':
      if (cmd.message === '__WAIT_FOR_ACK__') break;
      if (cmd.message.startsWith('__SET_CONTEXT__:')) {
        contextTokens = Number(cmd.message.slice('__SET_CONTEXT__:'.length));
        response(cmd, true, { disposition: 'handled' });
        break;
      }
      if (cmd.message.startsWith('/')) {
        response(cmd, true, { disposition: 'handled' });
        break;
      }
      if (isStreaming) {
        if (!cmd.streamingBehavior) {
          response(cmd, false, undefined, 'prompt requires streamingBehavior while streaming');
          break;
        }
        response(cmd, true, { disposition: 'queued' });
        if (cmd.streamingBehavior === 'steer') {
          // Steering replaces the remaining work of the current turn in this fake.
          if (timer) { clearTimeout(timer); timer = null; }
          timer = setTimeout(() => { timer = null; complete(cmd.message, 'STEER'); }, 15);
        } else {
          followUps.push({ message: cmd.message, prefix: 'FOLLOW' });
        }
        break;
      }
      response(cmd, true, { disposition: 'started' });
      // FAKE_CONCLUDE_DELAY_MS slows the reply to the pool's conclude prompt (sent after a run used up its time budget).
      const concludeDelay = cmd.message.startsWith('Your time budget') ? Number(process.env.FAKE_CONCLUDE_DELAY_MS ?? 0) : 0;
      // A message starting with __SLOW__ keeps the run going for 350 ms, long enough for a caller's snapshot to see it running.
      startTurn(cmd.message, 'ECHO', concludeDelay || (cmd.message === '__WAIT_UI__' ? 1400 : cmd.message.startsWith('__SLOW__') ? 350 : 15));
      break;
    case 'abort':
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      steering = [];
      followUps = [];
      if (isStreaming) {
        isStreaming = false;
        write({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'PARTIAL' }], stopReason: 'aborted', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } });
        write({ type: 'agent_end', messages: [] });
        // Pi emits the aborted settle before answering abort.
        write({ type: 'agent_settled', aborted: true });
      }
      response(cmd, true, {});
      break;
    case 'get_session_stats':
      response(cmd, true, {
        sessionId: `fake-${process.pid}`,
        cost: history.length * 0.001,
        contextUsage: { tokens: contextTokens, contextWindow, percent: contextTokens / contextWindow * 100 },
      });
      break;
    case 'compact':
      if (history.length === 0) { response(cmd, false, undefined, 'Nothing to compact (session too small)'); break; }
      compactions++;
      response(cmd, true, { tokensBefore: contextTokens, estimatedTokensAfter: 500, usage: { cost: { total: 0.01 } }, compactions });
      contextTokens = 500;
      break;
    default:
      response(cmd, false, undefined, `unknown command: ${cmd.type}`);
  }
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (let line of lines) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    try { handle(JSON.parse(line)); }
    catch (error) { process.stderr.write(`bad json: ${error.message}\n`); }
  }
});

process.on('SIGTERM', () => process.exit(0));
