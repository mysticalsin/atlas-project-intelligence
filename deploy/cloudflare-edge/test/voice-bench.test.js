// The voice benchmark (dev/voice-bench.mjs) runs, reports every scenario, and the current code survives all non-fatal faults.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBench, markdown } from '../dev/voice-bench.mjs';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const IDS = ['normal_10s_reply', 'tts_fail_once', 'tts_fail_twice_skip', 'tts_total_outage_5_replies', 'tts_hung_phrase', 'ai_run_hang_before_stream', 'talker_error_mid_reply',
  'no_playback_acks_whole_reply', 'audio_halt_3s_mid_reply', 'final_sse_line_no_newline', 'deepseek_reasoning_interleaved', 'barge_in_mid_reply'];

test('the bench reports every scenario; the current code survives every non-fatal one and delivers the expected audio', async () => {
  const report = await runBench({ src: SRC });
  assert.deepEqual(report.results.map(r => r.scenario), IDS);
  for (const r of report.results.filter(r => !r.expectedFatal)) {
    assert.equal(r.survived, true, r.scenario + ' ended: ' + r.endReason);
    assert.equal(r.completed, true, r.scenario + ' did not finish');
    assert.equal(r.fatalErrors, 0, r.scenario);
    assert.ok(Math.abs(r.deliveredMs - r.expectedMs) <= 100, `${r.scenario}: delivered ${r.deliveredMs} of ${r.expectedMs} ms`);
  }
  const by = Object.fromEntries(report.results.map(r => [r.scenario, r]));
  assert.ok(by.audio_halt_3s_mid_reply.virtualS < 25, 'halt: ' + by.audio_halt_3s_mid_reply.virtualS + ' virtual s');
  assert.ok(by.no_playback_acks_whole_reply.virtualS < 25);
  const outage = by.tts_total_outage_5_replies;
  assert.equal(outage.survived, false); assert.equal(outage.endReason, 'voice_unavailable'); assert.equal(outage.fatalErrors, 1);
  const md = markdown(report);
  for (const id of IDS) assert.ok(md.includes(id), id);
  assert.ok(!/undefined|NaN/.test(md));
});

test('the bench tolerates a source tree without the Workers AI adapter (n/a, not a crash)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-src-'));
  try {
    fs.cpSync(SRC, dir, { recursive: true }); fs.rmSync(path.join(dir, 'app.js'));
    const report = await runBench({ src: dir, only: 'sse' });
    assert.equal(report.results.length, 1); assert.equal(report.results[0].survived, 'n/a'); assert.match(report.results[0].note, /app\.js/);
    assert.match(markdown(report), /n\/a/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
