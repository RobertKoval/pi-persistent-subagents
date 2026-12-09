import { open } from 'node:fs/promises';
import { CURSOR_MARKER, Input, matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type Component, type Focusable, type TUI } from '@earendil-works/pi-tui';
import type { RpcEvent } from './rpc-client.ts';

/** Prefix of a line the user writes in the worker view, so the worker can tell it from its parent's input. */
export const USER_INPUT_PREFIX = '[Message from the user, written in the worker view; your parent agent did not send it]\n';

/** One line of a worker's conversation as the chat view shows it. */
export type ChatItem =
  | { kind: 'input'; from: 'parent' | 'user'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool_call'; tool: string; summary: string }
  | { kind: 'tool_result'; tool: string; text: string; isError: boolean }
  | { kind: 'note'; text: string };

/** What the worker is doing right now and is not in its session file yet. */
export interface LiveState {
  /** Text of the assistant message being streamed. */
  streaming: string;
  /** Tools started and not finished, by call id. */
  running: Map<string, { tool: string; summary: string }>;
}

export function emptyLive(): LiveState {
  return { streaming: '', running: new Map() };
}

const RESULT_LINES = 3;
const SUMMARY_COLUMNS = 160;

/**
 * Text from a worker's session as plain characters. Tool output comes from whatever the worker touched (in a
 * security lab, the target), so escape sequences in it must not reach the terminal: OSC 52 writes the clipboard,
 * others move the cursor or retitle the window. Line breaks are kept; tabs become spaces.
 */
export function safeText(text: string): string {
  return stripTerminalSequences(text)
    .split('\n')
    .map((line) => replaceControlCharacters(line.replace(/\t/g, '  ')))
    .join('\n');
}

/** The text parts of a message's content, made safe; an image shows as [image]. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return safeText(content);
  if (!Array.isArray(content)) return '';
  return safeText(content
    .map((part: any) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : part?.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n'));
}

/**
 * At most `columns` UTF-16 units; a longer text keeps up to `columns - 1` of them and ends with "…". The cut never
 * splits a surrogate pair: a lone half is not valid Unicode, and providers reject a request that carries one.
 */
export function clip(text: string, columns: number): string {
  if (text.length <= columns) return text;
  if (columns <= 0) return '';
  let end = columns - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

function oneLine(text: string, columns = SUMMARY_COLUMNS): string {
  return clip(safeText(text).replace(/\s+/g, ' ').trim(), columns);
}

/** The argument a reader recognises a call by: the command, the path, the pattern; otherwise the arguments as JSON. */
export function summarizeArgs(args: unknown, columns = SUMMARY_COLUMNS): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  for (const key of ['command', 'path', 'file_path', 'pattern', 'url', 'query', 'id', 'message']) {
    if (typeof record[key] === 'string' && record[key]) return oneLine(record[key] as string, columns);
  }
  return oneLine(JSON.stringify(record), columns);
}

function resultPreview(text: string): string {
  const lines = text.replace(/\s+$/, '').split('\n');
  if (lines.length <= RESULT_LINES) return lines.join('\n');
  return `${lines.slice(0, RESULT_LINES).join('\n')}\n… (+${lines.length - RESULT_LINES} lines)`;
}

/** Chat items for one session entry; entries that do not show in a conversation give none. */
export function itemsFromEntry(entry: any): ChatItem[] {
  if (entry?.type === 'compaction') return [{ kind: 'note', text: 'context compacted' }];
  if (entry?.type === 'custom_message') return entry.display ? [{ kind: 'note', text: textOf(entry.content) }] : [];
  if (entry?.type !== 'message') return [];
  const message = entry.message;
  if (message?.role === 'user') {
    const text = textOf(message.content);
    if (!text) return [];
    return text.startsWith(USER_INPUT_PREFIX)
      ? [{ kind: 'input', from: 'user', text: text.slice(USER_INPUT_PREFIX.length) }]
      : [{ kind: 'input', from: 'parent', text }];
  }
  if (message?.role === 'assistant' && Array.isArray(message.content)) {
    const items: ChatItem[] = [];
    for (const part of message.content) {
      if (part?.type === 'text' && part.text) items.push({ kind: 'text', text: safeText(String(part.text)) });
      else if (part?.type === 'thinking' && part.thinking) items.push({ kind: 'thinking', text: oneLine(String(part.thinking)) });
      else if (part?.type === 'toolCall') items.push({ kind: 'tool_call', tool: oneLine(String(part.name)), summary: summarizeArgs(part.arguments) });
    }
    if (message.stopReason === 'error') items.push({ kind: 'note', text: `error: ${oneLine(String(message.errorMessage ?? 'provider request failed'))}` });
    if (message.stopReason === 'aborted') items.push({ kind: 'note', text: 'aborted' });
    return items;
  }
  if (message?.role === 'toolResult') {
    return [{ kind: 'tool_result', tool: oneLine(String(message.toolName)), text: resultPreview(textOf(message.content)), isError: message.isError === true }];
  }
  return [];
}

/** Applies one RPC event of the worker to the live state; true when the view must re-read the session file. */
export function applyEvent(live: LiveState, event: RpcEvent): boolean {
  switch (event.type) {
    case 'message_update': {
      const message = event.message as any;
      if (message?.role === 'assistant') live.streaming = textOf(message.content);
      return false;
    }
    case 'message_end':
      live.streaming = '';
      return true;
    case 'tool_execution_start':
      live.running.set(String(event.toolCallId), { tool: oneLine(String(event.toolName)), summary: summarizeArgs(event.args) });
      return false;
    case 'tool_execution_end':
      live.running.delete(String(event.toolCallId));
      return true;
    case 'agent_settled':
    case 'compaction_end':
      live.streaming = '';
      live.running.clear();
      return true;
    default:
      return false;
  }
}

/**
 * Reads a session JSONL file from where the last read stopped. Pi only appends to it, so each read parses
 * the complete lines written since; a partial last line waits for the next read.
 */
export class SessionTail {
  private offset = 0;
  private pending = '';
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async read(): Promise<any[]> {
    let handle;
    try {
      handle = await open(this.path, 'r');
    } catch (error: any) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size < this.offset) {
        this.offset = 0;
        this.pending = '';
      }
      if (size === this.offset) return [];
      const buffer = Buffer.alloc(size - this.offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset);
      this.offset += bytesRead;
      const text = this.pending + buffer.subarray(0, bytesRead).toString('utf8');
      const lines = text.split('\n');
      this.pending = lines.pop() ?? '';
      const entries: any[] = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          entries.push({ type: 'unreadable' });
        }
      }
      return entries;
    } finally {
      await handle.close();
    }
  }
}

