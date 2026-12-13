// ATL-130 in a real browser, fetch routed and WebSocket stubbed: the admin "AI providers" tab (cards, key save/remove, test, sandbox line,
// vault blocked, deep link) and the Studio "Try live" panel (enable rule, Start -> ticket -> socket -> transcripts -> Stop, interrupt, timer
// cap, errors, played-PCM orb, keyboard, reduced motion, mobile, the ScriptProcessor fallback). Synthetic data only; no network.
//   NODE_PATH=/path/to/node_modules node tests/ai_browser.js      (CHROMIUM_PATH optional; SHOTS=/dir writes screenshots)
// The WebSocket is an init-script stub, not page.routeWebSocket: Playwright's mock always reports protocol "" and the page checks the
// echoed subprotocol 'atlas-live'. The microphone is Chromium's fake device.
const fs = require('fs'), path = require('path');
let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { console.error('SKIP: playwright-core not found (set NODE_PATH)'); process.exit(2); } }
const H = fs.readFileSync(process.env.HTML_PATH || path.join(__dirname, '..', 'ATLAS_Project_Intelligence.html'), 'utf8');
const ERR = [], CALLS = [];
let pass = 0;
const check = (n, v) => { console.log((v ? 'PASS ' : 'FAIL ') + n); if (!v) { process.exitCode = 1; throw new Error('FAILED: ' + n); } pass++; };

