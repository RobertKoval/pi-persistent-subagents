import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { MAX_TIME_BUDGET_MS, MIN_TIME_BUDGET_MS, WorkerPool, type PiInvocationFactory } from '../src/pool.ts';
import { ERROR_CHARS, stateEvent, type SubagentsStateEvent } from '../src/state-event.ts';

const fakeCli = fileURLToPath(new URL('./fakes/fake-pi-rpc.mjs', import.meta.url));
const pools: WorkerPool[] = [];
afterEach(async () => { await Promise.allSettled(pools.splice(0).map((p) => p.cleanup())); });

async function makePool(options: { concludeTimeoutMs?: number; concludeDelayMs?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'budget-pool-'));
  const log = join(root, 'rpc-log.jsonl');
  const invocationFactory: PiInvocationFactory = (spec) => ({
    command: process.execPath,
    args: [fakeCli, '--mode', 'rpc', '--session', spec.sessionFile],
    cwd: spec.cwd,
    env: { ...spec.env, FAKE_RPC_LOG: log, FAKE_CONCLUDE_DELAY_MS: String(options.concludeDelayMs ?? 0) },
  });
  const pool = new WorkerPool({
    config: { ...structuredClone(DEFAULT_CONFIG), roles: {}, concludeTimeoutMs: options.concludeTimeoutMs ?? DEFAULT_CONFIG.concludeTimeoutMs },
    storageRoot: join(root, 'storage'),
    parentSessionId: 'parent',
    parent: { provider: 'p', model: 'm', thinking: 'low', cwd: root },
    currentDepth: 0,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'agent-dir') },
    invocationFactory,
  });
  await pool.initialize();
  pools.push(pool);
  const prompts = async () => (await readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l).command).filter((c) => c.type === 'prompt').map((c) => c.message as string);
  const aborts = async () => (await readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l).command).filter((c) => c.type === 'abort').length;
  return { pool, prompts, aborts };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('time budget of a run', () => {
  it('asks a run over its budget, in the same process, for what it confirmed, and returns that reply as outcome concluded', async () => {
    const { pool, prompts } = await makePool();
    const spawned = await pool.spawnAgent({ task: '__WAIT_UI__', model: 'm', timeBudgetMs: 1_000 });
    const waited = await pool.waitForAgents({ ids: [spawned.id], until: 'all', timeoutMs: 5_000 });
    const result = waited.statuses[spawned.id]!;
    assert.equal(result.outcome, 'concluded');
    assert.equal(result.status, 'idle');
    assert.equal(result.pid, spawned.pid, 'the worker keeps its process and session');
    assert.match(result.lastOutput ?? '', /^ECHO:Your time budget for this task \(1 s\) is used up\. Stop now/);
    assert.deepEqual((await prompts()).map((m) => m.split(' ').slice(0, 3).join(' ')), ['__WAIT_UI__', 'Your time budget']);
  });

  it('leaves a run that finishes inside its budget alone, also after the budget would have run out', async () => {
    const { pool, prompts, aborts } = await makePool();
    const spawned = await pool.spawnAgent({ task: '__SLOW__', model: 'm', timeBudgetMs: 1_000 });
    await pool.waitForAgents({ ids: [spawned.id], until: 'all', timeoutMs: 5_000 });
    await pause(1_200);
    const agent = pool.getAgent(spawned.id)!;
    assert.equal(agent.outcome, 'completed');
    assert.equal(agent.lastOutput, 'ECHO:__SLOW__');
    assert.deepEqual(await prompts(), ['__SLOW__']);
    assert.equal(await aborts(), 0);
  });

  it('aborts a worker that does not conclude within concludeTimeoutMs, and says why', async () => {
    const { pool } = await makePool({ concludeTimeoutMs: 1_000, concludeDelayMs: 3_000 });
    const spawned = await pool.spawnAgent({ task: '__WAIT_UI__', model: 'm', timeBudgetMs: 1_000 });
    const waited = await pool.waitForAgents({ ids: [spawned.id], until: 'all', timeoutMs: 6_000 });
    const result = waited.statuses[spawned.id]!;
    assert.equal(waited.timedOut, false);
    assert.equal(result.outcome, 'aborted');
    assert.match(result.error ?? '', /did not conclude within 1000 ms/);
  });

  it('lets the parent take over a concluding worker with interrupt; the new run is not cut short by the old limit', async () => {
    const { pool, aborts } = await makePool({ concludeTimeoutMs: 1_000, concludeDelayMs: 3_000 });
    const spawned = await pool.spawnAgent({ task: '__WAIT_UI__', model: 'm', timeBudgetMs: 1_000 });
    await pause(1_300);
    await pool.sendInput(spawned.id, '__WAIT_UI__', 'interrupt');
    const waited = await pool.waitForAgents({ ids: [spawned.id], until: 'all', timeoutMs: 5_000 });
    const result = waited.statuses[spawned.id]!;
    assert.equal(result.outcome, 'completed');
    assert.equal(result.lastOutput, 'ECHO:__WAIT_UI__');
    assert.equal(await aborts(), 2, 'one abort for the budget, one for the interrupt; none from the cancelled conclude limit');
  });

  it('publishes how each run ended on the state event: a new completion id per run, the outcome, and why it failed', async () => {
    const { pool } = await makePool({ concludeTimeoutMs: 1_000, concludeDelayMs: 3_000 });
    const events: SubagentsStateEvent[] = [];
    pool.onStateChange(() => events.push(stateEvent('parent', pool.listAgents(), 6)));
    const spawned = await pool.spawnAgent({ task: '__WAIT_UI__', model: 'm', timeBudgetMs: 1_000 });
    await pool.waitForAgents({ ids: [spawned.id], until: 'all', timeoutMs: 6_000 });
    const failed = events.at(-1)!.agents.find((a) => a.id === spawned.id)!;
    assert.equal(failed.outcome, 'aborted');
    assert.match(failed.error ?? '', /did not conclude within 1000 ms/);
    assert.ok(failed.completionId);
    assert.deepEqual(Object.keys(failed).filter((k) => (failed as Record<string, unknown>)[k] !== undefined).sort(), ['completionId', 'error', 'id', 'model', 'outcome', 'status']);

    await pool.sendInput(spawned.id, '__SLOW__', 'auto');
    await pool.waitForAgents({ ids: [spawned.id], until: 'all', timeoutMs: 5_000 });
    const next = events.at(-1)!.agents.find((a) => a.id === spawned.id)!;
    assert.equal(next.outcome, 'completed');
    assert.notEqual(next.completionId, failed.completionId);
    assert.equal(next.error, undefined);
    assert.ok(events.some((e) => e.agents.some((a) => a.id === spawned.id && a.status === 'running')), 'the run is seen working before it ends');
  });

  it('cuts a worker error on the state event to ERROR_CHARS characters, and keeps one that fits whole', () => {
    const errorOf = (length: number) => stateEvent('parent', [{ id: 'w', status: 'idle', outcome: 'error', completionId: 'c', error: 'e'.repeat(length) }], 6).agents[0]!.error;
    assert.equal(errorOf(ERROR_CHARS - 1), 'e'.repeat(ERROR_CHARS - 1));
    assert.equal(errorOf(ERROR_CHARS), 'e'.repeat(ERROR_CHARS));
    assert.equal(errorOf(ERROR_CHARS + 1), 'e'.repeat(ERROR_CHARS));
    assert.equal(stateEvent('parent', [{ id: 'w', status: 'idle' }], 6).agents[0]!.error, undefined);
  });

  it('accepts budgets from one second to one day and refuses anything outside', async () => {
    const { pool } = await makePool();
    for (const bad of [MIN_TIME_BUDGET_MS - 1, MAX_TIME_BUDGET_MS + 1, 1_500.5]) {
      await assert.rejects(pool.spawnAgent({ task: 'x', model: 'm', timeBudgetMs: bad }), /time budget must be an integer/);
    }
    const low = await pool.spawnAgent({ task: 'x', model: 'm', timeBudgetMs: MIN_TIME_BUDGET_MS });
    await pool.waitForAgents({ ids: [low.id], until: 'all', timeoutMs: 5_000 });
    await assert.rejects(pool.sendInput(low.id, 'y', 'auto', { timeBudgetMs: MAX_TIME_BUDGET_MS + 1 }), /time budget must be an integer/);
    await pool.sendInput(low.id, 'y', 'auto', { timeBudgetMs: MAX_TIME_BUDGET_MS });
    await pool.waitForAgents({ ids: [low.id], until: 'all', timeoutMs: 5_000 });
    assert.equal(pool.getAgent(low.id)!.outcome, 'completed');
  });
});
