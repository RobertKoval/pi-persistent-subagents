import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode } from '@toon-format/toon';
import { DEFAULT_LIMITS, HEADER_ERROR_CHARS, activeBranch, readTraceEntries, renderPage, renderStep, rowText, traceSteps, workerHeader, type PageFrom, type TraceStep } from '../src/trace.ts';
import { USER_INPUT_PREFIX, clip } from '../src/worker-chat.ts';

const worker = { id: 'w1', status: 'idle', outcome: 'completed', error: null };

/** Steps of a session whose worker is still working. */
const liveSteps = (entries: any[]) => traceSteps(activeBranch(entries), { working: true });

/** A linear session: each entry's parent is the one before it. */
function chain(messages: any[], first = 1): any[] {
  return messages.map((message, i) => ({ type: 'message', id: `e${first + i}`, parentId: i === 0 && first === 1 ? null : `e${first + i - 1}`, message }));
}
const user = (text: string) => ({ role: 'user', content: text });
const call = (callId: string, command: string, extra: any[] = []) => ({ role: 'assistant', stopReason: 'toolUse', content: [...extra, { type: 'toolCall', id: callId, name: 'bash', arguments: { command } }] });
const result = (callId: string, text: string, isError = false) => ({ role: 'toolResult', toolCallId: callId, toolName: 'bash', content: [{ type: 'text', text }], isError });
const say = (text: string) => ({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] });

/** A worker that ran `n` commands, each with a long output. */
function longSession(n: number): TraceStep[] {
  const messages: any[] = [user('audit the parser')];
  for (let i = 0; i < n; i++) messages.push(call(`c${i}`, `step ${i}`), result(`c${i}`, `out ${i} `.repeat(500), i % 7 === 3));
  messages.push(say('done'));
  return liveSteps((chain(messages)));
}

const page = (steps: TraceStep[], from: PageFrom, maxChars: number, errorsOnly = false) => renderPage(worker, steps, { from, errorsOnly, maxChars });