const SECRET = 'sk-proj-SYNTHETIC-NEVER-SHOWN-0000';
const NEW_KEY = 'sk-test-SYNTHETICabcdefghijklmnopWXYZ';
const TICKET = 'tkt.' + 'a'.repeat(40) + '.sig_-~';
const ENGINES_OPENAI = [
  { id: 'openai-live', label: 'GPT-Live 1.1', models: ['gpt-live-1.1'], voices: ['marin', 'pearl'], status: 'sandbox' },
  { id: 'openai-realtime', label: 'Realtime 2.1', models: ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'], voices: ['marin', 'cedar'], status: 'sandbox' }];
const ENGINES_GOOGLE = [{ id: 'gemini-live', label: 'Gemini Live', models: ['gemini-2.5-flash-native-audio'], voices: ['Puck'], status: 'sandbox' }];
const providers = (o = {}) => ({
  vault: o.vault || { status: 'ok', needs: [] }, processorsApproved: o.approved || [],
  providers: [
    { id: 'openai', label: 'OpenAI', keySource: o.openai || 'admin', last4: o.last4 || '7Q2f', setAt: new Date(2026, 11, 10, 9).getTime(), testedAt: null, testOk: null, testCode: null, key: SECRET, ct: 'CIPHERTEXT', engines: ENGINES_OPENAI },
    { id: 'google', label: 'Google', keySource: o.google || 'none', last4: '', setAt: null, testedAt: null, testOk: null, testCode: null, engines: ENGINES_GOOGLE }] });
const FEATURES = { bids: false, ask: false, spokenAsk: false, wins: false };
const boot = role => ({ protocol: 'atlas-personaplex-pcm-v1', provider: 'workers', providerLabel: 'ATLAS voice', csrf: 'tok', identity: { name: role + '@example.com', mode: 'access', subjectKey: role }, email: role + '@example.com',
  library: true, libraryRole: role, voices: ['atlas'], defaultVoice: 'atlas', captureRequired: true, codecAvailable: true, busy: false, capacity: 1, maxSeconds: 900, speakingSeconds: 600, memory: false, transcription: true, playbackAck: true, jevClassify: false, features: FEATURES });
const STUDIO = { active: { version: 0, setAt: '', setBy: '' }, versions: [], drafts: [], library: { presets: [] }, allowlists: {}, v0Hash: 'h'.repeat(64) };

// cfg: { providers: fn -> body | {status, json}, putMode, deleteMode, testMode, ticketMode: 'ok'|'429'|'hold', hold: [] }
function router(cfg) {
  cfg.held = [];
  return async route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    if (u.origin !== 'https://atlas.test') return route.abort();
    if (p === '/') return route.fulfill({ body: H, contentType: 'text/html' });
    if (p === '/api/bootstrap') return route.fulfill({ json: { ...boot('admin'), ...(cfg.sandbox ? { studioSandbox: true } : {}) } });
    if (!p.startsWith('/api/')) return route.fulfill({ status: 404, body: '' });
    CALLS.push({ m, p, q: u.search, csrf: req.headers()['x-atlas-csrf'], body: req.postData() });
    if (p === '/api/admin/ai/providers' && m === 'GET') {
      if (cfg.get503) return route.fulfill({ status: 503, json: { error: 'The AI provider store is unavailable.' } });
      return route.fulfill({ json: cfg.state() });
    }
    let mm;
    if ((mm = p.match(/^\/api\/admin\/ai\/providers\/(openai|google)\/key$/))) {
      if (m === 'PUT') {
        if (cfg.putMode === 'hold') { cfg.held.push(route); return; }
        if (cfg.putMode === 'bad') return route.fulfill({ status: 400, json: { error: 'bad key', code: 'bad_key' } });
        cfg.saved = true; return route.fulfill({ json: { ok: true, last4: 'WXYZ' } });
      }
      if (m === 'DELETE') { cfg.removed = true; return route.fulfill({ json: { ok: true } }); }
    }
    if ((mm = p.match(/^\/api\/admin\/ai\/providers\/(openai|google)\/test$/)) && m === 'POST') {
      if (cfg.testMode === 'hold') { cfg.held.push(route); return; }
      return route.fulfill({ json: cfg.testMode === 'err' ? { ok: false, code: 'auth' } : { ok: true, ms: 212 } });
    }
    if (p === '/api/admin/ai/live/ticket' && m === 'POST') {
      if (cfg.ticketMode === '429') return route.fulfill({ status: 429, json: { error: 'slow down', code: 'rate_limited' } });
      if (cfg.ticketMode === 'hold') { cfg.held.push(route); return; }
      return route.fulfill({ json: { ticket: TICKET, expiresIn: 60 } });
    }
    if (p === '/api/library/admin/studio') return route.fulfill({ json: STUDIO });
    if (p === '/api/library/admin/studio/versions/0') return route.fulfill({ json: { version: 0, hash: 'h'.repeat(64), data: {} } });
    if (p === '/api/library/admin/metrics') return route.fulfill({ json: { events: 0, errors: 0, tokens: { actualIn: 0, missing: 0, unknown: 0 }, latencyMs: { average: null }, workflow: { published: 0, awaiting_manager: 0, awaiting_presales: 0, admin_test: 0 }, series: [], estimatedCost: null, note: 'n' } });
    if (p === '/api/library/invitations') return route.fulfill({ json: { items: [] } });
    if (p === '/api/library') return route.fulfill({ json: { items: [], total: 0, facets: { country: {}, industry: {} } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked: ' + p } });
  };
}
const callsTo = (p, m) => CALLS.filter(c => c.p === p && (!m || c.m === m));

// The WebSocket stub and a microphone-track recorder. window.__ws.echo sets the echoed subprotocol; __ws.autoEnd answers a stop with end.
const INIT = `(() => {
  const W = window.__ws = { all: [], echo: 'atlas-live', autoEnd: true };
  class FakeWS extends EventTarget {
    constructor(url, protocols) { super(); this.url = String(url); this.protocols = protocols; this.readyState = 0; this.protocol = ''; this.binaryType = 'blob'; this.bufferedAmount = 0; this.sent = []; W.all.push(this);
      setTimeout(() => { if (this.readyState !== 0) return; this.readyState = 1; this.protocol = W.echo; this.onopen && this.onopen({}); }, 10); }
    send(d) { if (this.readyState !== 1) return; this.sent.push(typeof d === 'string' ? d : { bytes: d.byteLength });
      if (typeof d === 'string' && W.autoEnd && JSON.parse(d).type === 'stop') setTimeout(() => this.msg(JSON.stringify({ type: 'end', reason: 'stopped' })), 20); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.closedByClient = true; this.onclose && this.onclose({ code: 1000 }); }
    msg(data) { this.onmessage && this.onmessage({ data }); }
    drop() { this.readyState = 3; this.onclose && this.onclose({ code: 1006 }); }
  }
  FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
  window.WebSocket = FakeWS;
  W.tracks = [];
  const gum = navigator.mediaDevices && navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  if (gum) navigator.mediaDevices.getUserMedia = async c => { if (W.denyMic) throw new DOMException('denied', 'NotAllowedError'); const s = await gum(c); W.tracks.push(...s.getTracks()); return s; };
  // Review fixes: count samples the duplex worklet drops (its meter reports them), record audio contexts, and make the worklet module fail on demand.
  W.dropped = 0; W.ctxs = [];
  const AC0 = window.AudioContext; if (AC0) window.AudioContext = class extends AC0 { constructor(...a) { super(...a); W.ctxs.push(this); } };
  const N0 = window.AudioWorkletNode; if (N0) window.AudioWorkletNode = class extends N0 { constructor(...a) { super(...a); this.port.addEventListener('message', e => { const m = e.data; if (m && m.type === 'meter') W.dropped += Number(m.droppedSamples) || 0; }); } };
  if (window.AudioWorklet) { const add = AudioWorklet.prototype.addModule; AudioWorklet.prototype.addModule = function (...a) { return W.failAddModule ? Promise.reject(new DOMException('blocked', 'AbortError')) : add.apply(this, a); }; }
  if (window.__noWorklet) delete window.AudioWorkletNode;
})();`;
// A burst of n 100 ms frames of a 440 Hz tone, all at once (a provider streams faster than real time). Returns how long the orb showed
// played audio, the samples the worklet dropped meanwhile, and (interruptAfter ms) the settle time after an interrupt and whether anything resumed.
const burst = (pg, n, interruptAfter = 0) => pg.evaluate(async ([n, cut]) => {
  const ws = window.__ws.all.at(-1), orb = document.getElementById('aiLiveOrb'), d0 = window.__ws.dropped;
  const until = (want, every = 5) => new Promise(r => { const t = setInterval(() => { if (orb.dataset.level === want) { clearInterval(t); r(); } }, every); });
  await until('0');
  for (let k = 0; k < n; k++) { const m = 2400, x = new Int16Array(m); for (let i = 0; i < m; i++) x[i] = Math.round(Math.sin(2 * Math.PI * 440 * (k * m + i) / 24000) * 12000); ws.msg(x.buffer); }
  await until('1'); const on = performance.now();
  if (cut) {
    await new Promise(r => setTimeout(r, cut)); const t0 = performance.now(); ws.msg(JSON.stringify({ type: 'interrupt' })); await until('0'); const settle = performance.now() - t0;
    let resumed = false; const end = performance.now() + 600; while (performance.now() < end) { if (orb.dataset.level === '1') resumed = true; await new Promise(r => setTimeout(r, 5)); }
    return { settle, resumed, dropped: window.__ws.dropped - d0 };
  }
  await until('0'); return { ms: performance.now() - on, dropped: window.__ws.dropped - d0 };
}, [n, interruptAfter]);
const NO_WORKLET = 'window.__noWorklet = true;';

const lastWs = pg => pg.evaluate(() => { const w = window.__ws.all.at(-1); return w ? { url: w.url, protocols: w.protocols, sent: w.sent, closed: w.readyState === 3 } : null; });
const serverSays = (pg, frame) => pg.evaluate(f => window.__ws.all.at(-1).msg(JSON.stringify(f)), frame);
// A 440 Hz tone, 24 kHz PCM16, sent as one binary frame.
const tone = (pg, sec = 0.2, amp = 12000) => pg.evaluate(([s, a]) => { const n = Math.round(24000 * s), x = new Int16Array(n); for (let i = 0; i < n; i++) x[i] = Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * a); window.__ws.all.at(-1).msg(x.buffer); }, [sec, amp]);
const levelOf = pg => pg.evaluate(() => ({ meter: document.getElementById('aiLiveLevel').value, orb: document.getElementById('aiLiveOrb').dataset.level, css: document.getElementById('aiLiveOrb').style.getPropertyValue('--ai-level') }));
const shot = async (pg, name) => { if (process.env.SHOTS) await pg.screenshot({ path: path.join(process.env.SHOTS, name), fullPage: true }); };
const noStorage = pg => pg.evaluate(k => { const all = []; for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) all.push(s.key(i) + '=' + s.getItem(s.key(i))); return !all.some(x => x.includes(k)) && !location.href.includes(k); }, 'SYNTHETIC');

(async () => {
  const br = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  async function open(cfg, hash, { w = 1366, h = 1000, reduced = false, worklet = true } = {}) {
    const ctx = await br.newContext({ viewport: { width: w, height: h }, reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await ctx.grantPermissions(['microphone'], { origin: 'https://atlas.test' });
    const pg = await ctx.newPage(); pg.on('pageerror', e => ERR.push(e.message));
    if (!worklet) await pg.addInitScript(NO_WORKLET);
    await pg.addInitScript(INIT);
    await pg.route('**/*', router(cfg)); await pg.goto('https://atlas.test/' + hash); return pg;
  }
  async function openLive(pg) {
    await pg.locator('#aiLive').evaluate(d => { d.open = true; });
    await pg.locator('#aiLiveStart:not([disabled])').waitFor();
  }
  async function goLive(pg) {
    await pg.locator('#aiLiveStart').click();
    await pg.waitForFunction(() => window.__ws.all.length > 0 && window.__ws.all.at(-1).readyState === 1);
    await serverSays(pg, { type: 'ready' });
    await pg.locator('#aiLive[data-state=live]').waitFor();
  }
  try {
    // ---------- Admin -> AI providers ----------
    let st = { openai: 'admin' };
    const A = { state: () => providers(st), testMode: 'ok' };
    let pg = await open(A, '#admin/ai');
    await pg.locator('#aiList').waitFor();
    const tabs = await pg.locator('#adminTabs [role=tab]').allInnerTexts();
    check('AI providers is the sixth admin tab, right after Integrations', tabs.length === 6 && tabs[4] === 'Integrations' && tabs[5] === 'AI providers');
    check('#admin/ai deep link opens it', await pg.locator('#adminTab-ai').getAttribute('aria-selected') === 'true' && await pg.locator('#adminTitle').innerText() === 'AI providers.');
    const cards = await pg.locator('.ai-card').evaluateAll(n => n.map(c => ({ id: c.dataset.provider, status: c.dataset.status, text: c.innerText })));
    check('one card per provider the server listed, in order', cards.map(c => c.id).join() === 'openai,google');
    check('OpenAI card: key source and last4 with the set date', /Key set by an admin, ends \.\.\.7Q2f, 10 Dec/.test(cards[0].text) && /Usable/.test(cards[0].text));
    check('Google card: no key, no Remove', /No key set/.test(cards[1].text) && await pg.locator('.ai-card[data-provider=google] .ai-remove').count() === 0);
    check('no key material is ever rendered', !(await pg.locator('#admin').innerText()).includes('SYNTHETIC-NEVER') && !(await pg.content()).includes(SECRET) && !(await pg.locator('#admin').innerText()).includes('CIPHERTEXT'));
    check('sandbox line on each unapproved provider', await pg.locator('.ai-sandbox').allInnerTexts().then(t => t.length === 2 && t.every(x => x === 'Sandbox only: not approved for consultant interviews')));
    const input = pg.locator('#aiKey-openai');
    check('key input: password type, autocomplete off, no name, labelled', await input.getAttribute('type') === 'password' && await input.getAttribute('autocomplete') === 'off' && await input.getAttribute('name') === null && await pg.locator('label[for=aiKey-openai]').count() === 1);
    check('Google test is disabled without a key', await pg.locator('.ai-card[data-provider=google] .ai-test').isDisabled());
    await shot(pg, 'ai-desktop.png');

    // invalid key: no request, message does not echo the value
    await input.fill('pk-' + 'x'.repeat(30)); await pg.locator('.ai-card[data-provider=openai] button[type=submit]').click();
    const badMsg = await pg.locator('#aiKeyMsg-openai').innerText();
    check('a key that fails the local rule sends nothing and is not echoed', callsTo('/api/admin/ai/providers/openai/key', 'PUT').length === 0 && /sk-/.test(badMsg) && !badMsg.includes('xxxx'));
    // save: input emptied as the request starts, PUT once with CSRF, body holds the key, list re-read
    A.putMode = 'hold'; await input.fill(NEW_KEY);
    await input.press('Enter');
    await pg.waitForFunction(() => document.getElementById('aiKey-openai').value === '');
    await input.press('Enter'); await pg.locator('.ai-card[data-provider=openai] button[type=submit]').click({ force: true }).catch(() => {});
    const puts = callsTo('/api/admin/ai/providers/openai/key', 'PUT');
    check('save: input cleared at once, one PUT while it runs, with the CSRF token', puts.length === 1 && puts[0].csrf === 'tok' && JSON.parse(puts[0].body).key === NEW_KEY && puts[0].q === '');
    const getsBefore = callsTo('/api/admin/ai/providers', 'GET').length;
    st = { openai: 'admin', last4: 'WXYZ' }; A.putMode = 'ok'; await A.held.pop().fulfill({ json: { ok: true, last4: 'WXYZ' } });
    await pg.locator('#aiStatus', { hasText: 'OpenAI key saved (ends ...WXYZ).' }).waitFor();
    await pg.locator('.ai-card[data-provider=openai]', { hasText: 'ends ...WXYZ' }).waitFor();
    check('after save the list is read again from the server and the input stays empty', callsTo('/api/admin/ai/providers', 'GET').length === getsBefore + 1 && await pg.locator('#aiKey-openai').inputValue() === '');
    check('the key is never stored in the browser or put in the URL', await noStorage(pg) && !(await pg.locator('body').innerText()).includes('SYNTHETICabc'));
    A.putMode = 'bad'; await pg.locator('#aiKey-openai').fill(NEW_KEY); await pg.locator('#aiKey-openai').press('Enter');
    await pg.locator('#aiKeyMsg-openai', { hasText: 'bad_key' }).waitFor();
    check('a refused save shows the short code, not the key, and the input stays empty', !(await pg.locator('#aiKeyMsg-openai').innerText()).includes('SYNTHETIC') && await pg.locator('#aiKey-openai').inputValue() === '');
    // test connection
    A.testMode = 'hold'; const tbtn = pg.locator('.ai-card[data-provider=openai] .ai-test');
    await tbtn.click(); await pg.waitForFunction(() => document.querySelector('.ai-card[data-provider=openai] .ai-test').disabled);
    await tbtn.click({ force: true }).catch(() => {});
    check('test: disabled while running, one POST with CSRF', callsTo('/api/admin/ai/providers/openai/test').length === 1 && callsTo('/api/admin/ai/providers/openai/test')[0].csrf === 'tok');
    await A.held.pop().fulfill({ json: { ok: true, ms: 212 } });
    await pg.locator('.ai-card[data-provider=openai] .ai-result', { hasText: 'Connection ok · 212 ms' }).waitFor();
    check('test result text "Connection ok · 212 ms" in an aria-live region', await pg.locator('.ai-card[data-provider=openai] .ai-result').getAttribute('aria-live') === 'polite');
    A.testMode = 'err'; await tbtn.click(); await pg.locator('.ai-card[data-provider=openai] .ai-result', { hasText: '(auth)' }).waitFor();
    check('a failed test shows a sentence and the code', /refused the key \(auth\)/.test(await pg.locator('.ai-card[data-provider=openai] .ai-result').innerText()));
    // remove through the confirm dialog
    await pg.locator('.ai-card[data-provider=openai] .ai-remove').click();
    await pg.locator('#confirmDialog[open]').waitFor();
    check('remove asks first; nothing sent yet', callsTo('/api/admin/ai/providers/openai/key', 'DELETE').length === 0 && /Remove the OpenAI key\?/.test(await pg.locator('#confirmTitle').innerText()));
    st = { openai: 'env', last4: 'abcd' };
    await pg.locator('#confirmYes').click();
    await pg.locator('#aiStatus', { hasText: 'OpenAI key removed.' }).waitFor();
    await pg.locator('.ai-card[data-provider=openai]', { hasText: 'Key from the deployment settings' }).waitFor();
    check('remove: one DELETE with CSRF; the env key shows again without Remove', callsTo('/api/admin/ai/providers/openai/key', 'DELETE').length === 1 && callsTo('/api/admin/ai/providers/openai/key', 'DELETE')[0].csrf === 'tok' && await pg.locator('.ai-card[data-provider=openai] .ai-remove').count() === 0);
    // keyboard: arrows across tabs, Tab reaches the key input
    await pg.locator('#adminTab-integrations').focus(); await pg.keyboard.press('ArrowRight');
    check('keyboard: ArrowRight from Integrations selects AI providers', await pg.evaluate(() => document.activeElement.id) === 'adminTab-ai');
    let reached = false; for (let i = 0; i < 25 && !reached; i++) { await pg.keyboard.press('Tab'); reached = await pg.evaluate(() => document.activeElement && document.activeElement.id === 'aiKey-openai'); }
    check('keyboard: Tab reaches the key input', reached);
    await pg.context().close();

    // approved provider, vault blocked, 503
    pg = await open({ state: () => providers({ approved: ['openai'], vault: { status: 'BLOCKED_EXTERNAL', needs: ['AI_KEYS_SECRET'] }, openai: 'env', last4: 'abcd' }) }, '#admin/ai');
    await pg.locator('#aiList').waitFor();
    check('an approved provider has no sandbox line', await pg.locator('.ai-card[data-provider=openai] .ai-sandbox').count() === 0 && await pg.locator('.ai-card[data-provider=google] .ai-sandbox').count() === 1);
    check('vault blocked: setting name shown, Save disabled, env key still tests', /AI_KEYS_SECRET/.test(await pg.locator('.ai-vault').innerText()) && await pg.locator('.ai-card[data-provider=openai] button[type=submit]').isDisabled() && await pg.locator('.ai-card[data-provider=openai] .ai-test').isEnabled());
    await pg.context().close();
    pg = await open({ get503: true, state: () => providers() }, '#admin/ai');
    await pg.locator('#aiOut .pill.warn').waitFor();
    check('GET 503: an error line, no cards', /unavailable/.test(await pg.locator('#aiOut').innerText()) && await pg.locator('.ai-card').count() === 0);
    await pg.context().close();
    // mobile
    pg = await open({ state: () => providers() }, '#admin/ai', { w: 390, h: 900 }); await pg.locator('#aiList').waitFor();
    check('mobile: the AI tab fits without horizontal overflow', await pg.evaluate(() => document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth + 1));
    await shot(pg, 'ai-mobile.png'); await pg.context().close();

    // ---------- Studio -> Try live ----------
    const N = { state: () => providers({ openai: 'none', google: 'none' }) };
    pg = await open(N, '#admin/studio'); await pg.locator('#aiLive').waitFor(); await pg.locator('#studioBanner', { hasText: 'Active' }).waitFor();
    await pg.waitForTimeout(150);
    check('no usable provider: Try live stays disabled with the old text, the panel says why', await pg.locator('#studioTry').isDisabled() && /not available yet/.test(await pg.locator('#studioTry').textContent()) && await pg.locator('#aiLiveNone').evaluate(n => !n.hidden) && await pg.locator('#aiLiveStart').evaluate(b => b.disabled));
    await pg.context().close();

    const L = { state: () => providers() };
    // ATL-68 review: with the draft sandbox flag the Try live button belongs to the draft sandbox, so the provider panel has its own control.
    const S = { state: () => providers(), sandbox: true };
    pg = await open(S, '#admin/studio'); await pg.locator('#aiLive').waitFor(); await pg.locator('#studioTryProvider:not([disabled])').waitFor({ state: 'attached', timeout: 4000 }).catch(() => {});
    check('draft sandbox flag: the provider panel has its own button, Try live stays the draft sandbox', await pg.locator('#studioTryProvider').isVisible() && !(await pg.locator('#studioTryProvider').isDisabled()) && await pg.locator('#studioTry').textContent() === 'Try live ▶');
    await pg.locator('#studioTryProvider').evaluate(b => b.click());
    await pg.waitForFunction(() => document.activeElement && document.activeElement.id === 'aiLiveStart', null, { timeout: 2000 }).catch(() => {});
    check('the provider button opens the panel and focuses Start', await pg.locator('#aiLive').evaluate(d => d.open) && await pg.evaluate(() => document.activeElement.id) === 'aiLiveStart');
    await pg.context().close();
    check('no flag: the provider button is hidden (Try live opens the panel as before)', await (async () => { const q = await open(L, '#admin/studio'); await q.locator('#aiLive').waitFor(); const hidden = !(await q.locator('#studioTryProvider').isVisible()); await q.context().close(); return hidden; })());
    pg = await open(L, '#admin/studio'); await pg.locator('#studioTry:not([disabled])').waitFor({ state: 'attached' });
    check('usable provider: the Studio Try live button is enabled and opens the panel', await pg.locator('#studioTry').textContent() === 'Try live ▶');
    await pg.locator('#studioTry').evaluate(b => b.click());
    await pg.waitForFunction(() => document.activeElement && document.activeElement.id === 'aiLiveStart', null, { timeout: 2000 }).catch(() => {});
    check('Try live opens the panel and focuses Start', await pg.locator('#aiLive').evaluate(d => d.open) && await pg.evaluate(() => document.activeElement.id) === 'aiLiveStart');
    check('banner names the provider of the chosen engine', await pg.locator('#aiLiveBanner').innerText() === 'Sandbox: audio goes to OpenAI. Do not use real customer content.');
    const engines = await pg.locator('#aiLiveEngine option').allInnerTexts();
    check('engine picker lists only usable providers\' engines', engines.length === 2 && /GPT-Live 1.1/.test(engines[0]) && /Realtime 2.1/.test(engines[1]));
    await pg.locator('#aiLiveEngine').selectOption({ index: 1 });
    check('model and voice follow the engine', (await pg.locator('#aiLiveModel option').allInnerTexts()).join() === 'gpt-realtime-2.1,gpt-realtime-2.1-mini' && (await pg.locator('#aiLiveVoice option').allInnerTexts()).join() === 'marin,cedar');
    // custom model ID validation
    await pg.locator('#aiLiveCustom').fill('Bad Model'); await pg.locator('#aiLiveStart').click();
    check('a bad custom model ID is refused before any request', /custom model ID/.test(await pg.locator('#aiLiveError').innerText()) && callsTo('/api/admin/ai/live/ticket').length === 0);
    await pg.locator('#aiLiveCustom').fill('gpt-realtime-2.1-preview'); await pg.locator('#aiLiveVoice').selectOption('cedar');
    // Start: one ticket even when clicked twice
    L.ticketMode = 'hold';
    await pg.locator('#aiLiveStart').click(); await pg.locator('#aiLiveStart').click({ force: true }).catch(() => {});
    await pg.waitForFunction(() => document.getElementById('aiLive').dataset.state === 'ticketing');
    await pg.waitForTimeout(400);
    check('one Start in flight: one ticket POST', callsTo('/api/admin/ai/live/ticket').length === 1);
    const tk = callsTo('/api/admin/ai/live/ticket')[0];
    check('ticket body: engine, custom model, voice; CSRF', tk.csrf === 'tok' && tk.body === JSON.stringify({ engine: 'openai-realtime', model: 'gpt-realtime-2.1-preview', voice: 'cedar' }));
    await L.held.pop().fulfill({ json: { ticket: TICKET, expiresIn: 60 } });
    await pg.waitForFunction(() => window.__ws.all.length === 1);
    const ws = await lastWs(pg);
    check('socket: no query string; ticket only as a subprotocol beside atlas-live', ws.url === 'wss://atlas.test/api/admin/ai/live' && JSON.stringify(ws.protocols) === JSON.stringify(['atlas-live', 'ticket.' + TICKET]));
    check('connecting: no microphone audio is sent before ready', (await lastWs(pg)).sent.length === 0);
    await serverSays(pg, { type: 'ready' }); await pg.locator('#aiLive[data-state=live]').waitFor();
    check('live: Stop is focused, controls are locked', await pg.evaluate(() => document.activeElement.id) === 'aiLiveStop' && await pg.locator('#aiLiveEngine').isDisabled() && await pg.locator('#aiLiveStart').isDisabled());
    await pg.waitForFunction(() => window.__ws.all.at(-1).sent.some(x => typeof x === 'object'), null, { timeout: 5000 });
    const frames = (await lastWs(pg)).sent.filter(x => typeof x === 'object');
    check('microphone PCM16 frames go out as binary (480 samples = 960 bytes)', frames.length > 0 && frames.every(f => f.bytes === 960));
    check('the orb is still at silence while only the microphone is active', (await levelOf(pg)).orb === '0');
    // transcripts: deltas then a final, both sides; none of it moves the orb
    for (const f of [{ who: 'atlas', text: 'Tell me ', final: false }, { who: 'atlas', text: 'about a project.', final: false }, { who: 'you', text: 'We cut', final: false }, { who: 'atlas', text: 'Tell me about a project you led.', final: true }, { who: 'you', text: 'We cut claims time.', final: true }, { who: 'you', text: '<img src=x onerror=alert(1)>', final: true }])
      await serverSays(pg, { type: 'transcript', ...f });
    const log = await pg.locator('#aiLiveLog li').allInnerTexts();
    check('transcripts both sides: deltas merge, finals replace', log[0] === 'ATLAS Tell me about a project you led.' && log[1] === 'You We cut claims time.');
    check('transcript text is inert', await pg.locator('#aiLiveLog img').count() === 0 && log[2] === 'You <img src=x onerror=alert(1)>');
    check('transcripts and the timer never move the orb', (await levelOf(pg)).orb === '0' && (await levelOf(pg)).meter === 0);
    // played PCM moves the orb; it settles after playback
    await tone(pg, 0.3);
    await pg.waitForFunction(() => document.getElementById('aiLiveOrb').dataset.level === '1', null, { timeout: 3000 });
    check('played PCM moves the orb and the level meter', (await levelOf(pg)).meter > 0.05);
    await pg.waitForFunction(() => document.getElementById('aiLiveOrb').dataset.level === '0', null, { timeout: 3000 });
    check('the orb settles when playback ends', (await levelOf(pg)).meter < 0.1);
    // interrupt: keep the ring full, then interrupt; the orb settles faster than the queued audio could play
    const settleMs = await pg.evaluate(async () => {
      const ws = window.__ws.all.at(-1), orb = document.getElementById('aiLiveOrb');
      const chunk = () => { const n = 2400, x = new Int16Array(n); for (let i = 0; i < n; i++) x[i] = Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * 12000); ws.msg(x.buffer); };
      const feed = setInterval(chunk, 40); for (let i = 0; i < 8; i++) chunk();
      await new Promise(r => { const t = setInterval(() => { if (orb.dataset.level === '1') { clearInterval(t); r(); } }, 10); });
      await new Promise(r => setTimeout(r, 300));
      clearInterval(feed); const t0 = performance.now(); ws.msg(JSON.stringify({ type: 'interrupt' }));
      await new Promise(r => { const t = setInterval(() => { if (orb.dataset.level === '0') { clearInterval(t); r(); } }, 5); });
      return performance.now() - t0; });
    check('interrupt drops queued playback at once (settled in ' + Math.round(settleMs) + ' ms, under the 350 ms ring)', settleMs < 250);
    // H1: the player holds 0.35 s; a reply streamed faster than real time must still play whole
    const b2 = await burst(pg, 20);
    check('a 2 s burst plays for about 2 s (' + Math.round(b2.ms) + ' ms) and the worklet drops no sample (' + b2.dropped + ')', b2.ms > 1700 && b2.ms < 2700 && b2.dropped === 0);
    const bi = await burst(pg, 20, 500);
    check('interrupt during a 2 s burst settles at once (' + Math.round(bi.settle) + ' ms) and the queued rest never plays', bi.settle < 250 && !bi.resumed);
    await shot(pg, 'ai-live.png');
    // Stop: stop frame, server end, microphone released
    await pg.locator('#aiLiveStop').click();
    await pg.locator('#aiLive[data-state=ended]').waitFor();
    const after = await lastWs(pg);
    check('Stop sends {type:"stop"} once, the session ends and the socket closes', after.sent.filter(x => x === '{"type":"stop"}').length === 1 && after.closed && /Session ended\./.test(await pg.locator('#aiLiveState').innerText()));
    check('the microphone is released and Start has focus again', await pg.evaluate(() => window.__ws.tracks.every(t => t.readyState === 'ended')) && await pg.evaluate(() => document.activeElement.id) === 'aiLiveStart' && (await levelOf(pg)).orb === '0');
    check('one ticket per session; transcripts are not stored', callsTo('/api/admin/ai/live/ticket').length === 1 && await noStorage(pg) && await pg.evaluate(() => !JSON.stringify({ ...localStorage, ...sessionStorage }).includes('claims time')));
    // server error frame
    L.ticketMode = 'ok'; await goLive(pg);
    await serverSays(pg, { type: 'error', code: 'auth' });
    await pg.locator('#aiLive[data-state=error]').waitFor();
    check('a server error frame shows a sentence and the code, mic off', /refused the key \(auth\)/.test(await pg.locator('#aiLiveError').innerText()) && await pg.evaluate(() => window.__ws.tracks.every(t => t.readyState === 'ended')));
    // dropped socket
    await goLive(pg); await pg.evaluate(() => window.__ws.all.at(-1).drop());
    await pg.locator('#aiLive[data-state=error]').waitFor();
    check('a dropped socket is an error, never a silent end', /\(closed\)/.test(await pg.locator('#aiLiveError').innerText()));
    // server end by the idle cap
    await goLive(pg); await serverSays(pg, { type: 'end', reason: 'idle' });
    await pg.locator('#aiLive[data-state=ended]').waitFor();
    check('a server end shows its reason', /60 seconds of silence/.test(await pg.locator('#aiLiveState').innerText()));
    // wrong subprotocol
    await pg.evaluate(() => { window.__ws.echo = 'other'; });
    await pg.locator('#aiLiveStart').click(); await pg.locator('#aiLive[data-state=error]').waitFor();
    check('a socket without the atlas-live subprotocol fails with protocol', /\(protocol\)/.test(await pg.locator('#aiLiveError').innerText()));
    await pg.evaluate(() => { window.__ws.echo = 'atlas-live'; });
    // ticket refused
    L.ticketMode = '429'; const nWs = await pg.evaluate(() => window.__ws.all.length);
    await pg.locator('#aiLiveStart').click(); await pg.locator('#aiLive[data-state=error]').waitFor();
    check('a refused ticket shows rate_limited and opens no socket', /\(rate_limited\)/.test(await pg.locator('#aiLiveError').innerText()) && await pg.evaluate(() => window.__ws.all.length) === nWs);
    // microphone refused: no ticket spent
    L.ticketMode = 'ok'; const nT = callsTo('/api/admin/ai/live/ticket').length;
    await pg.evaluate(() => { window.__ws.denyMic = true; });
    await pg.locator('#aiLiveStart').click(); await pg.locator('#aiLive[data-state=error]').waitFor();
    check('a refused microphone spends no ticket', /microphone was not allowed/.test(await pg.locator('#aiLiveError').innerText()) && callsTo('/api/admin/ai/live/ticket').length === nT);
    await pg.evaluate(() => { window.__ws.denyMic = false; });
    // M1: a failure after the microphone opened (the worklet module) releases the tracks and closes the audio context
    const nT2 = callsTo('/api/admin/ai/live/ticket').length, nTracks = await pg.evaluate(() => window.__ws.tracks.length);
    await pg.evaluate(() => { window.__ws.failAddModule = true; });
    await pg.locator('#aiLiveStart').click(); await pg.locator('#aiLive[data-state=error]').waitFor();
    check('a worklet that fails to load stops every microphone track, closes the audio context and spends no ticket',
      await pg.evaluate(n => { const t = window.__ws.tracks.slice(n); return t.length > 0 && t.every(x => x.readyState === 'ended') && window.__ws.ctxs.at(-1).state === 'closed'; }, nTracks)
      && callsTo('/api/admin/ai/live/ticket').length === nT2 && /\(audio_unavailable\)/.test(await pg.locator('#aiLiveError').innerText()));
    await pg.evaluate(() => { window.__ws.failAddModule = false; });
    // keyboard: Enter on Start begins a session
    await pg.locator('#aiLiveStart').focus(); await pg.keyboard.press('Enter');
    await pg.waitForFunction(() => window.__ws.all.at(-1).readyState === 1 && document.getElementById('aiLive').dataset.state === 'connecting');
    await serverSays(pg, { type: 'ready' }); await pg.locator('#aiLive[data-state=live]').waitFor();
    await pg.keyboard.press('Enter'); // Stop has focus
    await pg.locator('#aiLive[data-state=ended]').waitFor();
    check('keyboard: Enter starts, and Enter on the focused Stop ends', true);
    // leaving the Studio tab stops a live session
    await goLive(pg); await pg.locator('#adminTab-ai').click();
    await pg.waitForFunction(() => document.getElementById('aiLive').dataset.state === 'ended');
    check('leaving the Studio tab stops the session and the microphone', await pg.evaluate(() => window.__ws.tracks.every(t => t.readyState === 'ended')));
    await pg.context().close();

    // timer cap with a fake clock
    const T = { state: () => providers(), ticketMode: 'ok' };
    pg = await open(T, '#admin/studio'); await pg.clock.install();
    await pg.locator('#studioTry:not([disabled])').waitFor({ state: 'attached' }); await openLive(pg);
    await goLive(pg);
    await pg.clock.fastForward('04:59'); await pg.waitForTimeout(100);
    check('timer counts toward the cap', /^04:5\d \/ 05:00$/.test(await pg.locator('#aiLiveTimer').innerText()) && await pg.locator('#aiLive').getAttribute('data-state') === 'live');
    await pg.clock.fastForward('00:02'); await pg.clock.runFor(100);
    await pg.locator('#aiLive[data-state=ended]').waitFor();
    check('at 05:00 the page sends stop and ends at the cap', (await lastWs(pg)).sent.includes('{"type":"stop"}') && /5 minute cap/.test(await pg.locator('#aiLiveState').innerText()) && await pg.locator('#aiLiveTimer').innerText() === '05:00 / 05:00');
    await pg.context().close();

    // reduced motion and mobile
    pg = await open({ state: () => providers(), ticketMode: 'ok' }, '#admin/studio', { w: 390, h: 900, reduced: true });
    await pg.locator('#studioTry:not([disabled])').waitFor({ state: 'attached' }); await openLive(pg); await goLive(pg);
    await tone(pg, 0.3); await pg.waitForFunction(() => document.getElementById('aiLiveOrb').dataset.level === '1', null, { timeout: 3000 });
    check('reduced motion: the orb does not scale, the meter still shows played audio', await pg.locator('#aiLiveOrb').evaluate(o => getComputedStyle(o).transform) === 'none' && (await levelOf(pg)).meter > 0.05);
    check('mobile: the live panel fits without horizontal overflow and controls stack', await pg.evaluate(() => document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth + 1) && await pg.locator('.ai-live-controls').evaluate(c => getComputedStyle(c).gridTemplateColumns.split(' ').length === 1));
    await shot(pg, 'ai-live-mobile.png');
    await pg.locator('#aiLiveStop').click(); await pg.locator('#aiLive[data-state=ended]').waitFor(); await pg.context().close();

    // ScriptProcessor fallback
    pg = await open({ state: () => providers(), ticketMode: 'ok' }, '#admin/studio', { worklet: false });
    await pg.locator('#studioTry:not([disabled])').waitFor({ state: 'attached' }); await openLive(pg); await goLive(pg);
    await pg.waitForFunction(() => window.__ws.all.at(-1).sent.some(x => typeof x === 'object'), null, { timeout: 5000 });
    const fb = (await lastWs(pg)).sent.filter(x => typeof x === 'object');
    check('fallback: no AudioWorklet, microphone still goes out as PCM16 at 24 kHz', await pg.evaluate(() => typeof AudioWorkletNode === 'undefined') && fb.length > 0 && fb.every(f => f.bytes > 0 && f.bytes % 2 === 0));
    check('fallback: silent orb before playback', (await levelOf(pg)).orb === '0');
    await tone(pg, 0.4); await pg.waitForFunction(() => document.getElementById('aiLiveOrb').dataset.level === '1', null, { timeout: 3000 });
    check('fallback: played PCM moves the orb', (await levelOf(pg)).meter > 0.05);
    const fb3 = await burst(pg, 30);
    check('fallback: a 3 s burst plays for about 3 s (' + Math.round(fb3.ms) + ' ms), past the old 2 s cap', fb3.ms > 2700 && fb3.ms < 3800);
    await pg.locator('#aiLiveStop').click(); await pg.locator('#aiLive[data-state=ended]').waitFor(); await pg.context().close();

    check('no page errors', ERR.length === 0 || (console.log(ERR), false));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
  finally { await br.close(); console.log(pass + ' checks passed'); }
})();
