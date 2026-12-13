// Orb stress bench in headless Chromium: the REAL built page and the REAL page orb (window.AtlasOrbUI.renderer), driven through the
// same played-PCM path production uses (AtlasOrbUI.state('live') + AtlasOrbUI.levels(mic, speaker, bands)). requestAnimationFrame is
// replaced by a manual pump that advances 8.333 ms per tick (a 120 Hz display), so every tick runs the real loop(); the loop's own
// 60 fps cap means every other tick draws. For each drawn frame we time step + draw (JS) and, separately, step + draw + a forced
// raster flush (getImageData of 1 px), so Canvas rasterization cost is included rather than hidden behind the deferred display list.
//   NODE_PATH=/path/to/node_modules CHROMIUM_PATH=... node tests/swarm-perf-orb_browser.js [--frames 600] [--profile] [--json out.json]
// Scenarios push everything the UI allows at once: 2000 particles (the desktop count), full played-PCM level with all bands at 1,
// an explicit pulse every frame (electrons), a click flinch every 30 frames (spark flurry), a live hover cursor and a drag.
// Synthetic, local, no network. Reports measured numbers only.
const fs = require('fs'), path = require('path');
let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { console.error('SKIP: playwright-core not found (set NODE_PATH)'); process.exit(2); } }
const arg = (k, d) => { const i = process.argv.indexOf(k); return i < 0 ? d : (process.argv[i + 1] ?? true); };
const FRAMES = Number(arg('--frames', 600)), PROFILE = process.argv.includes('--profile'), OUT = arg('--json', '');
const H = fs.readFileSync(process.env.HTML_PATH || path.join(__dirname, '..', 'ATLAS_Voice_Studio.html'), 'utf8');

const PUMP = `(()=>{let q=[],id=0;window.__raf={now:performance.now()};
 window.requestAnimationFrame=cb=>{q.push([++id,cb]);return id;};window.cancelAnimationFrame=x=>{q=q.filter(e=>e[0]!==x);};
 window.__tick=()=>{window.__raf.now+=1000/120;const run=q;q=[];for(const [,cb] of run)cb(window.__raf.now);};})();`;

const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const r2 = v => Math.round(v * 100) / 100;

async function scenario(browser, name, opts) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(PUMP);
  await page.route('**/*', r => new URL(r.request().url()).origin === 'https://atlas.test' && new URL(r.request().url()).pathname === '/' ? r.fulfill({ body: H, contentType: 'text/html' }) : r.abort());
  await page.goto('https://atlas.test/', { waitUntil: 'load' });
  for (let i = 0; i < 4; i++) await page.evaluate('__tick()');
  const res = await page.evaluate(async ({ FRAMES, opts }) => {
    const ui = window.AtlasOrbUI, orb = ui.renderer, cv = document.getElementById('orbCanvas'), ctx = cv.getContext('2d');
    const r = cv.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const ev = (type, x, y) => cv.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, bubbles: true, pointerId: 1, button: 0, isPrimary: true }));
    if (opts.live) ui.state('live');
    const js = [], full = [];
    let drawn = 0, ticks = 0;
    const before = () => orb.inspect().frames;
    while (drawn < FRAMES + 60) {
      ticks++;
      if (opts.live) { const s = opts.speak ? 1 : 0; ui.levels(opts.mic ? 1 : 0, s, opts.speak ? { low: 1, mid: 1, high: 1 } : null); }
      if (opts.pulse) orb.pulse();
      if (opts.hover) ev('pointermove', cx + Math.sin(ticks * .05) * r.width * .2, cy + Math.cos(ticks * .07) * r.height * .2);
      if (opts.poke && ticks % 60 === 0) { ev('pointerdown', cx + 10, cy - 5); ev('pointerup', cx + 10, cy - 5); }
      if (opts.drag && ticks % 240 === 0) { ev('pointerdown', cx, cy); for (let k = 1; k < 8; k++) ev('pointermove', cx + k * 12, cy + k * 4); ev('pointerup', cx + 96, cy + 32); }
      const f0 = before(), t0 = performance.now();
      __tick();
      const t1 = performance.now();
      if (before() === f0) continue;
      ctx.getImageData(0, 0, 1, 1);
      const t2 = performance.now();
      drawn++;
      if (drawn > 60) { js.push(t1 - t0); full.push(t2 - t0); }
    }
    const i = orb.inspect();
    return { js, full, state: i.state, count: i.count, connections: i.connections, electrons: i.touch.electrons, quality: i.quality, canvas: [cv.width, cv.height], dpr: i.dpr };
  }, { FRAMES, opts });
  let profile = null;
  if (PROFILE) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 100 }); await cdp.send('Profiler.start');
    await page.evaluate(({ opts }) => { const ui = window.AtlasOrbUI, orb = ui.renderer, cv = document.getElementById('orbCanvas'), c = cv.getContext('2d');
      for (let t = 0; t < 600; t++) { if (opts.live) ui.levels(opts.mic ? 1 : 0, opts.speak ? 1 : 0, opts.speak ? { low: 1, mid: 1, high: 1 } : null); if (opts.pulse) orb.pulse(); __tick(); c.getImageData(0, 0, 1, 1); } }, { opts });
    const { profile: p } = await cdp.send('Profiler.stop');
    const self = new Map(), dt = new Map();
    p.samples.forEach((id, k) => dt.set(id, (dt.get(id) || 0) + (p.timeDeltas[k] || 0)));
    for (const n of p.nodes) { const f = n.callFrame, key = `${f.functionName || '(anon)'}:${f.lineNumber + 1}:${f.columnNumber + 1}`; self.set(key, (self.get(key) || 0) + (dt.get(n.id) || 0)); }
    const total = [...self.values()].reduce((a, b) => a + b, 0);
    profile = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k} ${r2(v / total * 100)}%`);
  }
  await ctx.close();
  const sum = a => ({ p50: r2(pct(a, 50)), p95: r2(pct(a, 95)), p99: r2(pct(a, 99)), max: r2(Math.max(...a)), over8_33: a.filter(x => x > 1000 / 120).length });
  return { name, frames: res.js.length, js: sum(res.js), withRaster: sum(res.full), state: res.state, count: res.count, connections: res.connections, electrons: res.electrons, quality: res.quality, canvas: res.canvas, dpr: res.dpr, errors, profile };
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const out = [];
  try {
    for (const [name, opts] of [
      ['idle', {}],
      ['listening-mic-max', { live: true, mic: true }],
      ['speaking-max', { live: true, speak: true }],
      ['all-effects-max', { live: true, speak: true, pulse: true, hover: true, poke: true, drag: true }],
    ]) { const r = await scenario(browser, name, opts); out.push(r); console.log(JSON.stringify(r)); }
  } finally { await browser.close(); }
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  if (out.some(r => r.errors.length)) process.exitCode = 1;
})();