describe('worker trace steps', () => {
  it('pairs each call with its result, keeps what the worker said and never carries thinking', () => {
    const steps = liveSteps((chain([
      user('find the bug'),
      call('c1', 'ls /work', [{ type: 'thinking', thinking: 'SECRET-THOUGHT' }, { type: 'text', text: 'Listing.' }]),
      result('c1', 'main.c'),
      say('Found it.'),
    ])));
    assert.deepEqual(steps, [
      { kind: 'in', id: 'e1', from: 'parent', text: 'find the bug' },
      { kind: 'say', id: 'e2', text: 'Listing.' },
      { kind: 'call', id: 'e2.0', tool: 'bash', args: { command: 'ls /work' }, result: { state: 'done', text: 'main.c', isError: false } },
      { kind: 'say', id: 'e4', text: 'Found it.' },
    ]);
    const shown = page(steps, { at: 'tail' }, 4000).text + renderStep(worker, steps, 'e2', 4000);
    assert.ok(!shown.includes('SECRET-THOUGHT'));
  });

  it('shows a provider error, calls cut off by an abort while streaming and a line the user wrote, each with its own id', () => {
    const steps = liveSteps((chain([
      user(`${USER_INPUT_PREFIX}stop guessing`),
      { role: 'assistant', stopReason: 'error', errorMessage: 'rate limited', content: [] },
      { role: 'assistant', stopReason: 'aborted', content: [{ type: 'toolCall', id: 'a', name: 'bash', arguments: { command: 'make' } }, { type: 'toolCall', id: 'b', name: 'read', arguments: { path: 'x' } }] },
    ])));
    const rows = (decode(page(steps, { at: 'tail' }, 4000).text) as any).steps;
    assert.deepEqual(rows, [
      { id: 'e1', kind: 'in', text: '(from the user) stop guessing' },
      { id: 'e2.e', kind: 'note', text: 'error: rate limited' },
      { id: 'e3.0', kind: 'cut', text: 'bash: make' },
      { id: 'e3.1', kind: 'cut', text: 'read: x' },
      { id: 'e3.e', kind: 'note', text: 'aborted' },
    ]);
  });

  it('keeps a running call running, and calls it cut once the worker went on without its result (the process died)', () => {
    const running = liveSteps((chain([user('task'), call('c1', 'make')])));
    assert.deepEqual((decode(page(running, { at: 'tail' }, 4000).text) as any).steps.at(-1), { id: 'e2.0', kind: 'run', text: 'bash: make' });
    const resumed = liveSteps((chain([user('task'), call('c1', 'make'), user('go on')])));
    assert.equal((decode(page(resumed, { at: 'tail' }, 4000).text) as any).steps[1].kind, 'cut');
    const late = liveSteps((chain([user('task'), call('c1', 'make'), user('go on'), result('c1', 'built')])));
    assert.equal((decode(page(late, { at: 'tail' }, 4000).text) as any).steps[1].kind, 'ok', 'a result that arrives still settles the call');
  });

  for (const working of [true, false]) {
    it(`shows a call without a result as ${working ? 'run while the worker works' : 'cut once the worker stopped (crashed or closed)'}`, () => {
      const steps = traceSteps(activeBranch(chain([user('task'), call('c1', './long-scan')])), { working });
      assert.equal((decode(page(steps, { at: 'tail' }, 4000).text) as any).steps.at(-1).kind, working ? 'run' : 'cut');
    });
  }

  it('keeps a call running when an extension note lands before its result', () => {
    const entries = [...chain([user('task'), call('c1', 'make')]), { type: 'custom_message', id: 'n1', parentId: 'e2', display: true, content: 'nudge' }];
    const rows = (decode(page(liveSteps(entries), { at: 'tail' }, 4000).text) as any).steps;
    assert.deepEqual(rows.map((r: any) => r.kind), ['in', 'run', 'note']);
  });

  it('offers a follow cursor that brings back a call still running, now with its result', () => {
    const early = liveSteps(chain([user('task'), say('starting'), call('c1', 'make test')]));
    const tail = page(early, { at: 'tail' }, 4000);
    assert.equal(tail.follow, 'e2', 'stops before the running call');
    assert.equal((decode(tail.text) as any).follow, 'e2');
    const later = liveSteps(chain([user('task'), say('starting'), call('c1', 'make test'), result('c1', '3 failed', true), say('fixing')]));
    const next = page(later, { at: 'after', id: tail.follow! }, 4000);
    assert.deepEqual((decode(next.text) as any).steps.map((r: any) => [r.kind, r.text]), [['err', 'bash: make test ⇒ 3 failed'], ['say', 'fixing']]);
    assert.equal(next.follow, 'e5', 'with nothing running, follow is the newest step');
  });

  it('puts follow only on a page that reaches the newest step', () => {
    const steps = longSession(50);
    const tail = page(steps, { at: 'tail' }, 2000);
    const back = page(steps, { at: 'before', id: tail.older! }, 2000);
    assert.equal((decode(back.text) as any).follow, undefined);
    assert.equal(back.follow, null);
  });

  it('gives a call the same id before and after its result arrives, so a cursor taken while it ran stays valid', () => {
    const before = liveSteps((chain([user('task'), call('c1', 'make')])));
    const runningId = before.at(-1)!.id;
    const after = liveSteps((chain([user('task'), call('c1', 'make'), result('c1', 'built'), say('done')])));
    assert.equal(after.find((s) => s.id === runningId)?.kind, 'call');
    assert.deepEqual((decode(page(after, { at: 'after', id: runningId }, 4000).text) as any).steps.map((r: any) => r.text), ['done']);
    assert.match(renderStep(worker, after, runningId, 4000), /built/);
  });

  it('keeps what the worker wrote and the calls it made in the order of its message', () => {
    const steps = liveSteps((chain([{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'text', text: 'trying make' },
      { type: 'toolCall', id: 'a', name: 'bash', arguments: { command: 'make' } },
      { type: 'text', text: 'make failed,' },
      { type: 'text', text: 'switching to cmake' },
      { type: 'toolCall', id: 'b', name: 'bash', arguments: { command: 'cmake .' } },
    ] }])));
    assert.deepEqual(steps.map((s) => [s.id, s.kind === 'call' ? s.args : (s as any).text]), [
      ['e1', 'trying make'],
      ['e1.0', { command: 'make' }],
      ['e1.t1', 'make failed,\nswitching to cmake'],
      ['e1.1', { command: 'cmake .' }],
    ]);
  });

  it('follows the branch of the last entry and leaves an abandoned one out', () => {
    const entries = [
      { type: 'session', id: 'header' },
      ...chain([user('task'), say('wrong way')]),
      { type: 'branch_summary', id: 'b1', parentId: 'e1', summary: 'tried the wrong way' },
      { type: 'message', id: 'r1', parentId: 'b1', message: say('right way') },
    ];
    const rows = (decode(page(liveSteps((entries)), { at: 'tail' }, 4000).text) as any).steps;
    assert.deepEqual(rows.map((r: any) => r.text), ['task', 'branch summary: tried the wrong way', 'right way']);
  });

  it('strips terminal escape sequences from what the worker touched', () => {
    const steps = liveSteps((chain([call('c', 'cat x'), result('c', 'a\x1b]52;c;cGF5bG9hZA==\x07b\x1b[2J')])));
    const text = page(steps, { at: 'tail' }, 4000).text;
    assert.ok(!text.includes('\x1b'));
    assert.ok(text.includes('ab'));
  });
});

