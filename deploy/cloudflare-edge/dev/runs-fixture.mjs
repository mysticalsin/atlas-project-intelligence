// Prints the real GET admin/studio/runs answer for a small synthetic set of voice runs, so the browser test of the
// Voice health tab mocks exactly what the server sends (tests/interaction_studio_browser.py). Synthetic numbers only.
//   node deploy/cloudflare-edge/dev/runs-fixture.mjs
import { Library } from '../test/hold.js';
import { memorySql } from '../test/sqlite.js';
import * as runs from '../src/voice-runs.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const start = Date.UTC(2026, 11, 9, 10, 0, 0);
let n = 0;
const lib = new Library(memorySql(), { now: () => new Date(start + 1000 * n++).toISOString() });
const system = { email: 'tid:oid-1', role: 'system', tenant: TENANT, tenantEnforced: true };
const admin = { email: 'admin@mantu.com', role: 'admin', tenant: TENANT, tenantEnforced: true };
const base = { config_version: 7, config_source: 'published', config_hash: '', sandbox: 0, mode: 'full', stt_model: '@cf/deepgram/nova-3',
  tts_voice: 'asteria', talker_model: 'talker', duration_s: 300, stop_code: '', p50_gap_ms: 850, p95_gap_ms: 2100, p50_first_audio_ms: 700 };
for (let i = 0; i < 12; i++) {
  runs.insertRun(lib, system, { ...base, end_reason: i === 11 ? 'mic_silence' : 'client_end',
    counters: { turns: 5, replies: 6, barge_ins: 1, stalls: i < 2 ? { synthesizing: 1 } : {} } });
}
const url = new URL('https://atlas.test/api/library/admin/studio/runs?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z&sandbox=0');
console.log(JSON.stringify(runs.runsReport(lib, admin, url)));
