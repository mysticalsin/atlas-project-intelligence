// ATL-130: pure logic for the AI providers admin tab and the Studio Try live panel. No DOM, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/ai-core.js');

const KEY = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX7Q2f';
const SAMPLE = {
  vault: { status: 'ok', needs: [] },
  processorsApproved: [],
  providers: [
    { id: 'openai', label: 'OpenAI', keySource: 'admin', last4: '7Q2f', setAt: new Date(2026, 11, 10, 9, 0).getTime(), testedAt: null, testOk: null, testCode: null,
      engines: [
        { id: 'openai-live', label: 'GPT-Live 1.1', models: ['gpt-live-1.1'], voices: ['marin', 'pearl'], status: 'sandbox' },
        { id: 'openai-realtime', label: 'Realtime 2.1', models: ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'], voices: ['marin'], status: 'sandbox' }] },
    { id: 'google', label: 'Google', keySource: 'none', last4: '', engines: [{ id: 'gemini-live', label: 'Gemini Live', models: ['gemini-live-2.5'], voices: ['Puck'], status: 'sandbox' }] }],
};

test('parseProviders keeps only known fields and never key material', () => {
  const hostile = JSON.parse(JSON.stringify(SAMPLE));
  hostile.providers[0].key = KEY; hostile.providers[0].ct = 'cipher'; hostile.providers[0].iv = 'iv'; hostile.secret = KEY;
  const p = A.parseProviders(hostile);
  assert.ok(!JSON.stringify(p).includes(KEY));
  assert.ok(!JSON.stringify(p).includes('cipher'));
  assert.equal(p.providers.length, 2);
  assert.deepEqual(Object.keys(p.providers[0]).sort(), ['engines', 'id', 'keySource', 'label', 'last4', 'setAt', 'testCode', 'testOk', 'testedAt', 'usable'].sort());
  assert.equal(p.providers[0].usable, true);
  assert.equal(p.providers[1].usable, false);
  assert.equal(p.vault.writable, true);
});

test('parseProviders is defensive about shapes', () => {
  for (const bad of [null, undefined, 'x', 42, [], { providers: 'no' }, { providers: [null, 1, 'x', { id: 'BAD ID' }] }]) {
    const p = A.parseProviders(bad);
    assert.deepEqual(p.providers, []);
    assert.deepEqual(p.approved, []);
  }
  const p = A.parseProviders({ providers: [{ id: 'openai', keySource: 'weird', last4: '<b>x', engines: [{ id: 'openai-live', models: ['ok-model', 'Bad Model!', 5], voices: ['marin', '<script>'] }, { id: 'x y' }] }, { id: 'openai', keySource: 'env' }] });
  assert.equal(p.providers.length, 1, 'duplicates dropped');
  assert.equal(p.providers[0].keySource, 'none');
  assert.equal(p.providers[0].last4, '');
  assert.equal(p.providers[0].label, 'openai');
  assert.deepEqual(p.providers[0].engines.map(e => e.id), ['openai-live']);
  assert.deepEqual(p.providers[0].engines[0].models, ['ok-model']);
  assert.deepEqual(p.providers[0].engines[0].voices, ['marin']);
  assert.equal(p.providers[0].engines[0].status, 'sandbox');
  assert.equal(p.providers[0].engines[0].label, 'openai-live');
});

test('a key the vault cannot decrypt is not usable', () => {
  const p = A.parseProviders({ providers: [{ id: 'openai', keySource: 'admin', usable: false, last4: 'abcd' }] });
  assert.equal(p.providers[0].usable, false);
  const v = A.cardView(p.providers[0], []);
  assert.match(v.sourceLine, /cannot be read/);
  assert.equal(v.canRemove, true);
});

test('vault BLOCKED_EXTERNAL: not writable, setting names only', () => {
  const p = A.parseProviders({ vault: { status: 'BLOCKED_EXTERNAL', needs: ['AI_KEYS_SECRET', 'set it to sk-live-xyz please'] }, providers: [] });
  assert.equal(p.vault.writable, false);
  assert.deepEqual(p.vault.needs, ['AI_KEYS_SECRET']);
  assert.match(A.vaultLine(p.vault), /AI_KEYS_SECRET/);
  assert.equal(A.vaultLine(A.parseProviders(SAMPLE).vault), '');
});

test('cardView: source line, remove only for admin keys, sandbox line unless approved', () => {
  const p = A.parseProviders(SAMPLE);
  const v = A.cardView(p.providers[0], p.approved);
  assert.equal(v.sourceLine, 'Key set by an admin, ends ...7Q2f, 10 Dec');
  assert.equal(v.canRemove, true);
  assert.equal(v.saveLabel, 'Replace key');
  assert.equal(v.sandboxLine, 'Sandbox only: not approved for consultant interviews');
  assert.equal(v.word, 'Usable');
  const approved = A.cardView(p.providers[0], ['openai']);
  assert.equal(approved.sandboxLine, '');
  const g = A.cardView(p.providers[1], []);
  assert.equal(g.sourceLine, 'No key set');
  assert.equal(g.canRemove, false);
  assert.equal(g.saveLabel, 'Save key');
  assert.equal(g.word, 'No key');
  const env = A.cardView(A.parseProviders({ providers: [{ id: 'google', label: 'Google', keySource: 'env', last4: 'wxyz' }] }).providers[0], []);
  assert.equal(env.sourceLine, 'Key from the deployment settings, ends ...wxyz');
  assert.equal(env.canRemove, false);
  for (const view of [v, approved, g, env]) assert.ok(!JSON.stringify(view).includes(KEY));
});

test('cardView: last test line', () => {
  const p = A.parseProviders({ providers: [{ id: 'openai', keySource: 'admin', last4: 'abcd', testedAt: '2026-12-10T12:00:00Z', testOk: false, testCode: 'auth' }] }).providers[0];
  assert.match(A.cardView(p, []).lastTest, /^Last test \d{1,2} Dec: auth$/);
  const ok = A.parseProviders({ providers: [{ id: 'openai', keySource: 'admin', testedAt: 1796904000, testOk: true }] }).providers[0];
  assert.match(A.cardView(ok, []).lastTest, /^Last test \d{1,2} Dec: ok$/, 'seconds are accepted');
});

test('dateLabel accepts ms, seconds and ISO, rejects junk', () => {
  assert.equal(A.dateLabel(new Date(2026, 11, 10, 15).getTime()), '10 Dec');
  assert.equal(A.dateLabel(Math.floor(new Date(2026, 0, 3, 12).getTime() / 1000)), '3 Jan');
  assert.equal(A.dateLabel(''), '');
  assert.equal(A.dateLabel('not a date'), '');
  assert.equal(A.dateLabel(null), '');
});

test('validateKey mirrors the server and never echoes the value', () => {
  assert.deepEqual(A.validateKey('openai', KEY), { ok: true });
  assert.deepEqual(A.validateKey('google', 'AIzaSyD-abcdefghijklmnopqrstuv'), { ok: true });
  const cases = [['openai', ''], ['openai', 'sk-short'], ['openai', 'pk-' + 'a'.repeat(30)], ['openai', 'sk-abc def' + 'a'.repeat(20)], ['google', 'a'.repeat(513)], ['google', 'abcdefghij\tabcdefghijk'], ['google', 'abcdefghijklmnopqrstuvwxyzé'], ['openai', null]];
  for (const [prov, val] of cases) {
    const r = A.validateKey(prov, val);
    assert.equal(r.ok, false, prov + ' ' + String(val).slice(0, 8));
    assert.equal(r.code, 'bad_key');
    if (val) assert.ok(!r.message.includes(val) && !r.message.includes(String(val).slice(0, 10)));
  }
  assert.match(A.validateKey('openai', 'pk-' + 'a'.repeat(30)).message, /sk-/);
  assert.equal(A.validateKey('google', 'a'.repeat(512)).ok, true);
  assert.equal(A.validateKey('google', 'a'.repeat(19)).ok, false);
});

test('testResultText: ms on success, readable code on failure, hostile codes collapse', () => {
  assert.equal(A.testResultText({ ok: true, ms: 212.4 }), 'Connection ok · 212 ms');
  assert.equal(A.testResultText({ ok: true }), 'Connection ok');
  assert.match(A.testResultText({ ok: false, code: 'auth' }), /refused the key.*\(auth\)/);
  assert.match(A.testResultText({ ok: false, code: 'rate_limited' }), /\(rate_limited\)/);
  assert.match(A.testResultText({ ok: false, code: 'not_configured' }), /\(not_configured\)/);
  assert.match(A.testResultText({ ok: false, code: 'Bearer sk-abc' }), /\(upstream\)/);
  assert.match(A.testResultText(null), /\(upstream\)/);
});

test('modelIdOk follows the contract pattern', () => {
  for (const ok of ['gpt-live-1.1', 'gpt-realtime-2.1-mini', 'models:gemini-2.5', 'a1']) assert.equal(A.modelIdOk(ok), true, ok);
  for (const bad of ['', 'a', 'GPT', '-abc', 'a b', 'a/b', 'a'.repeat(82), null, 5]) assert.equal(A.modelIdOk(bad), false, String(bad));
  assert.equal(A.modelIdOk('a'.repeat(81)), true);
});

test('engineOptions: only usable providers, provider label carried for the banner', () => {
  const opts = A.engineOptions(A.parseProviders(SAMPLE));
  assert.deepEqual(opts.map(o => o.id), ['openai-live', 'openai-realtime']);
  assert.equal(opts[0].providerLabel, 'OpenAI');
  assert.equal(A.usableAny(A.parseProviders(SAMPLE)), true);
  assert.equal(A.usableAny(A.parseProviders({ providers: [{ id: 'openai', keySource: 'none', engines: [{ id: 'openai-realtime', models: ['m1'] }] }] })), false);
  assert.equal(A.usableAny(A.parseProviders({ providers: [{ id: 'openai', keySource: 'env', engines: [] }] })), false, 'a key with no engine cannot try live');
  assert.equal(A.bannerText('OpenAI'), 'Sandbox: audio goes to OpenAI. Do not use real customer content.');
});

test('ticketBody: allowlisted model, or a valid custom ID that overrides it', () => {
  const eng = A.engineOptions(A.parseProviders(SAMPLE))[1];
  assert.deepEqual(A.ticketBody(eng, { model: 'gpt-realtime-2.1-mini', voice: 'marin', custom: '' }), { ok: true, body: { engine: 'openai-realtime', model: 'gpt-realtime-2.1-mini', voice: 'marin' } });
  assert.deepEqual(A.ticketBody(eng, { model: 'gpt-realtime-2.1', voice: 'marin', custom: '  gpt-realtime-2.2-preview ' }), { ok: true, body: { engine: 'openai-realtime', model: 'gpt-realtime-2.2-preview', voice: 'marin' } });
  assert.equal(A.ticketBody(eng, { model: 'gpt-realtime-2.1', voice: 'marin', custom: 'Bad Model' }).code, 'bad_model');
  assert.equal(A.ticketBody(eng, { model: 'not-listed', voice: 'marin', custom: '' }).code, 'bad_model');
  assert.equal(A.ticketBody(eng, { model: 'gpt-realtime-2.1', voice: 'nope', custom: '' }).code, 'bad_voice');
  assert.equal(A.ticketBody(null, {}).code, 'bad_engine');
});

test('live machine: the happy path and one Start in flight', () => {
  let s = A.liveInitial();
  assert.equal(s.status, 'idle');
  let r = A.liveTransition(s, { type: 'start' });
  assert.equal(r.state.status, 'ticketing'); assert.deepEqual(r.effects, ['mic', 'ticket']); s = r.state;
  for (const busy of ['ticketing', 'connecting', 'live', 'ending']) {
    const again = A.liveTransition({ status: busy }, { type: 'start' });
    assert.equal(again.ignored, true, busy); assert.equal(again.state.status, busy); assert.deepEqual(again.effects, []);
  }
  r = A.liveTransition(s, { type: 'ticket_ok' }); assert.equal(r.state.status, 'connecting'); assert.deepEqual(r.effects, ['open_socket']); s = r.state;
  r = A.liveTransition(s, { type: 'ready' }); assert.equal(r.state.status, 'live'); assert.deepEqual(r.effects, ['start_timer']); s = r.state;
  r = A.liveTransition(s, { type: 'stop' }); assert.equal(r.state.status, 'ending'); assert.deepEqual(r.effects, ['send_stop']); assert.equal(r.state.reason, 'stopped'); s = r.state;
  assert.equal(A.liveTransition(s, { type: 'stop' }).ignored, true, 'a second Stop while ending is ignored');
  r = A.liveTransition(s, { type: 'end', reason: 'stopped' }); assert.equal(r.state.status, 'ended'); assert.deepEqual(r.effects, ['release']); s = r.state;
  r = A.liveTransition(s, { type: 'start' }); assert.equal(r.state.status, 'ticketing', 'start again after ended');
});

test('live machine: cap, closes, failures and illegal events', () => {
  const cap = A.liveTransition({ status: 'live' }, { type: 'cap' });
  assert.equal(cap.state.status, 'ending'); assert.equal(cap.state.reason, 'time_cap'); assert.deepEqual(cap.effects, ['send_stop']);
  const closedWhileEnding = A.liveTransition(cap.state, { type: 'closed' });
  assert.equal(closedWhileEnding.state.status, 'ended'); assert.equal(closedWhileEnding.state.reason, 'time_cap');
  const closedLive = A.liveTransition({ status: 'live' }, { type: 'closed' });
  assert.equal(closedLive.state.status, 'error'); assert.equal(closedLive.state.code, 'closed');
  const closedConnecting = A.liveTransition({ status: 'connecting' }, { type: 'closed' });
  assert.equal(closedConnecting.state.status, 'error');
  const stopEarly = A.liveTransition({ status: 'ticketing' }, { type: 'stop' });
  assert.equal(stopEarly.state.status, 'ended'); assert.deepEqual(stopEarly.effects, ['release']);
  const stopConnecting = A.liveTransition({ status: 'connecting' }, { type: 'stop' });
  assert.equal(stopConnecting.state.status, 'ended'); assert.deepEqual(stopConnecting.effects, ['release']);
  const fail = A.liveTransition({ status: 'ticketing' }, { type: 'fail', code: 'Bearer sk-xyz' });
  assert.equal(fail.state.status, 'error'); assert.equal(fail.state.code, 'upstream'); assert.deepEqual(fail.effects, ['release']);
  const serverEnd = A.liveTransition({ status: 'live' }, { type: 'end', reason: 'idle' });
  assert.equal(serverEnd.state.status, 'ended'); assert.equal(serverEnd.state.reason, 'idle');
  for (const [status, type] of [['idle', 'ready'], ['idle', 'stop'], ['idle', 'ticket_ok'], ['connecting', 'ticket_ok'], ['live', 'ready'], ['ended', 'cap'], ['error', 'end'], ['ticketing', 'ready'], ['bogus', 'start'], ['live', 'nonsense']]) {
    const r = A.liveTransition({ status }, { type });
    assert.equal(r.ok, false, status + ' + ' + type); assert.equal(r.rejection.illegal, true); assert.equal(r.state.status, status);
  }
  assert.equal(A.liveTransition({ status: 'error', code: 'x' }, { type: 'reset' }).state.status, 'idle');
  assert.equal(A.liveTransition({ status: 'live' }, { type: 'reset' }).ok, false);
  assert.equal(A.liveBusy({ status: 'live' }), true); assert.equal(A.liveBusy({ status: 'ended' }), false);
});

test('parseFrame: binary audio, the four text frames, junk ignored', () => {
  const buf = new ArrayBuffer(960);
  assert.equal(A.parseFrame(buf).kind, 'audio');
  assert.equal(A.parseFrame(buf).pcm.byteLength, 960);
  assert.equal(A.parseFrame(new ArrayBuffer(961)).pcm.byteLength, 960, 'an odd byte is dropped');
  assert.equal(A.parseFrame(new ArrayBuffer(1)).kind, 'ignore');
  assert.equal(A.parseFrame(new Uint8Array(4)).kind, 'audio', 'a typed array is accepted');
  assert.deepEqual(A.parseFrame('{"type":"ready"}'), { kind: 'ready' });
  assert.deepEqual(A.parseFrame('{"type":"transcript","who":"you","text":"Hello","final":false}'), { kind: 'transcript', who: 'you', text: 'Hello', final: false });
  assert.deepEqual(A.parseFrame('{"type":"transcript","who":"atlas","text":"Hi","final":true}'), { kind: 'transcript', who: 'atlas', text: 'Hi', final: true });
  assert.equal(A.parseFrame('{"type":"transcript","who":"admin","text":"x"}').kind, 'ignore');
  assert.equal(A.parseFrame('{"type":"transcript","who":"you","text":"' + 'x'.repeat(5000) + '"}').text.length, 2000);
  assert.deepEqual(A.parseFrame('{"type":"end","reason":"time_cap"}'), { kind: 'end', reason: 'time_cap' });
  assert.deepEqual(A.parseFrame('{"type":"end"}'), { kind: 'end', reason: 'stopped' });
  assert.deepEqual(A.parseFrame('{"type":"error","code":"auth"}'), { kind: 'error', code: 'auth' });
  assert.deepEqual(A.parseFrame('{"type":"error","code":"<img>"}'), { kind: 'error', code: 'upstream' });
  assert.deepEqual(A.parseFrame('{"type":"interrupt"}'), { kind: 'interrupt' });
  assert.equal(A.parseFrame('{"type":"played","ms":5}').kind, 'ignore');
  for (const junk of ['', 'not json', '[]', '{"type":"weird"}', '{"type":"ready"', 5, null, undefined, {}]) assert.equal(A.parseFrame(junk).kind, 'ignore', String(junk));
});

test('transcriptApply: deltas append, final replaces with full text, sides are separate, capped', () => {
  let lines = [];
  lines = A.transcriptApply(lines, { who: 'you', text: 'Hel', final: false });
  lines = A.transcriptApply(lines, { who: 'atlas', text: 'Good', final: false });
  lines = A.transcriptApply(lines, { who: 'you', text: 'lo', final: false });
  assert.deepEqual(lines.map(l => [l.who, l.text, l.final]), [['you', 'Hello', false], ['atlas', 'Good', false]]);
  lines = A.transcriptApply(lines, { who: 'you', text: 'Hello there.', final: true });
  assert.deepEqual(lines[0], { who: 'you', text: 'Hello there.', final: true });
  lines = A.transcriptApply(lines, { who: 'atlas', text: '', final: true });
  assert.deepEqual(lines[1], { who: 'atlas', text: 'Good', final: true }, 'an empty final keeps the accumulated text');
  lines = A.transcriptApply(lines, { who: 'you', text: 'Next', final: false });
  assert.equal(lines.length, 3);
  const before = lines;
  A.transcriptApply(lines, { who: 'you', text: 'x', final: false });
  assert.equal(before[2].text, 'Next', 'input is not mutated');
  let many = [];
  for (let i = 0; i < 450; i++) many = A.transcriptApply(many, { who: i % 2 ? 'you' : 'atlas', text: 'l' + i, final: true });
  assert.ok(many.length <= 400);
  assert.equal(many[many.length - 1].text, 'l449');
  const long = A.transcriptApply([{ who: 'you', text: 'x'.repeat(1990), final: false }], { who: 'you', text: 'y'.repeat(50), final: false });
  assert.equal(long[0].text.length, 2000);
});

test('clock and end/error text', () => {
  assert.equal(A.clock(0), '00:00');
  assert.equal(A.clock(65_400), '01:05');
  assert.equal(A.clock(A.CAP_MS), '05:00');
  assert.equal(A.CAP_MS, 300000);
  assert.equal(A.endText('stopped'), 'Session ended.');
  assert.match(A.endText('time_cap'), /5 minute cap/);
  assert.match(A.endText('idle'), /60 seconds/);
  assert.match(A.endText('Bearer x'), /\(upstream\)/);
  assert.match(A.liveErrorText('mic_denied'), /microphone/i);
  assert.match(A.liveErrorText('rate_limited'), /\(rate_limited\)/);
  assert.match(A.liveErrorText('closed'), /connection closed/i);
  assert.match(A.liveErrorText('<x>'), /\(upstream\)/);
});

test('PCM helpers: clamp, round trip, linear resample length, rms', () => {
  const f = new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]);
  const p = A.floatToPcm16(f);
  assert.deepEqual(Array.from(p), [0, 16383, -16384, 32767, -32768, 32767, -32768]);
  const back = A.pcm16ToFloat(new Int16Array([0, 16384, -32768]));
  assert.deepEqual(Array.from(back), [0, 0.5, -1]);
  assert.equal(A.resampleLinear(new Float32Array(480), 48000, 24000).length, 240);
  assert.equal(A.resampleLinear(new Float32Array(441), 44100, 24000).length, 240);
  const same = new Float32Array([0.1, 0.2]);
  assert.equal(A.resampleLinear(same, 24000, 24000), same);
  const ramp = A.resampleLinear(new Float32Array([0, 1, 2, 3]), 24000, 48000);
  assert.equal(ramp.length, 8); assert.equal(ramp[0], 0); assert.equal(ramp[2], 1);
  assert.equal(A.rms(new Float32Array([0, 0])), 0);
  assert.ok(Math.abs(A.rms(new Float32Array([0.5, -0.5])) - 0.5) < 1e-9);
  assert.equal(A.rms(new Float32Array(0)), 0);
});

test('keyErrorText and codeFor: short codes only', () => {
  assert.match(A.keyErrorText('bad_key'), /refused the key format \(bad_key\)/);
  assert.match(A.keyErrorText('weird_one', 'remove'), /^The key was not removed \(weird_one\)\.$/);
  assert.match(A.keyErrorText('sk-abc'), /\(upstream\)/);
  assert.equal(A.codeFor(429, null), 'rate_limited');
  assert.equal(A.codeFor(403, {}), 'forbidden');
  assert.equal(A.codeFor(503, null), 'not_configured');
  assert.equal(A.codeFor(400, null), 'bad_request');
  assert.equal(A.codeFor(500, { code: 'auth' }), 'auth');
  assert.equal(A.codeFor(500, { code: 'Bearer x' }), 'upstream');
});

test('parseProviders: the corrected engine ids and the AI_KEYS_SECRET need', () => {
  const p = A.parseProviders({ vault: { status: 'BLOCKED_EXTERNAL', needs: ['AI_KEYS_SECRET'] }, providers: [{ id: 'google', label: 'Google', keySource: 'env', engines: [{ id: 'gemini-live', label: 'Gemini Live', models: ['gemini-2.5-flash-native-audio'], voices: ['Puck'], status: 'sandbox' }] }] });
  assert.deepEqual(A.engineOptions(p).map(e => [e.id, e.provider]), [['gemini-live', 'google']]);
  assert.deepEqual(p.vault.needs, ['AI_KEYS_SECRET']);
});

test('liveSocketArgs: no query string, ticket only as a subprotocol, token characters only', () => {
  const t = 'abcDEF0123456789.sig-_~+';
  assert.deepEqual(A.liveSocketArgs('https://atlas.test', t), { url: 'wss://atlas.test/api/admin/ai/live', protocols: ['atlas-live', 'ticket.' + t] });
  assert.equal(A.liveSocketArgs('http://localhost:8787', t).url, 'ws://localhost:8787/api/admin/ai/live');
  assert.ok(!A.liveSocketArgs('https://atlas.test', t).url.includes('?'));
  for (const bad of ['short', 'has space in it 12345', 'slash/is/not/a/token1', 'eq=eq=eq=eq=eq=eq=', null, 'x'.repeat(2049)]) assert.equal(A.liveSocketArgs('https://atlas.test', bad), null, String(bad).slice(0, 12));
  assert.equal(A.liveSocketArgs('https://atlas.test/path', t), null);
  assert.equal(A.liveSocketArgs('null', t), null);
});

// ---- review fixes (H1, L2, L6) ----
const pcm = ms => new ArrayBuffer(Math.round(24 * ms) * 2); // PCM16 mono 24 kHz
const msOf = bufs => bufs.reduce((s, b) => s + b.byteLength / 48, 0);

test('playback pacing: a 2 s burst is held on the main thread and fed about 200 ms ahead of the player, nothing dropped (H1)', () => {
  const q = A.playQueue();
  for (let i = 0; i < 20; i++) A.playPush(q, pcm(100));
  assert.equal(Math.round(A.playQueuedMs(q)), 2000, 'the whole burst is queued');
  let t = 0, player = 0, played = 0, sent = 0, peak = 0;
  const feed = () => { const out = A.playTake(q, t); const ms = msOf(out); player += ms; sent += ms; peak = Math.max(peak, player); };
  feed();
  assert.ok(player >= 200 && player <= 240, 'about 200 ms ahead at first, not the burst: ' + player);
  // the worklet plays in real time and reports its queue every ~32 ms
  while (t < 3000) { t += 32; const p = Math.min(player, 32); player -= p; played += p; A.playMeter(q, player, t); feed(); }
  assert.equal(Math.round(sent), 2000, 'every sample of the burst was sent');
  assert.equal(Math.round(played), 2000, 'and played');
  assert.ok(peak <= 300, 'the 350 ms worklet ring never overflows: peak ' + peak);
  assert.equal(A.playQueuedMs(q), 0);
});

test('playback pacing: large frames are sliced, a meter that missed posts still in flight cannot overfill the ring, interrupt clears (H1)', () => {
  const q = A.playQueue();
  A.playPush(q, pcm(1000));
  const first = A.playTake(q, 0);
  assert.ok(first.every(b => b.byteLength <= 48 * 40), 'frames are at most 40 ms each');
  assert.ok(msOf(first) >= 200 && msOf(first) <= 240);
  // a meter produced before those posts arrived says 0: posts from the last 50 ms still count as queued
  A.playMeter(q, 0, 5);
  assert.equal(A.playTake(q, 5).length, 0, 'nothing more until the in-flight posts are older than the guard');
  A.playMeter(q, 150, 80);
  assert.ok(msOf(A.playTake(q, 80)) > 0, 'refilled once the meter is trusted again');
  // odd byte lengths keep whole samples
  const odd = A.playQueue(); A.playPush(odd, new ArrayBuffer(7)); assert.equal(A.playTake(odd, 0)[0].byteLength, 6);
  // interrupt and stop
  A.playClear(q);
  assert.equal(A.playQueuedMs(q), 0);
  assert.deepEqual(A.playTake(q, 200), []);
  A.playPush(q, pcm(100));
  assert.ok(msOf(A.playTake(q, 200)) === 100, 'after a clear the next reply starts at once, ahead estimate reset');
  // the main-thread queue is bounded (a misbehaving server cannot grow it without limit): the oldest audio goes first
  const big = A.playQueue();
  for (let i = 0; i < 1300; i++) A.playPush(big, pcm(100));
  assert.ok(A.playQueuedMs(big) <= A.PLAY_MAX_MS);
  // the synchronous ScriptProcessor fallback passes no clock: its queue length is exact
  const s = A.playQueue(); A.playPush(s, pcm(500)); A.playTake(s); A.playMeter(s, 0); assert.ok(msOf(A.playTake(s)) >= 200);
});

test('testResultText names the deployment key when that is the one tested (L2)', () => {
  assert.equal(A.testResultText({ ok: true, ms: 90, source: 'admin' }), 'Connection ok · 90 ms');
  assert.equal(A.testResultText({ ok: true, ms: 90, source: 'env' }), 'Connection ok · 90 ms (key from the deployment settings)');
  assert.equal(A.testResultText({ ok: false, code: 'auth', source: 'env' }), 'The provider refused the key (auth). Tested the key from the deployment settings.');
  assert.equal(A.testResultText({ ok: true, source: 'evil<script>' }), 'Connection ok');
});

test('liveSocketArgs honours the app base path the API calls use (L6)', () => {
  const t = 'abcDEF0123456789.sig-_~+';
  assert.equal(A.liveSocketArgs('https://atlas.test', t, '/run/atlas/api/admin/ai/live').url, 'wss://atlas.test/run/atlas/api/admin/ai/live');
  assert.equal(A.liveSocketArgs('https://atlas.test', t, '/run/atlas-dev/api/admin/ai/live').url, 'wss://atlas.test/run/atlas-dev/api/admin/ai/live');
  assert.equal(A.liveSocketArgs('https://atlas.test', t, '/api/admin/ai/live').url, 'wss://atlas.test/api/admin/ai/live');
  assert.equal(A.liveSocketArgs('https://atlas.test', t).url, 'wss://atlas.test/api/admin/ai/live', 'no path: the root route');
  for (const bad of ['/api/admin/ai/live?ticket=x', '//evil.test/api/admin/ai/live', '/run/../api/admin/ai/live', 'api/admin/ai/live', '/api/admin/ai/other', '/x#/api/admin/ai/live', 7])
    assert.equal(A.liveSocketArgs('https://atlas.test', t, bad), null, String(bad));
});
