import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { WorkerPool, type PiInvocationFactory } from '../src/pool.ts';
import { workerChatTarget } from '../src/index.ts';
import { SessionTail, USER_INPUT_PREFIX, WorkerChatView, applyEvent, emptyLive, itemsFromEntry, renderItems, viewport } from '../src/worker-chat.ts';
import { visibleWidth } from '@earendil-works/pi-tui';
import type { RpcEvent } from '../src/rpc-client.ts';

const plain = { fg: (_token: string, text: string) => text };

describe('worker conversation from session entries', () => {
  it('shows the task, the answer, the tool call by its command and the tool output', () => {
    const entries = [
      { type: 'session', version: 3, id: 'x' },
      { type: 'message', message: { role: 'system', content: '', sections: { preamble: 'SYSTEM PROMPT' } } },
      { type: 'message', message: { role: 'user', content: 'find the bug' } },
      { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'thinking', thinking: 'look at main' },
        { type: 'text', text: 'Reading.' },
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls -la /work' } },
      ] } },
      { type: 'message', message: { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'a\nb' }], isError: false } },
      { type: 'usage', kind: 'cache_warm' },
    ];
    const items = entries.flatMap(itemsFromEntry);
    assert.deepEqual(items, [
      { kind: 'input', from: 'parent', text: 'find the bug' },
      { kind: 'thinking', text: 'look at main' },
      { kind: 'text', text: 'Reading.' },
      { kind: 'tool_call', tool: 'bash', summary: 'ls -la /work' },
      { kind: 'tool_result', tool: 'bash', text: 'a\nb', isError: false },
    ]);
  });

  it('tells a line the user wrote in the worker view from the parent\'s input, without the marker', () => {
    const user = itemsFromEntry({ type: 'message', message: { role: 'user', content: `${USER_INPUT_PREFIX}check main.c` } });
    assert.deepEqual(user, [{ kind: 'input', from: 'user', text: 'check main.c' }]);
    assert.deepEqual(renderItems(user, emptyLive(), 80, plain), ['', 'you › check main.c']);
  });

  it('passes no terminal control sequence from tool output, answers or tool names to the screen, and keeps line breaks', () => {
    const hostile = 'ok\x1b]52;c;ZXZpbA==\x07\x1b[2J\x9b31m\x00 done\nnext\tline';
    const items = [
      ...itemsFromEntry({ type: 'message', message: { role: 'toolResult', toolName: 'bash\x1b]0;title\x07', content: [{ type: 'text', text: hostile }] } }),
      ...itemsFromEntry({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: hostile }, { type: 'toolCall', name: 'bash', arguments: { command: hostile } }] } }),
    ];
    const live = emptyLive();
    applyEvent(live, { type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: hostile }] } });
    const screen = renderItems(items, live, 200, plain).join('\n');
    assert.doesNotMatch(screen, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/, 'a control character reached the screen');
    assert.match(screen, /ok\s+31m\s+done\nnext  line/, 'visible text and the line break survive');
  });

  it('keeps three lines of tool output whole and cuts the fourth into a count', () => {
    const result = (text: string) => itemsFromEntry({ type: 'message', message: { role: 'toolResult', toolName: 'read', content: [{ type: 'text', text }], isError: true } })[0];
    assert.deepEqual(result('1\n2\n3'), { kind: 'tool_result', tool: 'read', text: '1\n2\n3', isError: true });
    assert.deepEqual(result('1\n2\n3\n4'), { kind: 'tool_result', tool: 'read', text: '1\n2\n3\n… (+1 lines)', isError: true });
  });

  it('marks a failed or aborted answer, and a compaction', () => {
    const failed = itemsFromEntry({ type: 'message', message: { role: 'assistant', stopReason: 'error', errorMessage: 'rate limited', content: [] } });
    const aborted = itemsFromEntry({ type: 'message', message: { role: 'assistant', stopReason: 'aborted', content: [] } });
    assert.deepEqual(failed, [{ kind: 'note', text: 'error: rate limited' }]);
    assert.deepEqual(aborted, [{ kind: 'note', text: 'aborted' }]);
    assert.deepEqual(itemsFromEntry({ type: 'compaction', summary: 'SECRET SUMMARY' }), [{ kind: 'note', text: 'context compacted' }]);
  });
});

describe('session file tail', () => {
  it('returns only what was appended since the last read, and holds back a line until it is complete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chat-tail-'));
    const file = join(dir, 's.jsonl');
    const tail = new SessionTail(file);
    assert.deepEqual(await tail.read(), [], 'a session file that does not exist yet reads as empty');
    await writeFile(file, '{"n":1}\n{"n":');
    assert.deepEqual(await tail.read(), [{ n: 1 }]);
    assert.deepEqual(await tail.read(), []);
    await appendFile(file, '2}\n');
    assert.deepEqual(await tail.read(), [{ n: 2 }]);
  });

  it('starts over when the file was replaced by a shorter one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chat-tail-'));
    const file = join(dir, 's.jsonl');
    const tail = new SessionTail(file);
    await writeFile(file, '{"n":1}\n{"n":2}\n');
    await tail.read();
    await writeFile(file, '{"n":3}\n');
    assert.deepEqual(await tail.read(), [{ n: 3 }]);
  });
});

