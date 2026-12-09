import { open } from 'node:fs/promises';
import { encode } from '@toon-format/toon';
import { USER_INPUT_PREFIX, clip, safeText, summarizeArgs, textOf } from './worker-chat.ts';

/**
 * A worker's conversation as steps its parent can read without filling its own context: no thinking, a tool call
 * paired with its result, every field clipped. Steps carry session entry ids, so a step can be expanded and the
 * trace paged by id.
 */
export type TraceStep =
  | { kind: 'in'; id: string; from: 'parent' | 'user'; text: string }
  | { kind: 'say'; id: string; text: string }
  | { kind: 'call'; id: string; tool: string; args: unknown; result: CallResult }
  | { kind: 'note'; id: string; text: string; error: boolean };

/**
 * Where a tool call stands. Pi records a result for every call it executes, an aborted one included ("Operation
 * aborted"); a call gets none when its message was cut off while streaming or the process died. So a call is `cut`
 * once its message ended in an error or abort, a later message or compaction came without its result, or the worker
 * is no longer working; a result that arrives after all still settles it.
 */
export type CallResult = { state: 'running' } | { state: 'cut' } | { state: 'done'; text: string; isError: boolean };

/** How a step shows in a trace page. */
export type RowKind = 'in' | 'say' | 'ok' | 'err' | 'run' | 'cut' | 'note';

export interface TraceLimits {
  input: number;
  say: number;
  args: number;
  result: number;
  error: number;
}

export const DEFAULT_LIMITS: TraceLimits = { input: 300, say: 400, args: 160, result: 160, error: 400 };
export const DEFAULT_MAX_CHARS = 4_000;
export const MIN_MAX_CHARS = 1_000;
export const MAX_MAX_CHARS = 16_000;
/** Length of the worker error a page header carries. */
export const HEADER_ERROR_CHARS = 300;

export interface WorkerHeader {
  id: string;
  status: string;
  outcome: string | null;
  error: string | null;
}

export function workerHeader(worker: { id: string; status: string; outcome?: string; error?: string }): WorkerHeader {
  return { id: worker.id, status: worker.status, outcome: worker.outcome ?? null, error: worker.error ? clip(worker.error, HEADER_ERROR_CHARS) : null };
}

/** Where a page starts: the newest steps, the steps before a step id, or the steps after one. */
export type PageFrom = { at: 'tail' } | { at: 'before'; id: string } | { at: 'after'; id: string };

export interface PageRequest {
  from: PageFrom;
  errorsOnly: boolean;
  maxChars: number;
  limits?: TraceLimits;
}

export interface Page {
  text: string;
  /**
   * On a page that reaches the newest step: pass as `after` to follow the worker. It stops before the first call
   * still running, so that call comes again with its result. Null when the very first step is still running.
   */
  follow: string | null;
  /** Pass as `before` for the steps before this page; null when there are none. */
  older: string | null;
  /** Pass as `after` for the steps after this page; null when there are none. */
  newer: string | null;
  shown: number;
}

/**
 * Session entries of a JSONL file as a trace needs them, read line by line: a session can outgrow the longest string
 * V8 holds. Thinking and image data, most of a large session and never shown, are dropped as each line is read, so
 * the parent does not hold them. A line that does not parse (the one a worker is writing) is skipped. A missing file
 * has no entries yet.
 */
export async function readTraceEntries(sessionFile: string): Promise<any[]> {
  let handle;
  try {
    handle = await open(sessionFile, 'r');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const entries: any[] = [];
  try {
    for await (const line of handle.readLines({ encoding: 'utf8' })) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        // A partial last line or a damaged one: neither belongs to the conversation.
        continue;
      }
      entries.push(slim(entry));
    }
  } finally {
    await handle.close();
  }
  return entries;
}

/** An entry without the parts a trace never shows: thinking, and the data of images (they show as [image]). */
function slim(entry: any): any {
  const content = entry?.type === 'message' ? entry.message?.content : undefined;
  if (!Array.isArray(content)) return entry;
  entry.message.content = content
    .filter((part: any) => part?.type !== 'thinking')
    .map((part: any) => (part?.type === 'image' ? { type: 'image' } : part));
  return entry;
}

/**
 * The entries of the active branch, root first. Pi takes the last entry of the file as the leaf when it loads a
 * session (SessionManager._buildIndex), so the branch is the parent chain of the last entry with an id.
 */
export function activeBranch(entries: readonly any[]): any[] {
  const byId = new Map<string, any>();
  let leaf: any;
  for (const entry of entries) {
    if (entry?.type === 'session' || typeof entry?.id !== 'string') continue;
    byId.set(entry.id, entry);
    leaf = entry;
  }
  const branch: any[] = [];
  const seen = new Set<string>();
  for (let entry = leaf; entry; entry = typeof entry.parentId === 'string' ? byId.get(entry.parentId) : undefined) {
    if (seen.has(entry.id)) throw new Error(`Session tree has a cycle at entry ${entry.id}`);
    seen.add(entry.id);
    branch.push(entry);
  }
  return branch.reverse();
}

