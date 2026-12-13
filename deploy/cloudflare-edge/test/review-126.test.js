// Review of Cursor #126: SSE events separated by CRLF or a bare CR still reach the Session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { workersAI } from '../src/app.js';

const LLAMA = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const stream = chunks => new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } });
const collect = async it => { let s = ''; for await (const d of it) s += d; return s; };
const run = chunks => collect(workersAI({ TALKER_MODEL: LLAMA, AI: { run: async () => stream(chunks) } }).chatStream([]));
const ev = o => 'data: ' + JSON.stringify(o);

test('events separated by LF, CRLF or a bare CR all yield text', async () => {
  const a = ev({ response: 'One' }), b = ev({ response: ' two' }), c = ev({ response: ' three.' });
  assert.equal(await run([a + '\n\n' + b + '\n\n' + c + '\n\n']), 'One two three.');
  assert.equal(await run([a + '\r\n\r\n' + b + '\r\n\r\n' + c + '\r\n\r\n']), 'One two three.');
  assert.equal(await run([a + '\r\r' + b + '\r\r' + c + '\r\r']), 'One two three.');
});

test('a CRLF split across two network reads still parses', async () => {
  const a = ev({ response: 'One' }), b = ev({ response: ' two.' });
  assert.equal(await run([a + '\r', '\n\r\n' + b + '\r', '\n\r\n']), 'One two.');
});