describe('clipping a step to one row', () => {
  for (const [field, limit] of [['say', DEFAULT_LIMITS.say], ['input', DEFAULT_LIMITS.input]] as const) {
    for (const length of [limit - 1, limit, limit + 1]) {
      it(`${field} of ${length} characters against a limit of ${limit}`, () => {
        const text = 'x'.repeat(length);
        const step: TraceStep = field === 'say' ? { kind: 'say', id: 's', text } : { kind: 'in', id: 's', from: 'parent', text };
        const row = rowText(step);
        assert.equal(row.length, Math.min(length, limit));
        assert.equal(row.endsWith('…'), length > limit);
      });
    }
  }

  for (const length of [DEFAULT_LIMITS.input - 1, DEFAULT_LIMITS.input, DEFAULT_LIMITS.input + 1]) {
    it(`a line the user wrote, with its marker, of ${length} characters stays within the input limit`, () => {
      const row = rowText({ kind: 'in', id: 'u', from: 'user', text: 'x'.repeat(length - '(from the user) '.length) });
      assert.equal(row.length, Math.min(length, DEFAULT_LIMITS.input));
      assert.ok(row.startsWith('(from the user) '));
    });
  }

  for (const columns of [4, 5, 6]) {
    it(`never leaves half of a surrogate pair when cutting at ${columns} (the emoji spans units 4 and 5)`, () => {
      const text = 'abc😀def';
      const cut = clip(text, columns);
      assert.ok(cut.length <= columns);
      assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(cut), JSON.stringify(cut));
      assert.equal(cut, columns === 4 ? 'abc…' : columns === 5 ? 'abc…' : 'abc😀…');
    });
  }

  for (const length of [HEADER_ERROR_CHARS - 1, HEADER_ERROR_CHARS, HEADER_ERROR_CHARS + 1]) {
    it(`the page header carries a worker error of ${length} characters cut to ${HEADER_ERROR_CHARS}`, () => {
      const header = workerHeader({ id: 'w', status: 'idle', outcome: 'error', error: 'e'.repeat(length) });
      assert.equal(header.error!.length, Math.min(length, HEADER_ERROR_CHARS));
      assert.equal(header.error!.endsWith('…'), length > HEADER_ERROR_CHARS);
    });
  }

  for (const [isError, limit] of [[false, DEFAULT_LIMITS.result], [true, DEFAULT_LIMITS.error]] as const) {
    for (const length of [limit - 1, limit, limit + 1]) {
      it(`${isError ? 'failed' : 'successful'} result of ${length} characters against a limit of ${limit}`, () => {
        const row = rowText({ kind: 'call', id: 'c', tool: 'bash', args: { command: 'go' }, result: { state: 'done', text: 'r'.repeat(length), isError } });
        const shown = row.slice('bash: go ⇒ '.length);
        assert.equal(shown.length, Math.min(length, limit));
        assert.equal(shown.endsWith('…'), length > limit);
      });
    }
  }
});