/**
 * Steps of a branch, oldest first, with full values. Ids never change as the worker goes on, so a page's ids stay
 * valid cursors: a step from an entry takes its id, a later text run of the same assistant message `<id>.t<k>`, its
 * tool calls `<id>.<n>` and its error or abort note `<id>.e`. A result without its call takes the result's id.
 */
export function traceSteps(branch: readonly any[], worker: { working: boolean }): TraceStep[] {
  const steps: TraceStep[] = [];
  type Call = Extract<TraceStep, { kind: 'call' }>;
  /** Calls without a result yet, by tool call id, with the entry that made them. */
  const pending = new Map<string, { call: Call; entry: string }>();
  /**
   * Cuts the calls of earlier entries that are still waiting. Only a new message or a compaction shows that the run
   * those calls belong to is over; an extension's note can land while tools execute.
   */
  const settle = (entry: string) => {
    for (const p of pending.values()) if (p.entry !== entry && p.call.result.state === 'running') p.call.result = { state: 'cut' };
  };
  const push = (step: TraceStep) => { steps.push(step); };
  for (const entry of branch) {
    const id = String(entry.id);
    if (entry.type === 'compaction' || entry.type === 'branch_summary') settle(id);
    if (entry.type === 'compaction') push({ kind: 'note', id, text: 'context compacted', error: false });
    else if (entry.type === 'branch_summary') push({ kind: 'note', id, text: `branch summary: ${safeText(String(entry.summary ?? ''))}`, error: false });
    else if (entry.type === 'custom_message') {
      if (entry.display) push({ kind: 'note', id, text: textOf(entry.content), error: false });
    } else if (entry.type === 'message') {
      const message = entry.message;
      if (message?.role === 'user' || message?.role === 'assistant') settle(id);
      if (message?.role === 'user') {
        const text = textOf(message.content);
        if (!text) continue;
        push(text.startsWith(USER_INPUT_PREFIX)
          ? { kind: 'in', id, from: 'user', text: text.slice(USER_INPUT_PREFIX.length) }
          : { kind: 'in', id, from: 'parent', text });
      } else if (message?.role === 'assistant' && Array.isArray(message.content)) {
        const calls: Call[] = [];
        let said: Extract<TraceStep, { kind: 'say' }> | undefined;
        let runs = 0;
        for (const part of message.content) {
          if (part?.type === 'text' && part.text) {
            const text = safeText(String(part.text));
            if (said) said.text += `\n${text}`;
            else push(said = { kind: 'say', id: runs++ === 0 ? id : `${id}.t${runs - 1}`, text });
          } else if (part?.type === 'toolCall') {
            said = undefined;
            const call: Call = { kind: 'call', id: `${id}.${calls.length}`, tool: safeText(String(part.name)), args: part.arguments, result: { state: 'running' } };
            calls.push(call);
            push(call);
            if (typeof part.id === 'string') pending.set(part.id, { call, entry: id });
          }
        }
        const failed = message.stopReason === 'error' ? `error: ${safeText(String(message.errorMessage ?? 'provider request failed'))}` : message.stopReason === 'aborted' ? 'aborted' : undefined;
        if (failed) {
          for (const call of calls) if (call.result.state === 'running') call.result = { state: 'cut' };
          push({ kind: 'note', id: `${id}.e`, text: failed, error: true });
        }
      } else if (message?.role === 'toolResult') {
        const result: CallResult = { state: 'done', text: textOf(message.content), isError: message.isError === true };
        const waiting = typeof message.toolCallId === 'string' ? pending.get(message.toolCallId) : undefined;
        if (waiting) {
          pending.delete(message.toolCallId);
          waiting.call.result = result;
        } else {
          push({ kind: 'call', id, tool: safeText(String(message.toolName)), args: undefined, result });
        }
      }
    }
  }
  if (!worker.working) settle('');
  return steps;
}

export function rowKind(step: TraceStep): RowKind {
  if (step.kind !== 'call') return step.kind;
  switch (step.result.state) {
    case 'running': return 'run';
    case 'cut': return 'cut';
    case 'done': return step.result.isError ? 'err' : 'ok';
  }
}

function isErrorStep(step: TraceStep): boolean {
  return (step.kind === 'call' && step.result.state === 'done' && step.result.isError) || (step.kind === 'note' && step.error);
}

