// ATL-72: the talker adapter with DeepSeek V4.1 Flash as the default (fakes only, no live model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { workersAI, REASONING_TALKERS, talkerOptions, ThinkFilter } from '../src/app.js';
import { DEFAULT_V0, TALKER_ALLOWLIST } from '../src/interaction.js';
import { errorCode } from '../src/session.js';
import { readFileSync } from 'node:fs';

const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1017', LLAMA = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const stream = chunks => new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } });
const sse = (...objs) => objs.map(o => 'data: ' + JSON.stringify(o) + '\n\n');
const adapter = (model, run, extra = {}) => workersAI({ TALKER_MODEL: model, AI: { run }, ...extra });
const collect = async it => { let s = ''; for await (const d of it) s += d; return s; };

test('DeepSeek talker call asks for reasoning_effort none; Llama gets no such field', async () => {
  const seen = [];
  const run = async (model, input) => { seen.push([model, input]); return stream(sse({ response: 'Hi.' })); };
  await collect(adapter(DEEPSEEK, run).chatStream([{ role: 'user', content: 'x' }]));
  await collect(adapter(LLAMA, run).chatStream([{ role: 'user', content: 'x' }]));
  assert.equal(seen[0][1].reasoning_effort, 'none');
  assert.equal(seen[0][1].stream, true);
  assert.ok(!('reasoning_effort' in seen[1][1]));
  assert.ok(REASONING_TALKERS.includes(DEEPSEEK));
  assert.deepEqual(talkerOptions(LLAMA), {});
});

test('reasoning deltas never reach the Session (both stream shapes)', async () => {
  const chunks = sse(
    { choices: [{ delta: { reasoning_content: 'secret plan' } }] },
    { choices: [{ delta: { reasoning: 'more secret' } }] },
    { choices: [{ delta: { thinking: 'hidden' } }] },
    { choices: [{ delta: { reasoning_content: 'x', content: 'Hello' } }] },
    { choices: [{ delta: { content: ' there.' }, finish_reason: 'stop' }] },
    { response: ' Next.', reasoning: 'nope' });
  let fin; const out = await collect(adapter(DEEPSEEK, async () => stream(chunks)).chatStream([], { onFinish: r => { fin = r; } }));
  assert.equal(out, 'Hello there. Next.');
  assert.equal(fin, 'stop');
});

test('<think> spans are dropped, also split across chunks and network reads', async () => {
  const text = 'data: {"response":"<thi"}\n\ndata: {"response":"nk>plan a"}\n\ndata: {"response":"nd more</th"}\n\ndata: {"response":"ink>Real answer."}\n\n';
  assert.equal(await collect(adapter(DEEPSEEK, async () => stream([text])).chatStream([])), 'Real answer.');
  for (let i = 1; i < text.length; i += 7) { // the same bytes split at many offsets, including inside the SSE framing
    const out = await collect(adapter(DEEPSEEK, async () => stream([text.slice(0, i), text.slice(i)])).chatStream([]));
    assert.equal(out, 'Real answer.', 'split at ' + i);
  }
});

test('ThinkFilter: content is byte-exact, an unfinished tag prefix is flushed at the end', () => {
  const run = parts => { const f = new ThinkFilter(); let o = ''; for (const p of parts) o += f.push(p); return o + f.end(); };
  const exact = 'Café 😀 — 5 < 6, <b>bold</b> and a <th';
  assert.equal(run([exact]), exact);
  assert.equal(run([...exact]), exact);
  assert.equal(run(['a<think>', 'x</think>', 'b']), 'ab');
  assert.equal(run(['<think>never closed']), '');
  assert.equal(run(['x </think> y']), 'x </think> y'); // a stray close tag is ordinary text
  assert.equal(run(['  lead', 'ing  ']), '  leading  ');
});

test('final SSE line with no trailing newline is still flushed (DeepSeek too)', async () => {
  const out = await collect(adapter(DEEPSEEK, async () => stream(['data: {"response":"Hel"}\n\ndata: {"choices":[{"delta":{"content":"lo there."}}]}'])).chatStream([]));
  assert.equal(out, 'Hello there.');
});

test('rate limit: typed error without provider text, then the retry waits out the backoff', async () => {
  let calls = 0;
  const run = async () => { if (++calls === 1) throw Object.assign(new Error('AiError: 3040: account limit 20/min secret-account-id-123'), { status: 429 }); return stream(sse({ response: 'Ok.' })); };
  const a = adapter(DEEPSEEK, run, { TALKER_RATE_BACKOFF_MS: '120' });
  let err; try { await collect(a.chatStream([])); } catch (e) { err = e; }
  assert.equal(err.name, 'rate_limited');
  assert.equal(errorCode(err), 429);
  assert.ok(!/secret|account|AiError|3040/.test(err.message + JSON.stringify(err)), 'no provider text');
  const t0 = Date.now();
  assert.equal(await collect(a.chatStream([])), 'Ok.'); // the Session's single retry
  assert.ok(Date.now() - t0 >= 100, 'waited the backoff: ' + (Date.now() - t0));
  assert.equal(calls, 2);
});

test('rate limit is recognised by message too, and a backoff wait is abortable', async () => {
  const run = async () => { throw new Error('Too many requests: rate limit exceeded'); };
  const a = adapter(DEEPSEEK, run, { TALKER_RATE_BACKOFF_MS: '5000' });
  await assert.rejects(collect(a.chatStream([])), e => e.name === 'rate_limited');
  const ctl = new AbortController(); const t0 = Date.now(); setTimeout(() => ctl.abort(), 30);
  await assert.rejects(collect(a.chatStream([], { signal: ctl.signal })), e => e.name === 'AbortError');
  assert.ok(Date.now() - t0 < 1000);
  const b = adapter(DEEPSEEK, async () => { throw Object.assign(new Error('boom'), { code: 3040 }); }); // not a rate limit: no cooldown
  await assert.rejects(collect(b.chatStream([])), e => e.code === 3040 && e.name !== 'rate_limited');
});

test('default: wrangler TALKER_MODEL and DEFAULT_V0 are Llama (ATL-110); DeepSeek is allowlisted for the sandbox only', () => {
  const w = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(w, /"TALKER_MODEL":\s*"@cf\/meta\/llama-3\.3-70b-instruct-fp8-fast"/);
  assert.equal(DEFAULT_V0.talker.model, LLAMA);
  assert.equal(TALKER_ALLOWLIST.find(t => t.id === LLAMA).status, 'default');
  assert.equal(TALKER_ALLOWLIST.find(t => t.id === DEEPSEEK).status, 'sandbox_only');
  const doc = readFileSync(new URL('../../../handoff/CONFIGURATION.md', import.meta.url), 'utf8');
  assert.ok(doc.includes('TALKER_MODEL=' + DEEPSEEK), 'the variable for the sandbox comparison is documented');
});