describe('live state between session writes', () => {
  it('shows the streamed answer and running tools, and asks for a re-read when a message or tool finishes', () => {
    const live = emptyLive();
    assert.equal(applyEvent(live, { type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } }), false);
    assert.equal(applyEvent(live, { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'make' } }), false);
    assert.deepEqual(renderItems([], live, 80, plain), ['partial', '▸ bash make (running)']);
    assert.equal(applyEvent(live, { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash' }), true);
    assert.equal(applyEvent(live, { type: 'message_end', message: { role: 'assistant' } }), true);
    assert.deepEqual(renderItems([], live, 80, plain), []);
  });
});

describe('viewport', () => {
  const lines = ['1', '2', '3', '4', '5'];
  it('shows the newest lines, and scrolls no further than the oldest line', () => {
    assert.deepEqual(viewport(lines, 2, 0), { lines: ['4', '5'], fromBottom: 0 });
    assert.deepEqual(viewport(lines, 2, 2), { lines: ['2', '3'], fromBottom: 2 });
    assert.deepEqual(viewport(lines, 2, 3), { lines: ['1', '2'], fromBottom: 3 });
    assert.deepEqual(viewport(lines, 2, 4), { lines: ['1', '2'], fromBottom: 3 });
  });
  it('shows everything without scrolling when the conversation fits', () => {
    assert.deepEqual(viewport(lines, 5, 1), { lines, fromBottom: 0 });
    assert.deepEqual(viewport(lines, 6, 0), { lines, fromBottom: 0 });
  });
});

const fakeCli = fileURLToPath(new URL('./fakes/fake-pi-rpc.mjs', import.meta.url));
const pools: WorkerPool[] = [];
afterEach(async () => { await Promise.allSettled(pools.splice(0).map((p) => p.cleanup())); });

async function makePool(): Promise<WorkerPool> {
  const root = await mkdtemp(join(tmpdir(), 'chat-pool-'));
  const invocationFactory: PiInvocationFactory = (spec) => ({
    command: process.execPath,
    args: [fakeCli, '--mode', 'rpc', '--session', spec.sessionFile],
    cwd: spec.cwd,
    env: spec.env,
  });
  const pool = new WorkerPool({
    config: { ...structuredClone(DEFAULT_CONFIG), roles: {} },
    storageRoot: join(root, 'storage'),
    parentSessionId: 'parent',
    parent: { provider: 'p', model: 'm', thinking: 'low', cwd: root },
    currentDepth: 0,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'agent-dir') },
    invocationFactory,
  });
  await pool.initialize();
  pools.push(pool);
  return pool;
}

function answerOf(event: RpcEvent): string | undefined {
  const message = event.message as any;
  return event.type === 'message_end' && message?.role === 'assistant' ? message.content?.[0]?.text : undefined;
}

describe('writing to a worker from its view', () => {
  it('delivers the user line to that worker marked as the user\'s, and the view sees only that worker\'s events', async () => {
    const pool = await makePool();
    const a = await pool.spawnAgent({ task: 'first', model: 'm' });
    const b = await pool.spawnAgent({ task: 'second', model: 'm' });
    await pool.waitForAgents({ ids: [a.id, b.id], until: 'all', timeoutMs: 5000 });
    const target = workerChatTarget(pool, a.id);
    assert.equal(target.canSend(), true);

    const seen: string[] = [];
    const off = target.onEvent((event) => { const text = answerOf(event); if (text) seen.push(text); });
    await target.send('look at main.c');
    await pool.sendInput(b.id, 'other worker', 'auto');
    await pool.waitForAgents({ ids: [a.id, b.id], until: 'all', timeoutMs: 5000 });
    off();

    assert.deepEqual(seen, [`ECHO:${USER_INPUT_PREFIX}look at main.c`]);
  });

  it('refuses to send once the worker has no process', async () => {
    const pool = await makePool();
    const a = await pool.spawnAgent({ task: 'first', model: 'm' });
    await pool.waitForAgents({ ids: [a.id], until: 'all', timeoutMs: 5000 });
    await pool.closeAgent(a.id);
    assert.equal(workerChatTarget(pool, a.id).canSend(), false);
  });
});

describe('worker chat view', () => {
  async function view(options: { canSend: boolean; lines: string[] }) {
    const dir = await mkdtemp(join(tmpdir(), 'chat-view-'));
    const file = join(dir, 's.jsonl');
    await writeFile(file, options.lines.join('\n') + '\n');
    let closed = 0;
    const tui: any = { terminal: { rows: 12, columns: 30 }, requestRender() {} };
    const target = {
      id: 'w1', label: 'w1 · reviewer', sessionFile: file,
      status: () => 'idle', canSend: () => options.canSend, send: async () => 'sent (started)',
      onEvent: () => () => {}, onUpdate: () => () => {},
    };
    const v = new WorkerChatView(target, tui, plain, () => { closed++; });
    await v.refresh();
    return { v, closed: () => closed };
  }

  it('fits every line into the width, however long the conversation lines are', async () => {
    const long = 'word '.repeat(60);
    const { v } = await view({ canSend: true, lines: [
      JSON.stringify({ type: 'message', message: { role: 'user', content: long } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: long } }] } }),
    ] });
    for (const width of [20, 29, 30]) {
      const lines = v.render(width);
      for (const line of lines) assert.ok(visibleWidth(line) <= width, `line wider than ${width}: ${JSON.stringify(line)}`);
      assert.ok(lines.length <= 12, 'the view must not be taller than the terminal');
    }
  });

  it('closes on Esc, and tells the user why a line to a worker without a process was not sent', async () => {
    const { v, closed } = await view({ canSend: false, lines: [] });
    for (const ch of 'hi') v.handleInput(ch);
    v.handleInput('\r');
    assert.match(v.render(80).join("\n"), /resume it \(resume_agent\) before writing/);
    v.handleInput('\x1b');
    assert.equal(closed(), 1);
  });
});