interface Styles {
  fg(token: string, text: string): string;
}

/** The conversation as terminal lines for one width, oldest first. */
export function renderItems(items: readonly ChatItem[], live: LiveState, width: number, theme: Styles): string[] {
  const out: string[] = [];
  const wrap = (text: string, style: (s: string) => string, prefix = '') => {
    for (const line of wrapTextWithAnsi(`${prefix}${text}`, Math.max(1, width))) out.push(style(line));
  };
  for (const item of items) {
    switch (item.kind) {
      case 'input':
        out.push('');
        wrap(item.text, (s) => theme.fg('accent', s), item.from === 'user' ? 'you › ' : '› ');
        break;
      case 'text':
        wrap(item.text, (s) => s);
        break;
      case 'thinking':
        out.push(truncateToWidth(theme.fg('dim', `(thinking) ${oneLine(item.text)}`), width));
        break;
      case 'tool_call':
        out.push(truncateToWidth(`${theme.fg('muted', `▸ ${item.tool}`)} ${item.summary}`, width));
        break;
      case 'tool_result':
        wrap(item.text, (s) => theme.fg(item.isError ? 'error' : 'dim', s), '  ');
        break;
      case 'note':
        out.push(truncateToWidth(theme.fg('warning', `── ${oneLine(item.text)} ──`), width));
        break;
    }
  }
  if (live.streaming) wrap(live.streaming, (s) => s);
  for (const { tool, summary } of live.running.values()) {
    out.push(truncateToWidth(`${theme.fg('muted', `▸ ${tool}`)} ${summary} ${theme.fg('dim', '(running)')}`, width));
  }
  return out;
}

/** The lines visible in a viewport of `height` rows scrolled `fromBottom` rows up from the newest line. */
export function viewport(lines: readonly string[], height: number, fromBottom: number): { lines: string[]; fromBottom: number } {
  const rows = Math.max(1, height);
  const maxScroll = Math.max(0, lines.length - rows);
  const scroll = Math.min(Math.max(0, fromBottom), maxScroll);
  const end = lines.length - scroll;
  return { lines: lines.slice(Math.max(0, end - rows), end), fromBottom: scroll };
}

export interface ChatTarget {
  id: string;
  label: string;
  sessionFile: string;
  /** Status line text: status, model, process. */
  status(): string;
  /** Whether input can be sent now (the worker has a live process). */
  canSend(): boolean;
  send(text: string): Promise<string>;
  onEvent(listener: (event: RpcEvent) => void): () => void;
  onUpdate(listener: () => void): () => void;
}

