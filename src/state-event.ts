import type { WorkerOutcome, WorkerStatus } from './registry.ts';

/**
 * Channel on Pi's shared extension event bus (`pi.events`) where the pool publishes its workers after every
 * status change, and once when it starts. Other extensions read it to know how many workers are working, and how
 * each run ended, without parsing tool output. The payload is a full snapshot, so a listener never has to replay
 * changes: a run has ended when an agent shows a `completionId` the listener has not seen.
 */
export const STATE_EVENT = 'persistent-subagents:state';

export interface StateAgent {
  id: string;
  name?: string;
  status: WorkerStatus;
  model?: string;
  /** How the latest run ended; absent before the first run ends and while a run is under way. */
  outcome?: WorkerOutcome;
  /** New for every run that ends. */
  completionId?: string;
  /** Why the worker failed, when it did (outcome error, or a crashed process); at most ERROR_CHARS characters. */
  error?: string;
}

export interface SubagentsStateEvent {
  /** The Pi session these workers belong to. */
  parentSessionId: string;
  /** How many workers may be alive at once: the `maxAgents` setting. Idle workers hold a slot too. */
  maxAgents: number;
  agents: StateAgent[];
}

export const ERROR_CHARS = 500;

/** Only these fields leave the extension: no task text, output or session paths. */
export function stateEvent(parentSessionId: string, agents: ReadonlyArray<StateAgent>, maxAgents: number): SubagentsStateEvent {
  return {
    parentSessionId,
    maxAgents,
    agents: agents.map(({ id, name, status, model, outcome, completionId, error }) => ({
      id,
      name,
      status,
      model,
      outcome,
      completionId,
      error: error === undefined ? undefined : error.slice(0, ERROR_CHARS),
    })),
  };
}
