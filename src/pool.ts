import { access, mkdir, writeFile } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AgentCatalog, AgentDefinition } from './agents.ts';
import { MAX_CONTEXT_BUDGET_TOKENS, MIN_CONTEXT_BUDGET_TOKENS, type CacheRetention, type PersistentSubagentConfig, type ReusePolicy, type RoleConfig } from './config.ts';
import { PersistentPiRpcClient, type ContextUsage, type PromptDisposition, type RpcEvent } from './rpc-client.ts';
import { WorkerRegistry, type WorkerOutcome, type WorkerRecord, type WorkerStatus, type WorkerUsage } from './registry.ts';
import { resolveWorkerSelection, type ParentSelection, type WorkerSelectionInput } from './selection.ts';

export type SendMode = 'auto' | 'steer' | 'follow_up' | 'interrupt';
export type WaitMode = 'any' | 'all';

export interface PiLaunchSpec {
  sessionFile: string;
  provider?: string;
  model?: string;
  thinking?: string;
  extensions: string[];
  /** File whose contents Pi appends to the worker's system prompt: the body of its agent definition. */
  appendSystemPrompt?: string;
  /** When set, the worker loads exactly these skills and no discovered ones. */
  skills?: string[];
  /** When set, Pi's tool allowlist; empty means no tools. */
  tools?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Environment a worker process can read to learn who it is. Inherited values never leak to nested workers. */
export const WORKER_ENV = {
  depth: 'PI_PERSISTENT_SUBAGENT_DEPTH',
  id: 'PI_PERSISTENT_SUBAGENT_ID',
  name: 'PI_PERSISTENT_SUBAGENT_NAME',
  role: 'PI_PERSISTENT_SUBAGENT_ROLE',
  reuse: 'PI_PERSISTENT_SUBAGENT_REUSE',
} as const;
const PI_CACHE_RETENTION = 'PI_CACHE_RETENTION';

export interface PiInvocation {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type PiInvocationFactory = (spec: PiLaunchSpec) => PiInvocation;

export interface WorkerPoolOptions {
  config: PersistentSubagentConfig;
  storageRoot: string;
  parentSessionId: string;
  parent: ParentSelection;
  currentDepth: number;
  env: NodeJS.ProcessEnv;
  invocationFactory: PiInvocationFactory;
  workerEnv?: (record: WorkerRecord) => NodeJS.ProcessEnv;
  /** Agent definition files, read at every spawn and resume so an edit applies without reloading Pi. */
  agents?: () => Promise<AgentCatalog>;
  observeWorker?: (record: WorkerRecord, sessionId?: string, api?: string) => { event(event: RpcEvent): void; close(): void };
}

/** Bounds of a run's time budget: from one second to one day. */
export const MIN_TIME_BUDGET_MS = 1_000;
export const MAX_TIME_BUDGET_MS = 86_400_000;

/**
 * What a worker is told when its run used up its time budget. It is sent into the same session after the run is
 * aborted, so the worker still has everything it read and ran (Cairn's conclude phase).
 */
export function concludePrompt(budgetMs: number): string {
  const span = budgetMs < 60_000 ? `${Math.round(budgetMs / 1_000)} s` : `${Math.round(budgetMs / 60_000)} min`;
  return [
    `Your time budget for this task (${span}) is used up. Stop now: make no more tool calls and start nothing new.`,
    'Reply with what you established so far, and only that:',
    '- each confirmed finding with its evidence (the command, execution or file it rests on);',
    '- what you tried that did not work;',
    '- what is still open, and the next step you would take.',
    'Mark anything you did not confirm as unconfirmed. This reply is your result for the task.',
  ].join('\n');
}

export interface SpawnAgentInput extends WorkerSelectionInput {
  task: string;
  /** Wall-clock budget of the first run; when it runs out the worker is asked to report what it confirmed. */
  timeBudgetMs?: number;
  name?: string;
  contextBudgetTokens?: number;
  reuse?: ReusePolicy;
  cacheRetention?: CacheRetention;
}

/** Compaction the pool ran because an idle worker exceeded its context budget before new input. */
export interface BudgetCompaction {
  tokensBefore: number;
  budget: number;
  tokensAfter?: number;
  cost?: number;
  error?: string;
}

export interface SendInputResult {
  snapshot: WorkerSnapshot;
  disposition: PromptDisposition;
  compaction?: BudgetCompaction;
}

export interface WorkerSnapshot extends WorkerRecord {
  pid?: number;
  alive: boolean;
  error?: string;
}

export interface WaitResult {
  timedOut: boolean;
  statuses: Record<string, WorkerSnapshot>;
}

interface ManagedWorker {
  lastActivityAt?: number;
  /** Set while an interrupt aborts the current run; that run's settle is superseded, not a result. */
  interrupting: boolean;
  record: WorkerRecord;
  client: PersistentPiRpcClient;
  commandChain: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Fires when the current run's time budget, or the conclude reply's own limit, runs out. */
  budgetTimer?: ReturnType<typeof setTimeout>;
  /** Set from the moment a run over its budget is asked to conclude until that run settles. */
  concluding: boolean;
  error?: string;
  intentionallyClosing: boolean;
  metrics?: { event(event: RpcEvent): void; close(): void };
}

type WorkerListener = (snapshot: WorkerSnapshot) => void;

export class WorkerPool {
  private readonly config: PersistentSubagentConfig;
  private readonly storageRoot: string;
  private readonly parentSessionId: string;
  private parent: ParentSelection;
  private readonly currentDepth: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly invocationFactory: PiInvocationFactory;
  private readonly workerEnv: WorkerPoolOptions['workerEnv'];
  private readonly observeWorker: WorkerPoolOptions['observeWorker'];
  private readonly loadAgents: () => Promise<AgentCatalog>;
  private readonly active = new Map<string, ManagedWorker>();
  private readonly updateListeners = new Set<WorkerListener>();
  private readonly settledListeners = new Set<WorkerListener>();
  private readonly stateListeners = new Set<() => void>();
  private readonly eventListeners = new Set<(id: string, event: RpcEvent) => void>();
  private registry!: WorkerRegistry;
  private sessionDir!: string;
  private initialized = false;
  private shuttingDown = false;
  private cleanupPromise: Promise<void> | null = null;
  private lifecycleChain: Promise<void> = Promise.resolve();