/**
 * Rows the conversation leaves free: the view's own header, notice, input and help lines (4) and Pi's footer
 * and borders below it (up to 6). A taller view is cut off by Pi, losing its last lines.
 */
const RESERVED_ROWS = 10;

/**
 * A worker's conversation, live, with a line for writing to it. Esc closes the view; Enter sends the line;
 * PageUp/PageDown scroll, End returns to the newest line.
 */
export class WorkerChatView implements Component, Focusable {
  private readonly items: ChatItem[] = [];
  private readonly live = emptyLive();
  private readonly tail: SessionTail;
  private readonly input = new Input({ prompt: '› ' });
  private readonly unsubscribe: (() => void)[] = [];
  private fromBottom = 0;
  private notice = '';
  private reading: Promise<void> = Promise.resolve();
  private disposed = false;
  private _focused = false;
  private readonly target: ChatTarget;
  private readonly tui: TUI;
  private readonly theme: Styles;
  private readonly done: () => void;

  constructor(target: ChatTarget, tui: TUI, theme: Styles, done: () => void) {
    this.target = target;
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    this.tail = new SessionTail(target.sessionFile);
    this.input.onSubmit = (value) => this.submit(value);
    this.input.onEscape = () => this.done();
    this.unsubscribe.push(
      target.onEvent((event) => {
        if (applyEvent(this.live, event)) this.refresh();
        else this.tui.requestRender();
      }),
      target.onUpdate(() => this.tui.requestRender()),
    );
    this.refresh();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  /** Reads what the session file gained since the last read; reads run one after another. */
  refresh(): Promise<void> {
    this.reading = this.reading.then(async () => {
      if (this.disposed) return;
      try {
        for (const entry of await this.tail.read()) this.items.push(...itemsFromEntry(entry));
      } catch (error) {
        this.notice = `cannot read the session file: ${(error as Error).message}`;
      }
      this.tui.requestRender();
    });
    return this.reading;
  }

  private submit(value: string): void {
    const text = value.trim();
    if (!text) return;
    if (!this.target.canSend()) {
      this.notice = 'this worker has no process: resume it (resume_agent) before writing to it';
      this.tui.requestRender();
      return;
    }
    this.input.setValue('');
    this.fromBottom = 0;
    this.notice = 'sending…';
    this.tui.requestRender();
    this.target.send(text).then(
      (result) => { this.notice = result; },
      (error) => { this.notice = `not sent: ${(error as Error).message}`; this.input.setValue(text); },
    ).finally(() => this.tui.requestRender());
  }

  handleInput(data: string): void {
    const page = Math.max(1, Math.floor(this.height() / 2));
    if (matchesKey(data, 'escape')) {
      this.done();
      return;
    }
    if (matchesKey(data, 'pageUp')) this.fromBottom += page;
    else if (matchesKey(data, 'pageDown')) this.fromBottom = Math.max(0, this.fromBottom - page);
    else if (matchesKey(data, 'end') && !this.input.getValue()) this.fromBottom = 0;
    else this.input.handleInput(data);
    this.tui.requestRender();
  }

  private height(): number {
    return Math.max(3, this.tui.terminal.rows - RESERVED_ROWS);
  }

  render(width: number): string[] {
    const t = this.theme;
    const header = truncateToWidth(`${t.fg('accent', `worker ${oneLine(this.target.label)}`)} ${t.fg('dim', oneLine(this.target.status()))}`, width);
    const body = renderItems(this.items, this.live, width, t);
    const view = viewport(body, this.height(), this.fromBottom);
    this.fromBottom = view.fromBottom;
    const padding = Array.from({ length: Math.max(0, this.height() - view.lines.length) }, () => '');
    const scrolled = view.fromBottom > 0 ? ` · ${view.fromBottom} lines up, End returns` : '';
    const help = truncateToWidth(t.fg('dim', `Enter sends to the worker · Esc closes · PgUp/PgDn scroll${scrolled}`), width);
    const notice = this.notice ? truncateToWidth(t.fg('warning', oneLine(this.notice)), width) : '';
    const inputLines = this.target.canSend()
      ? this.input.render(width)
      : [truncateToWidth(t.fg('dim', '(no process: read only)'), width) + (this._focused ? CURSOR_MARKER : '')];
    return [header, ...padding, ...view.lines, notice, ...inputLines, help];
  }

  invalidate(): void {
    this.input.invalidate();
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.unsubscribe) off();
  }
}
