import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decode } from '@toon-format/toon';
import { PersistentPiRpcClient } from '../src/rpc-client.ts';
import { sessionCost, formatCost } from '../src/session-cost.ts';
import { alive, sessionEntries, startMockPi } from './fakes/mock-pi-runtime.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const enabled = process.env.PI_PERSISTENT_SUBAGENTS_E2E === '1';
const text = (result: any) => decode(result.content[0].text) as any;

it('loads and executes the extension command in installed Pi without a model call', {skip: !enabled}, async () => {
  const client = new PersistentPiRpcClient({command:'pi',args:['--no-extensions','-e',root,'--mode','rpc','--no-session','--offline'],cwd:root});
  const errors: unknown[] = [];
  client.onEvent(e=>{if(e.type==='extension_error') errors.push(e);});
  try {
    await client.start();
    const response = await client.request({type:'get_commands'});
    assert.ok((response.data as any).commands.some((c:any)=>c.name==='pworkers'));
    await client.prompt('/pworkers');
    assert.deepEqual(errors,[]);
  } finally {await client.stop();}
});

describe('installed Pi runtime with a local mock model (no paid calls)', {skip: !enabled}, () => {
  it('keeps one process per live worker across turns, steers, interrupts without a phantom result, and resumes the transcript', async () => {
    const pi = await startMockPi();
    try {
      // Default selection: the parent's provider paired with Pi's default model; Pi 1.x rejects a bare --provider.
      const spawned = (await pi.probe('spawn_agent', { task: 'remember MARKER=orchid', name: 'keeper' })).details;
      assert.equal(spawned.model, 'mock-1');
      let waited = text(await pi.probe('wait_agent', { ids: [spawned.id], timeout_ms: 30_000 }));
      assert.deepEqual(waited.agents[0], { id: spawned.id, status: 'idle', outcome: 'completed', result_id: waited.agents[0].result_id, error: null, output: 'ECHO:remember MARKER=orchid' });

      const recall = await pi.probe('send_input', { id: spawned.id, message: 'RECALL' });
      assert.equal(recall.details.disposition, 'started');
      waited = text(await pi.probe('wait_agent', { ids: [spawned.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].output, 'RECALLED:orchid');
      assert.equal((await pi.probe('list_agents')).details[0].pid, spawned.pid, 'the same process serves later turns');

      await pi.probe('send_input', { id: spawned.id, message: 'DELAY=1500 long task' });
      const steer = await pi.probe('send_input', { id: spawned.id, message: 'steered RECALL', mode: 'steer' });
      assert.equal(steer.details.disposition, 'queued');
      waited = text(await pi.probe('wait_agent', { ids: [spawned.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].output, 'RECALLED:orchid');

      await pi.probe('send_input', { id: spawned.id, message: 'DELAY=5000 doomed' });
      await new Promise(r => setTimeout(r, 300));
      const before = (await pi.probe('list_agents')).details[0].completionId;
      await pi.probe('send_input', { id: spawned.id, message: 'after interrupt', mode: 'interrupt' });
      waited = text(await pi.probe('wait_agent', { ids: [spawned.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].output, 'ECHO:after interrupt');
      assert.equal(waited.agents[0].outcome, 'completed');
      assert.notEqual(waited.agents[0].result_id, before);
      assert.equal(waited.additional_results, undefined, 'the aborted run must not surface as a result');

      const failing = await pi.probe('send_input', { id: spawned.id, message: 'FAIL=400 bad request' });
      assert.equal(failing.details.disposition, 'started');
      waited = text(await pi.probe('wait_agent', { ids: [spawned.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].outcome, 'error');
      assert.match(waited.agents[0].error, /400/);

      await pi.probe('send_input', { id: spawned.id, message: 'TOOL=cat /nonexistent-trace-probe' });
      waited = text(await pi.probe('wait_agent', { ids: [spawned.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].output, 'TOOL DONE');
      const trace = await pi.probe('read_agent_trace', { id: spawned.id, max_chars: 1000 });
      const traceText = trace.content[0].text as string;
      assert.ok(traceText.length <= 1000);
      const rows = text(trace).steps;
      assert.deepEqual(rows.slice(-3).map((r: any) => r.kind), ['in', 'err', 'say'], 'a call is paired with its failed result');
      assert.match(rows.at(-2).text, /^bash: cat \/nonexistent-trace-probe ⇒ .*No such file/);
      const errors = text(await pi.probe('read_agent_trace', { id: spawned.id, errors_only: true })).steps;
      assert.deepEqual(errors.map((r: any) => [r.kind, r.text.replace(/^error: .*400.*$/s, 'error 400')]), [['note', 'aborted'], ['note', 'error 400'], ['err', rows.at(-2).text]], 'the interrupted run, the provider error and the failed call');
      const expanded = text(await pi.probe('read_agent_trace', { id: spawned.id, step: rows.at(-2).id }));
      assert.match(expanded.step.text, /"command": "cat \/nonexistent-trace-probe"/);

      const closed = (await pi.probe('close_agent', { id: spawned.id })).details;
      assert.equal(closed.status, 'closed');
      assert.equal(alive(spawned.pid), false);
      const resumed = (await pi.probe('resume_agent', { id: spawned.id })).details;
      assert.notEqual(resumed.pid, spawned.pid);
      assert.equal(resumed.sessionFile, spawned.sessionFile);
      await pi.probe('send_input', { id: spawned.id, message: 'RECALL again' });
      waited = text(await pi.probe('wait_agent', { ids: [spawned.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].output, 'RECALLED:orchid', 'resume keeps the transcript');

      await pi.parent.stop();
      assert.equal(alive(resumed.pid), false, 'parent shutdown leaves no worker process');
    } finally { await pi.close(); }
  });

  it('computes the same session cost as Pi and shows main plus workers in the footer', async () => {
    const pi = await startMockPi();
    try {
      const w = (await pi.probe('spawn_agent', { task: 'cost probe one', reuse: 'one_shot' })).details;
      await pi.probe('wait_agent', { ids: [w.id], timeout_ms: 30_000 });
      await pi.probe('send_input', { id: w.id, message: 'cost probe two' });
      await pi.probe('wait_agent', { ids: [w.id], timeout_ms: 30_000 });
      const closed = (await pi.probe('close_agent', { id: w.id })).details;
      const assistant = (await sessionEntries(w.sessionFile) as any[]).filter(e => e.type === 'message' && e.message.role === 'assistant').map(e => e.message.usage);
      const sum = (key: string) => assistant.reduce((n, u) => n + u[key], 0);
      assert.deepEqual(closed.usage, { input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), turns: assistant.length },
        'worker usage counters must equal the usage Pi stored for the session');
      const piWorker = await pi.sessionStats(w.sessionFile);
      const ours = sessionCost(await sessionEntries(w.sessionFile));
      assert.ok(piWorker.cost > 0);
      assert.ok(Math.abs(ours - piWorker.cost) < 1e-12, `ours ${ours} vs Pi ${piWorker.cost}`);

      await pi.parent.prompt('parent turn so main has a cost');
      await pi.parent.waitForIdle(30_000);
      await new Promise(r => setTimeout(r, 600));
      const main = ((await pi.parent.request({ type: 'get_session_stats' })).data as any).cost;
      assert.ok(main > 0);
      const statuses = pi.events.filter((e: any) => e.type === 'extension_ui_request' && e.method === 'setStatus' && e.statusKey === 'persistent-subagents');
      assert.equal(statuses.at(-1)?.statusText, `Σ ${formatCost(main + piWorker.cost)} · main ${formatCost(main)} · workers ${formatCost(piWorker.cost)}`);
    } finally { await pi.close(); }
  });

  // A bare .pi holding only this file needs no trust decision in Pi, so existing project configs keep working;
  // an explicit decline (--no-approve, as pisec runs, or a saved "no") must keep a repository from configuring workers.
  for (const [trust, trusted] of [['--approve', true], ['none', true], ['--no-approve', false]] as const) {
    it(`${trusted ? 'applies' : 'ignores'} the project config with trust ${trust}`, async () => {
      const pi = await startMockPi({ trust, project: { roles: { scout: { model: 'mock-1', description: 'project role' } } } });
      try {
        const listed = text(await pi.probe('list_agents'));
        assert.deepEqual(listed.roles?.map((r: any) => r.name), trusted ? ['scout'] : undefined);
        const warned = pi.events.some((e: any) => e.type === 'extension_ui_request' && e.method === 'notify' && /does not trust this project/.test(e.message ?? ''));
        assert.equal(warned, !trusted);
      } finally { await pi.close(); }
    });
  }

  it('starts a worker from an agent file: the model sees its body in the system prompt, only its skills and only its tools', async () => {
    const pi = await startMockPi();
    try {
      for (const name of ['probe-skill', 'other-skill']) {
        await mkdir(join(pi.agentDir, 'skills', name), { recursive: true });
        await writeFile(join(pi.agentDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: The ${name} for this test\n---\nBody.\n`);
      }
      await mkdir(join(pi.agentDir, 'agents'), { recursive: true });
      await writeFile(join(pi.agentDir, 'agents', 'marked.md'), '---\ndescription: Answers with the marker\ntools: read\nskills: [probe-skill]\n---\nMARKER=fromagentfile\n');
      const w = (await pi.probe('spawn_agent', { task: 'RECALL', role: 'marked' })).details;
      const settled = await pi.probe('wait_agent', { ids: [w.id], timeout_ms: 30_000 });
      assert.equal(settled.details.statuses[w.id].lastOutput, 'RECALLED:fromagentfile');
      const request = (await pi.llmRequests()).find((r: any) => r.last === 'RECALL');
      assert.deepEqual(request.tools, ['read']);
      assert.match(request.system, /MARKER=fromagentfile/);
      assert.match(request.system, /probe-skill/);
      assert.doesNotMatch(request.system, /other-skill/, 'a worker with skills in its definition must not load discovered skills');
    } finally { await pi.close(); }
  });

  it('compacts an idle worker above its context budget before delivering new input', async () => {
    const pi = await startMockPi();
    try {
      const w = (await pi.probe('spawn_agent', { task: 'small start', context_budget_tokens: 32_768 })).details;
      await pi.probe('wait_agent', { ids: [w.id], timeout_ms: 30_000 });
      await pi.probe('send_input', { id: w.id, message: 'bulk ' + 'x'.repeat(150_000) });
      await pi.probe('wait_agent', { ids: [w.id], timeout_ms: 30_000 });
      const listed = text(await pi.probe('list_agents', { verbose: true })).agents[0];
      assert.ok(listed.context.tokens > 32_768, JSON.stringify(listed.context));
      assert.equal(listed.context.budget, 32_768);
      const sent = await pi.probe('send_input', { id: w.id, message: 'after budget' });
      assert.equal(sent.details.budgetCompaction?.error, undefined, JSON.stringify(sent.details.budgetCompaction));
      assert.ok(sent.details.budgetCompaction.tokensBefore > 32_768);
      const waited = text(await pi.probe('wait_agent', { ids: [w.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].output, 'ECHO:after budget');
      const entries = await sessionEntries(w.sessionFile) as any[];
      assert.equal(entries.filter(e => e.type === 'compaction').length, 1);
    } finally { await pi.close(); }
  });

  it('asks a run over its time budget for what it confirmed, in the same session, and returns that as concluded', async () => {
    const pi = await startMockPi();
    try {
      const w = (await pi.probe('spawn_agent', { task: 'DELAY=8000 long investigation', time_budget_ms: 2_000 })).details;
      const waited = text(await pi.probe('wait_agent', { ids: [w.id], timeout_ms: 30_000 }));
      assert.equal(waited.agents[0].outcome, 'concluded', JSON.stringify(waited.agents[0]));
      assert.match(waited.agents[0].output, /^ECHO:Your time budget for this task \(2 s\) is used up\./);
      assert.equal((await pi.probe('list_agents')).details[0].pid, w.pid, 'the same process answers the conclude prompt');
      const users = (await sessionEntries(w.sessionFile) as any[]).filter(e => e.type === 'message' && e.message.role === 'user');
      assert.deepEqual(users.map(e => String(typeof e.message.content === 'string' ? e.message.content : e.message.content[0].text).slice(0, 16)),
        ['DELAY=8000 long ', 'Your time budget'], 'the conclude prompt follows the task in one session');
    } finally { await pi.close(); }
  });
});