describe('a trace page', () => {
  const steps = longSession(300);

  for (const maxChars of [1000, 4000, 16000]) {
    it(`never exceeds max_chars=${maxChars}, from the tail, before a step, after one and for errors only`, () => {
      const middle = steps[150]!.id;
      for (const [from, errorsOnly] of [[{ at: 'tail' }, false], [{ at: 'before', id: middle }, false], [{ at: 'after', id: middle }, false], [{ at: 'tail' }, true]] as const) {
        const p = page(steps, from, maxChars, errorsOnly);
        assert.ok(p.text.length <= maxChars, `${JSON.stringify(from)} errorsOnly=${errorsOnly}: ${p.text.length}`);
        assert.ok(p.shown > 0);
      }
    });
  }

  it('shows a step that fits exactly and leaves out one a character too long, offering it as older', () => {
    const two = liveSteps((chain([say('first'), say('second')])));
    const full = page(two, { at: 'tail' }, 16000).text.length;
    const exact = page(two, { at: 'tail' }, full);
    assert.equal(exact.shown, 2);
    assert.equal(exact.older, null);
    const short = page(two, { at: 'tail' }, full - 1);
    assert.equal(short.shown, 1);
    assert.equal(short.older, 'e2');
  });

  it('clips a single step that alone is longer than the page instead of showing nothing', () => {
    const one = liveSteps((chain([say('"\\'.repeat(5000))])));
    const p = renderPage(worker, one, { from: { at: 'tail' }, errorsOnly: false, maxChars: 1000, limits: { ...DEFAULT_LIMITS, say: 100_000 } });
    assert.equal(p.shown, 1);
    assert.ok(p.text.length <= 1000);
    assert.ok(p.text.length > 900, `page should use its room, used ${p.text.length}`);
  });

  it('pages back from the tail through every step exactly once', () => {
    const seen: string[] = [];
    let from: PageFrom = { at: 'tail' };
    for (;;) {
      const p = page(steps, from, 2000);
      seen.unshift(...(decode(p.text) as any).steps.map((r: any) => r.id));
      if (!p.older) break;
      from = { at: 'before', id: p.older };
    }
    assert.deepEqual(seen, steps.map((s) => s.id));
  });

  it('pages forward from the first step through every later step exactly once', () => {
    const seen: string[] = [steps[0]!.id];
    let from: PageFrom = { at: 'after', id: steps[0]!.id };
    for (;;) {
      const p = page(steps, from, 2000);
      seen.push(...(decode(p.text) as any).steps.map((r: any) => r.id));
      if (!p.newer) break;
      from = { at: 'after', id: p.newer };
    }
    assert.deepEqual(seen, steps.map((s) => s.id));
  });

  it('with errors_only shows only failed calls and error notes', () => {
    const rows = (decode(page(steps, { at: 'tail' }, 16000, true).text) as any).steps;
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r: any) => r.kind === 'err' || r.kind === 'note'));
    assert.equal((decode(page(steps, { at: 'tail' }, 16000, true).text) as any).total, steps.filter((s) => s.kind === 'call' && s.result.state === 'done' && s.result.isError).length);
  });

  it('refuses a cursor that is not a step of this trace', () => {
    assert.throws(() => page(steps, { at: 'before', id: 'nope' }, 4000), /No step nope/);
    assert.throws(() => renderStep(worker, steps, 'nope', 4000), /No step nope/);
  });

  it('gives an empty page for a worker with no steps yet', () => {
    const p = page([], { at: 'tail' }, 1000);
    assert.equal(p.shown, 0);
    assert.equal(p.older, null);
    assert.equal(p.newer, null);
  });
});

describe('one expanded step', () => {
  it('shows the full arguments and result up to max_chars', () => {
    const steps = liveSteps((chain([call('c', 'run all', []), result('c', `${'y'.repeat(3000)}END`, true)])));
    const wide = decode(renderStep(worker, steps, 'e1.0', 16000)) as any;
    assert.equal(wide.step.kind, 'err');
    assert.ok(wide.step.text.includes('"command": "run all"'));
    assert.ok(wide.step.text.endsWith('END'));
    const narrow = renderStep(worker, steps, 'e1.0', 1000);
    assert.ok(narrow.length <= 1000);
  });
});

describe('reading a session file', () => {
  it('skips the partial line a running worker is still writing, and reads nothing from a missing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trace-'));
    const file = join(dir, 's.jsonl');
    const lines = chain([user('task'), say('half')]).map((e) => JSON.stringify(e));
    await writeFile(file, `${lines.join('\n')}\n{"type":"message","id":"e3","par`);
    const steps = liveSteps((await readTraceEntries(file)));
    assert.deepEqual(steps.map((s) => s.id), ['e1', 'e2']);
    assert.deepEqual(await readTraceEntries(join(dir, 'none.jsonl')), []);
  });

  it('shows an image a tool returned as [image]', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trace-'));
    const file = join(dir, 's.jsonl');
    const entries = chain([call('c', 'screenshot'), { role: 'toolResult', toolCallId: 'c', toolName: 'bash', content: [{ type: 'image', data: 'QUJD'.repeat(1000), mimeType: 'image/png' }], isError: false }]);
    await writeFile(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const steps = liveSteps(await readTraceEntries(file));
    assert.match(renderStep(worker, steps, 'e1.0', 4000), /\[image\]/);
    assert.ok(!renderStep(worker, steps, 'e1.0', 16000).includes('QUJD'));
  });
});
