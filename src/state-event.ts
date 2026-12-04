import type { WorkerStatus } from './registry.ts';

/**
 * Channel on Pi's shared extension event bus (`pi.events`) where the pool publishes its workers after every
 * status change, and once when it starts. Other extensions read it to know how many workers are working
 * without parsing tool output. The payload is a full snapshot, so a listener never has to replay changes.
 */
export const STATE_EVENT = 'persistent-subagents:state';

export interface SubagentsStateEvent {
  /** The Pi session these workers belong to. */
  parentSessionId: string;
  agents: Array<{ id: string; name?: string; status: WorkerStatus; model?: string }>;
}

export function stateEvent(parentSessionId: string, agents: ReadonlyArray<{ id: string; name?: string; status: WorkerStatus; model?: string }>): SubagentsStateEvent {
  return { parentSessionId, agents: agents.map(({ id, name, status, model }) => ({ id, name, status, model })) };
}