  constructor(options: WorkerPoolOptions) {
    this.workerEnv = options.workerEnv;
    this.observeWorker = options.observeWorker;
    this.config = options.config;
    this.storageRoot = options.storageRoot;
    this.parentSessionId = options.parentSessionId;
    this.parent = options.parent;
    this.currentDepth = options.currentDepth;
    this.env = options.env;
    this.invocationFactory = options.invocationFactory;
    this.loadAgents = options.agents ?? (async () => ({ agents: new Map(), warnings: [], invalid: new Map() }));
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const scope = parentScope(this.parentSessionId);
    const parentDir = join(this.storageRoot, 'parents', scope);
    this.sessionDir = join(parentDir, 'sessions');
    await mkdir(this.sessionDir, { recursive: true });
    this.registry = new WorkerRegistry(join(parentDir, 'registry.json'));
    await this.registry.load();

    const now = Date.now();
    for (const record of this.registry.list()) {
      if (record.status === 'starting' || record.status === 'running' || record.status === 'idle') {
        await this.registry.upsert({
          ...record,
          status: 'closed',
          cacheContinuity: 'cold_process',
          updatedAt: now,
        });
      }
    }
    this.initialized = true;
  }

  updateParent(parent: ParentSelection): void {
    this.parent = { ...parent };
  }

