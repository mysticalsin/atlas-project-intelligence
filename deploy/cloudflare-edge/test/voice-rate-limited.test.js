// ATL-109: a Workers AI 429 in a live session is counted (rate_limited) in the run summary and stored in voice_runs. The session's single
// backoff retry and its honest voice-failed path already exist; this pins the counter. Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/session.js';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import * as runs from '../src/voice-runs.js';

const mk = () => {
  const metrics = [], summaries = [];
  const s = new Session({ io: { send() {}, sendBytes() {}, close() {} }, ai: {}, csrf: 'tok', voice: 'asteria', model: 'm', now: () => 1000, sleep: async () => {},
    metric: (name, v) => metrics.push({ ...v, name }), onRun: r => summaries.push(r) });
  return { s, summaries };
};

test('a 429 from the provider is tallied as rate_limited, in either phase, by code or by the typed name; other errors are not', () => {
  const { s } = mk();
  s.tally('reply_error', { phase: 'llm', code: 429, name: 'rate_limited' });
  s.tally('reply_error', { phase: 'tts', code: 429, name: 'Error' });
  s.tally('stt_error', { code: 429 });
  s.tally('reply_error', { phase: 'llm', code: 3040, name: 'Error' });
  s.tally('stt_error', { code: 500 });
  assert.equal(s.tallies.rate_limited, 3);
  assert.equal(s.tallies.reply_error, 3); assert.equal(s.tallies.stt_error, 2, 'still counted as errors too');
});

test('the run summary carries rate_limited and voice_runs stores it', () => {
  const { s, summaries } = mk();
  s.tally('reply_error', { phase: 'llm', code: 429, name: 'rate_limited' });
  s.emitRun('voice_unavailable');
  assert.equal(summaries[0].counters.rate_limited, 1);
  const lib = new Library(memorySql(), { now: () => new Date(Date.UTC(2026, 11, 9, 10)).toISOString() });
  runs.insertRun(lib, { email: 'tid:oid', role: 'system', tenant: '11111111-1111-4111-8111-111111111111', tenantEnforced: true }, summaries[0]);
  assert.equal(JSON.parse(lib.rows('SELECT counters FROM voice_runs')[0].counters).rate_limited, 1);
});