/** One step as a single clipped line of a page. */
export function rowText(step: TraceStep, limits: TraceLimits = DEFAULT_LIMITS): string {
  switch (step.kind) {
    case 'in':
      return clip(`${step.from === 'user' ? '(from the user) ' : ''}${step.text.trim()}`, limits.input);
    case 'say':
      return clip(step.text.trim(), limits.say);
    case 'note':
      return clip(step.text.trim(), limits.say);
    case 'call': {
      const args = summarizeArgs(step.args, limits.args);
      const head = args ? `${step.tool}: ${args}` : step.tool;
      if (step.result.state !== 'done') return head;
      return `${head} ⇒ ${clip(step.result.text.trim(), step.result.isError ? limits.error : limits.result)}`;
    }
  }
}

/** The longest prefix of `text` for which `render` stays within `maxChars`; `render('')` must fit. */
function fitText(render: (text: string) => string, text: string, maxChars: number): string {
  const full = render(text);
  if (full.length <= maxChars) return full;
  let lo = 0;
  let hi = text.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (render(clip(text, mid)).length <= maxChars) lo = mid;
    else hi = mid - 1;
  }
  return render(clip(text, lo));
}

function indexOfStep(steps: readonly TraceStep[], id: string): number {
  const index = steps.findIndex((s) => s.id === id);
  if (index < 0) throw new Error(`No step ${id} in this worker's trace; use an id a trace page showed.`);
  return index;
}

/**
 * A page of the trace as TOON, never longer than `maxChars`. It holds a contiguous run of steps: the newest ones
 * for the tail and for `before`, the oldest ones for `after`. A step too long for the page alone is clipped.
 */
export function renderPage(worker: WorkerHeader, steps: readonly TraceStep[], request: PageRequest): Page {
  const limits = request.limits ?? DEFAULT_LIMITS;
  const { from } = request;
  const lo = from.at === 'after' ? indexOfStep(steps, from.id) + 1 : 0;
  const hi = from.at === 'before' ? indexOfStep(steps, from.id) : steps.length;
  // Indices into `steps` of the steps this page may show from, in order; the cursor's window is [start, end) of it.
  const kept: number[] = [];
  steps.forEach((s, i) => { if (!request.errorsOnly || isErrorStep(s)) kept.push(i); });
  let start = 0;
  while (start < kept.length && kept[start]! < lo) start++;
  let end = start;
  while (end < kept.length && kept[end]! < hi) end++;
  const fromEnd = from.at !== 'after';
  const firstRunning = steps.findIndex((s) => s.kind === 'call' && s.result.state === 'running');
  const follow = firstRunning < 0 ? (steps.at(-1)?.id ?? null) : firstRunning > 0 ? steps[firstRunning - 1]!.id : null;

  /** The page with `count` steps; `edgeText` replaces the text of the step farthest from the cursor. */
  const build = (count: number, edgeText?: string) => {
    const a = fromEnd ? end - count : start;
    const b = fromEnd ? end : start + count;
    const shown = kept.slice(a, b).map((i) => steps[i]!);
    const rows = shown.map((s, i) => ({ id: s.id, kind: rowKind(s), text: edgeText !== undefined && i === (fromEnd ? 0 : shown.length - 1) ? edgeText : rowText(s, limits) }));
    const older = count > 0 && a > 0 ? shown[0]!.id : null;
    const newer = count > 0 && b < kept.length ? shown[shown.length - 1]!.id : null;
    // Only a page that reaches the newest step is where following starts.
    const latest = b === kept.length;
    const page = { worker, total: kept.length, shown: shown.length, older, newer, ...(latest ? { follow } : {}), steps: rows };
    return { text: encode(page), older, newer, follow: latest ? follow : null, shown: shown.length };
  };

  // Another step makes the page longer (a row costs more than a cursor turning to null saves), so the largest
  // count that fits is found by bisection.
  let fit = 0;
  let low = 1;
  let high = end - start;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (build(mid).text.length <= request.maxChars) {
      fit = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  if (fit > 0 || end === start) return build(fit);
  const edge = steps[kept[fromEnd ? end - 1 : start]!]!;
  const bare = build(1, '');
  if (bare.text.length > request.maxChars) return build(0);
  return { ...bare, text: fitText((t) => build(1, t).text, rowText(edge, limits), request.maxChars) };
}

/** One step with its full arguments and result, clipped only to `maxChars`. */
export function renderStep(worker: WorkerHeader, steps: readonly TraceStep[], id: string, maxChars: number): string {
  const step = steps[indexOfStep(steps, id)]!;
  let text: string;
  switch (step.kind) {
    case 'call': {
      const args = step.args === undefined ? '' : safeText(JSON.stringify(step.args, null, 1));
      text = `${step.tool} ${args}\n${step.result.state === 'done' ? `⇒ ${step.result.text}` : step.result.state === 'cut' ? '(cut off: no result)' : '(no result yet)'}`;
      break;
    }
    case 'in':
      text = `${step.from === 'user' ? '(from the user) ' : ''}${step.text}`;
      break;
    default:
      text = step.text;
  }
  const render = (t: string) => encode({ worker, step: { id: step.id, kind: rowKind(step), text: t } });
  return fitText(render, text, maxChars);
}