  onUpdate(listener: WorkerListener): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  onSettled(listener: WorkerListener): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  /** Called after every status change of any worker; the listener reads the pool itself (listAgents). */
  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Every RPC event of every live worker, as Pi sent it: for views that follow a worker's conversation. */
  onEvent(listener: (id: string, event: RpcEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  getLastActivityAt(id: string): number | undefined {
    return this.active.get(id)?.lastActivityAt;
  }

  getAgent(id: string): WorkerSnapshot | undefined {
    this.ensureInitialized();
    const active = this.active.get(id);
    if (active) return this.snapshot(active);
    const record = this.registry.get(id);
    return record ? { ...record, alive: false } : undefined;
  }

  listAgents(): WorkerSnapshot[] {
    this.ensureInitialized();
    return this.registry.list().map((record) => {
      const active = this.active.get(record.id);
      return active ? this.snapshot(active) : { ...record, alive: false };
    });
  }

  spawnAgent(input: SpawnAgentInput): Promise<WorkerSnapshot> {
    return this.enqueueLifecycle(() => this.spawnWorker(input));
  }

  private async spawnWorker(input: SpawnAgentInput): Promise<WorkerSnapshot> {
    this.ensureInitialized();
    this.assertCanStartAnother();
    const task = input.task.trim();
    if (!task) throw new Error('Agent task must be non-empty');
    assertTimeBudget(input.timeBudgetMs);

    const resolved = input.role ? await this.resolveRole(input.role) : undefined;
    const role = resolved?.role;
    const definition = resolved?.definition;
    const selection = resolveWorkerSelection(input, this.parent, this.config, role);
    const contextBudgetTokens = input.contextBudgetTokens ?? role?.contextBudgetTokens ?? this.config.contextBudgetTokens;
    if (contextBudgetTokens !== undefined && (!Number.isSafeInteger(contextBudgetTokens) || contextBudgetTokens < MIN_CONTEXT_BUDGET_TOKENS || contextBudgetTokens > MAX_CONTEXT_BUDGET_TOKENS)) {
      throw new Error(`context budget must be an integer between ${MIN_CONTEXT_BUDGET_TOKENS} and ${MAX_CONTEXT_BUDGET_TOKENS} tokens`);
    }
    const reuse = input.reuse ?? role?.reuse ?? this.config.reuse;
    const cacheRetention = input.cacheRetention ?? role?.cacheRetention ?? this.config.cacheRetention;
    const extensions = [...new Set([...this.config.workerExtensions, ...(role?.extensions ?? [])])];
    const id = randomBytes(4).toString('hex');
    const sessionFile = join(this.sessionDir, `${id}.jsonl`);
    const now = Date.now();
    const record: WorkerRecord = {
      id,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      ...(input.role ? { role: input.role } : {}),
      status: 'starting',
      sessionFile,
      ...(selection.provider ? { provider: selection.provider } : {}),
      ...(selection.model ? { model: selection.model } : {}),
      ...(selection.thinking ? { thinking: selection.thinking } : {}),
      cwd: selection.cwd,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
      taskPreview: preview(task),
      lastOutput: null,
      usage: zeroUsage(),
      cacheContinuity: 'warm_process',
      depth: this.currentDepth + 1,
      ...(contextBudgetTokens !== undefined ? { contextBudgetTokens } : {}),
      ...(reuse ? { reuse } : {}),
      ...(cacheRetention ? { cacheRetention } : {}),
      ...(extensions.length ? { extensions } : {}),
      ...(definition ? { agentFile: definition.file, agentSha: definition.sha } : {}),
    };

    const worker = await this.launch(record, definition);
    try {
      worker.record.status = 'running';
      worker.record.updatedAt = Date.now();
      await this.registry.upsert(worker.record);
      const disposition = await worker.client.prompt(task);
      // A handled task (an extension command) starts no run, so no settle will ever mark it idle.
      if (disposition === 'handled' && worker.record.status === 'running') this.markIdleWithoutResult(worker);
      else if (input.timeBudgetMs !== undefined) this.startBudget(worker, input.timeBudgetMs);
      this.emitUpdate(worker);
      this.emitStateChange();
      return this.snapshot(worker);
    } catch (error) {
      worker.error = error instanceof Error ? error.message : String(error);
      worker.record.status = this.shuttingDown ? 'closed' : 'crashed';
      worker.record.cacheContinuity = 'cold_process';
      worker.record.updatedAt = Date.now();
      await this.registry.upsert(worker.record);
      await worker.client.stop().catch(() => undefined);
      worker.metrics?.close();
      this.active.delete(id);
      this.emitStateChange();
      throw error;
    }
  }

  /**
   * `timeBudgetMs` limits the run this input starts or joins: when it runs out, the run is aborted and the worker is
   * asked to report what it confirmed. Without it, a run keeps the budget it already had, if any.
   */
  async sendInput(id: string, message: string, mode: SendMode = 'auto', options: { timeBudgetMs?: number } = {}): Promise<SendInputResult> {
    this.ensureInitialized();
    const worker = this.requireLive(id);
    const text = message.trim();
    if (!text) throw new Error('Agent input must be non-empty');
    if (!['auto', 'steer', 'follow_up', 'interrupt'].includes(mode)) throw new Error(`Unknown send mode ${mode}`);
    assertTimeBudget(options.timeBudgetMs);
    this.clearIdleTimer(worker);
    // Mark busy before any await, so a parallel wait_agent cannot return the previous turn as this input's result.
    const wasIdle = worker.record.status === 'idle';
    if (wasIdle) this.setStatus(worker, 'running');

    let disposition!: PromptDisposition;
    let compaction: BudgetCompaction | undefined;
    try {
      await this.enqueue(worker, async () => {
        if (mode === 'interrupt') {
          // The parent takes over: a conclude in progress, and the old run's budget, end with the aborted run.
          this.clearBudgetTimer(worker);
          worker.concluding = false;
          worker.interrupting = true;
          try { await worker.client.abort(); } finally { worker.interrupting = false; }
        }
        // The budget is checked where Pi itself checks compaction before a new prompt: only on an idle session
        // (idle when queued, idle by now because the run settled meanwhile, or idle after the interrupt's abort).
        if (wasIdle || mode === 'interrupt' || worker.record.status === 'idle') compaction = await this.enforceContextBudget(worker);
        disposition = await worker.client.prompt(text, mode === 'follow_up' ? 'followUp' : 'steer');
      });
    } catch (error) {
      if (wasIdle && worker.record.status === 'running' && worker.client.isAlive()) this.setStatus(worker, 'idle');
      throw error;
    }

    if (disposition === 'handled') {
      if (wasIdle && worker.record.status === 'running') this.markIdleWithoutResult(worker);
    } else {
      if (options.timeBudgetMs !== undefined && !worker.concluding) this.startBudget(worker, options.timeBudgetMs);
      worker.record.taskPreview = preview(text);
      worker.record.lastUsedAt = Date.now();
    }
    worker.record.updatedAt = Date.now();
    await this.registry.upsert(worker.record);
    this.emitUpdate(worker);
    return { snapshot: this.snapshot(worker), disposition, ...(compaction ? { compaction } : {}) };
  }

  /** Live context diagnostics; undefined for workers without a process. */
  async contextUsage(id: string): Promise<ContextUsage | undefined> {
    const worker = this.active.get(id);
    if (!worker?.client.isAlive()) return undefined;
    return (await worker.client.getSessionStats()).contextUsage;
  }

  private async enforceContextBudget(worker: ManagedWorker): Promise<BudgetCompaction | undefined> {
    const budget = worker.record.contextBudgetTokens;
    if (budget === undefined) return undefined;
    const usage = (await worker.client.getSessionStats()).contextUsage;
    // Unknown usage (fresh compaction) or a native window within budget leave Pi's own policy in charge.
    if (!usage || usage.tokens === null || usage.contextWindow <= budget || usage.tokens <= budget) return undefined;
    try {
      const result = await worker.client.compact(this.config.compactionTimeoutMs);
      return {
        tokensBefore: usage.tokens,
        budget,
        ...(result.estimatedTokensAfter !== undefined ? { tokensAfter: result.estimatedTokensAfter } : {}),
        ...(result.cost !== undefined ? { cost: result.cost } : {}),
      };
    } catch (error) {
      // The input is still delivered: an over-budget turn is better than a lost instruction.
      return { tokensBefore: usage.tokens, budget, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private setStatus(worker: ManagedWorker, status: WorkerStatus): void {
    worker.record.status = status;
    worker.record.updatedAt = Date.now();
    void this.registry.upsert(worker.record).catch(() => undefined);
    this.emitUpdate(worker);
    this.emitStateChange();
  }

  private markIdleWithoutResult(worker: ManagedWorker): void {
    this.setStatus(worker, 'idle');
    this.scheduleIdleClose(worker);
  }

  async waitForAgents(options: {
    ids: string[];
    until?: WaitMode;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<WaitResult> {
    this.ensureInitialized();
    const ids = [...new Set(options.ids)];
    if (ids.length === 0) throw new Error('wait_agent ids must be non-empty');
    for (const id of ids) {
      if (!this.getAgent(id)) throw new Error(`Agent ${id} not found`);
    }
    const until = options.until ?? 'any';
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('wait timeout must be positive');

    const isDone = () => {
      const terminal = ids.map((id) => isTurnTerminal(this.getAgent(id)!.status));
      return until === 'all' ? terminal.every(Boolean) : terminal.some(Boolean);
    };

    if (!isDone() && !options.signal?.aborted) {
      await new Promise<void>((resolve) => {
        let finished = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (timer) clearTimeout(timer);
          this.stateListeners.delete(onState);
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onState = () => { if (isDone()) finish(); };
        const onAbort = () => finish();
        this.stateListeners.add(onState);
        options.signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(finish, timeoutMs);
        onState();
      });
    }

    const statuses = Object.fromEntries(ids.map((id) => [id, this.getAgent(id)!]));
    const done = until === 'all'
      ? Object.values(statuses).every((s) => isTurnTerminal(s.status))
      : Object.values(statuses).some((s) => isTurnTerminal(s.status));
    return { timedOut: !done, statuses };
  }

  closeAgent(id: string): Promise<WorkerSnapshot> {
    return this.enqueueLifecycle(() => this.closeWorker(id));
  }

  private async closeWorker(id: string): Promise<WorkerSnapshot> {
    this.ensureInitialized();
    const worker = this.active.get(id);
    if (!worker) {
      const existing = this.registry.get(id);
      if (!existing) throw new Error(`Agent ${id} not found`);
      if (existing.status === 'closed') return { ...existing, alive: false };
      const closed = { ...existing, status: 'closed' as WorkerStatus, cacheContinuity: 'cold_process' as const, updatedAt: Date.now() };
      await this.registry.upsert(closed);
      this.emitStateChange();
      return { ...closed, alive: false };
    }

    this.clearIdleTimer(worker);
    this.clearBudgetTimer(worker);
    worker.concluding = false;
    worker.intentionallyClosing = true;
    await worker.client.stop();
    worker.metrics?.close();
    worker.record.status = 'closed';
    worker.record.cacheContinuity = 'cold_process';
    worker.record.updatedAt = Date.now();
    await this.registry.upsert(worker.record);
    this.active.delete(id);
    const snapshot = { ...worker.record, usage: { ...worker.record.usage }, alive: false };
    this.emitSnapshot(snapshot);
    this.emitStateChange();
    return snapshot;
  }

  resumeAgent(id: string): Promise<WorkerSnapshot> {
    return this.enqueueLifecycle(() => this.resumeWorker(id));
  }

  private async resumeWorker(id: string): Promise<WorkerSnapshot> {
    this.ensureInitialized();
    this.assertCanStartAnother();
    const stale = this.active.get(id);
    let record: WorkerRecord | undefined;
    if (stale) {
      if (stale.client.isAlive()) throw new Error(`Agent ${id} is already live`);
      this.active.delete(id);
      await stale.client.stop().catch(() => undefined);
      record = { ...stale.record, usage: { ...stale.record.usage } };
      await this.registry.upsert(record);
    } else {
      record = this.registry.get(id);
    }
    if (!record) throw new Error(`Agent ${id} not found`);
    if (record.status !== 'closed' && record.status !== 'crashed') throw new Error(`Agent ${id} cannot be resumed from status ${record.status}`);
    try {
      await access(record.sessionFile);
    } catch {
      throw new Error(`Agent ${id} session file is missing: ${record.sessionFile}`);
    }

    // A worker started from an agent file resumes with the file as it is now: an edited prompt applies here.
    let definition: AgentDefinition | undefined;
    if (record.agentFile) {
      definition = (await this.loadAgents()).agents.get(record.role!);
      if (!definition) throw new Error(`Agent ${id} was started from the agent definition "${record.role}" (${record.agentFile}), which no longer exists; restore it to resume this worker`);
    }
    const resumedRecord: WorkerRecord = {
      ...record,
      status: 'starting',
      cacheContinuity: 'cold_process',
      updatedAt: Date.now(),
      ...(definition ? { agentFile: definition.file, agentSha: definition.sha } : {}),
    };
    const worker = await this.launch(resumedRecord, definition);
    worker.record.status = 'idle';
    worker.record.updatedAt = Date.now();
    await this.registry.upsert(worker.record);
    this.emitUpdate(worker);
    this.scheduleIdleClose(worker);
    this.emitStateChange();
    return this.snapshot(worker);
  }

  cleanup(): Promise<void> {
    this.shuttingDown = true;
    return this.cleanupPromise ??= this.cleanupWorkers();
  }

  private async cleanupWorkers(): Promise<void> {
    if (!this.initialized) return;
    // Interrupt startup/prompt waits before draining serialized lifecycle work.
    const stopping = await Promise.allSettled([...this.active.values()].map(worker => {
      worker.intentionallyClosing = true;
      return worker.client.stop();
    }));
    await this.lifecycleChain;
    const closing = await Promise.allSettled([...this.active.keys()].map(id => this.closeWorker(id)));
    const errors = [...stopping, ...closing].filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length) throw new AggregateError(errors, 'Failed to clean up workers');
  }

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleChain.then(operation);
    this.lifecycleChain = result.then(() => undefined, () => undefined);
    return result;
  }

  /** A config role, an agent definition, or both (the config role then overrides the fields it sets). */
  private async resolveRole(name: string): Promise<{ role: RoleConfig; definition?: AgentDefinition }> {
    const configured = this.config.roles[name];
    const catalog = await this.loadAgents();
    const definition = catalog.agents.get(name);
    if (!configured && !definition) {
      const invalid = catalog.invalid.get(name);
      if (invalid) throw new Error(`The agent definition for role "${name}" is invalid: ${invalid}`);
      const known = [...new Set([...Object.keys(this.config.roles), ...catalog.agents.keys()])].sort();
      throw new Error(`Unknown persistent subagent role "${name}". ${known.length ? `Configured roles: ${known.join(', ')}.` : 'No roles are configured; omit role, add roles to persistent-subagents config, or add an agent file in .pi/agents.'}`);
    }
    return { role: { ...definition?.role, ...configured }, ...(definition ? { definition } : {}) };
  }

  private async launch(record: WorkerRecord, definition?: AgentDefinition): Promise<ManagedWorker> {
    if (this.shuttingDown) throw new Error('Worker pool is shutting down');
    const env = workerProcessEnv(this.env, record, this.currentDepth + 1, this.workerEnv?.(record));
    // The prompt Pi appends sits next to the worker's session: it is what this process was started with.
    let appendSystemPrompt: string | undefined;
    if (definition?.prompt) {
      appendSystemPrompt = join(this.sessionDir, `${record.id}.agent.md`);
      await writeFile(appendSystemPrompt, definition.prompt, { encoding: 'utf8', mode: 0o600 });
    }
    const invocation = this.invocationFactory({
      sessionFile: record.sessionFile,
      provider: record.provider,
      model: record.model,
      thinking: record.thinking,
      extensions: record.extensions ?? [],
      ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
      ...(definition?.skills ? { skills: definition.skills } : {}),
      ...(definition?.tools ? { tools: definition.tools } : {}),
      cwd: record.cwd,
      env,
    });
    const client = new PersistentPiRpcClient({
      command: invocation.command,
      args: invocation.args,
      cwd: invocation.cwd ?? record.cwd,
      env: invocation.env ?? env,
      startupTimeoutMs: this.config.startupTimeoutMs,
      commandTimeoutMs: this.config.commandTimeoutMs,
      shutdownGraceMs: this.config.shutdownGraceMs,
    });
    const worker: ManagedWorker = {
      record: { ...record, usage: { ...record.usage } },
      client,
      commandChain: Promise.resolve(),
      concluding: false,
      intentionallyClosing: false,
      interrupting: false,
    };
    this.active.set(record.id, worker);

    client.onEvent((event) => this.handleEvent(worker, event));
    client.onExit((error) => {
      this.clearBudgetTimer(worker);
      worker.concluding = false;
      worker.metrics?.close();
      if (worker.intentionallyClosing) return;
      worker.error = error.message;
      worker.record.status = 'crashed';
      worker.record.cacheContinuity = 'cold_process';
      worker.record.updatedAt = Date.now();
      void this.registry.upsert(worker.record).catch(() => undefined);
      this.emitUpdate(worker);
      this.emitStateChange();
    });

    try {
      const state = await client.start();
      worker.metrics = this.observeWorker?.(record, state.sessionId, state.model?.api);
      if (state.model && typeof state.model === 'object') {
        worker.record.provider = state.model.provider ?? worker.record.provider;
        worker.record.model = state.model.id ?? worker.record.model;
      }
      if (typeof state.thinkingLevel === 'string') worker.record.thinking = state.thinkingLevel;
      await this.registry.upsert(worker.record);
      return worker;
    } catch (error) {
      this.active.delete(record.id);
      throw error;
    }
  }

  private handleEvent(worker: ManagedWorker, event: RpcEvent): void {
    worker.lastActivityAt = Date.now();
    worker.metrics?.event(event);
    for (const listener of [...this.eventListeners]) listener(worker.record.id, event);
    if (event.type === 'agent_start') {
      worker.record.completionId = undefined;
      worker.record.outcome = undefined;
      worker.error = undefined;
      worker.record.lastOutput = null;
      worker.record.status = 'running';
      worker.record.updatedAt = Date.now();
      void this.registry.upsert(worker.record).catch(() => undefined);
      this.emitUpdate(worker);
      this.emitStateChange();
      return;
    }

    if (event.type === 'message_end') {
      const message = event.message as any;
      if (message?.role === 'assistant') {
        // The latest assistant message decides: a retry that succeeds clears an earlier attempt's error.
        if (message.stopReason === 'error') {
          worker.error = typeof message.errorMessage === 'string' ? message.errorMessage : 'Provider request failed';
          worker.record.lastOutput = null;
        } else if (message.stopReason !== 'aborted') {
          worker.error = undefined;
        }
        const text = Array.isArray(message.content)
          ? message.content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('\n')
          : '';
        if (text) worker.record.lastOutput = text;
        const usage = message.usage;
        if (usage && typeof usage === 'object') addUsage(worker.record.usage, usage);
        worker.record.updatedAt = Date.now();
        void this.registry.upsert(worker.record).catch(() => undefined);
        this.emitUpdate(worker);
      }
      return;
    }

    if (event.type === 'agent_settled') {
      if (worker.intentionallyClosing || worker.interrupting || worker.record.status !== 'running') return;
      const outcome: WorkerOutcome = event.aborted === true ? 'aborted' : worker.error ? 'error' : worker.concluding ? 'concluded' : 'completed';
      this.clearBudgetTimer(worker);
      worker.concluding = false;
      worker.record.outcome = outcome;
      worker.record.completionId = randomUUID();
      worker.record.status = 'idle';
      worker.record.cacheContinuity = 'warm_process';
      worker.record.updatedAt = Date.now();
      worker.record.lastUsedAt = worker.record.updatedAt;
      void this.registry.upsert(worker.record).catch(() => undefined);
      const snapshot = this.snapshot(worker);
      for (const listener of [...this.settledListeners]) listener(snapshot);
      this.emitUpdate(worker);
      this.emitStateChange();
      this.scheduleIdleClose(worker);
    }
  }

  private enqueue(worker: ManagedWorker, operation: () => Promise<void>): Promise<void> {
    const result = worker.commandChain.then(operation);
    worker.commandChain = result.catch(() => undefined);
    return result;
  }

  private requireLive(id: string): ManagedWorker {
    const worker = this.active.get(id);
    if (!worker) {
      const record = this.registry.get(id);
      if (record) throw new Error(`Agent ${id} is ${record.status}; resume it before sending input`);
      throw new Error(`Agent ${id} not found`);
    }
    if (worker.record.status === 'crashed' || !worker.client.isAlive()) throw new Error(`Agent ${id} is crashed`);
    return worker;
  }

  private assertCanStartAnother(): void {
    if (this.shuttingDown) throw new Error('Worker pool is shutting down');
    if (this.currentDepth >= this.config.maxDepth) {
      throw new Error(`Persistent subagent depth limit reached (${this.currentDepth}/${this.config.maxDepth})`);
    }
    const liveCount = [...this.active.values()].filter((w) => w.client.isAlive()).length;
    if (liveCount >= this.config.maxAgents) {
      throw new Error(`Persistent subagent agent limit reached (${liveCount}/${this.config.maxAgents}); close an existing agent first`);
    }
  }

  private snapshot(worker: ManagedWorker): WorkerSnapshot {
    return {
      ...worker.record,
      usage: { ...worker.record.usage },
      pid: worker.client.pid(),
      alive: worker.client.isAlive(),
      ...(worker.error ? { error: worker.error } : {}),
    };
  }

  private emitUpdate(worker: ManagedWorker): void {
    const snapshot = this.snapshot(worker);
    this.emitSnapshot(snapshot);
  }

  private emitSnapshot(snapshot: WorkerSnapshot): void {
    for (const listener of [...this.updateListeners]) listener(snapshot);
  }

  private emitStateChange(): void {
    for (const listener of [...this.stateListeners]) listener();
  }

  private scheduleIdleClose(worker: ManagedWorker): void {
    this.clearIdleTimer(worker);
    if (this.config.idleTtlMs <= 0 || worker.record.status !== 'idle') return;
    worker.idleTimer = setTimeout(() => {
      void this.closeAgent(worker.record.id).catch(() => undefined);
    }, this.config.idleTtlMs);
  }

  private startBudget(worker: ManagedWorker, budgetMs: number): void {
    this.clearBudgetTimer(worker);
    worker.budgetTimer = setTimeout(() => this.conclude(worker, budgetMs), budgetMs);
  }

  private clearBudgetTimer(worker: ManagedWorker): void {
    if (!worker.budgetTimer) return;
    clearTimeout(worker.budgetTimer);
    worker.budgetTimer = undefined;
  }

  /**
   * The run used up its budget: abort it and, in the same session, ask for what the worker confirmed. That reply
   * settles as outcome `concluded`. A worker that does not reply within concludeTimeoutMs is aborted for good.
   */
  private conclude(worker: ManagedWorker, budgetMs: number): void {
    worker.budgetTimer = undefined;
    if (worker.record.status !== 'running' || worker.intentionallyClosing || worker.concluding) return;
    worker.concluding = true;
    void this.enqueue(worker, async () => {
      // The run may have settled, or the parent interrupted it, while this waited for its turn.
      if (!worker.concluding || worker.record.status !== 'running' || !worker.client.isAlive()) {
        worker.concluding = false;
        return;
      }
      worker.interrupting = true;
      try { await worker.client.abort(); } finally { worker.interrupting = false; }
      // A run that settled on its own just before the abort has a real result: keep it, ask for nothing.
      if (!worker.concluding || worker.record.status !== 'running') {
        worker.concluding = false;
        return;
      }
      await worker.client.prompt(concludePrompt(budgetMs), 'steer');
      worker.budgetTimer = setTimeout(() => this.giveUpConclude(worker), this.config.concludeTimeoutMs);
    }).catch((error) => {
      worker.concluding = false;
      worker.error = `the run used up its time budget and could not be asked to conclude: ${error instanceof Error ? error.message : String(error)}`;
      this.emitUpdate(worker);
    });
  }

  private giveUpConclude(worker: ManagedWorker): void {
    worker.budgetTimer = undefined;
    if (!worker.concluding || worker.record.status !== 'running') return;
    worker.concluding = false;
    worker.error = `the run used up its time budget and did not conclude within ${this.config.concludeTimeoutMs} ms`;
    void this.enqueue(worker, () => worker.client.abort()).catch(() => undefined);
  }

  private clearIdleTimer(worker: ManagedWorker): void {
    if (!worker.idleTimer) return;
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
  }

  private ensureInitialized(): void {
    if (!this.initialized) throw new Error('WorkerPool.initialize() must be called before use');
  }
}

function workerProcessEnv(base: NodeJS.ProcessEnv, record: WorkerRecord, depth: number, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra };
  for (const key of Object.values(WORKER_ENV)) delete env[key];
  env[WORKER_ENV.depth] = String(depth);
  env[WORKER_ENV.id] = record.id;
  if (record.name) env[WORKER_ENV.name] = record.name;
  if (record.role) env[WORKER_ENV.role] = record.role;
  if (record.reuse) env[WORKER_ENV.reuse] = record.reuse;
  // undefined keeps the inherited environment; an explicit choice always wins over it.
  if (record.cacheRetention === 'long') env[PI_CACHE_RETENTION] = 'long';
  else if (record.cacheRetention === 'default') delete env[PI_CACHE_RETENTION];
  return env;
}

export function parentScope(sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  return `parent-${hash}`;
}

function preview(text: string, max = 120): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function zeroUsage(): WorkerUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
}

function addUsage(total: WorkerUsage, usage: any): void {
  total.input += numeric(usage.input);
  total.output += numeric(usage.output);
  total.cacheRead += numeric(usage.cacheRead);
  total.cacheWrite += numeric(usage.cacheWrite);
  total.turns += 1;
}

function numeric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function isTurnTerminal(status: WorkerStatus): boolean {
  return status === 'idle' || status === 'closed' || status === 'crashed';
}

function assertTimeBudget(budgetMs: number | undefined): void {
  if (budgetMs === undefined) return;
  if (!Number.isSafeInteger(budgetMs) || budgetMs < MIN_TIME_BUDGET_MS || budgetMs > MAX_TIME_BUDGET_MS) {
    throw new Error(`time budget must be an integer between ${MIN_TIME_BUDGET_MS} and ${MAX_TIME_BUDGET_MS} ms`);
  }
}
