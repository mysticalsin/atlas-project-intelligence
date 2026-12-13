// Pixel identity of the orb draw() optimisation, in headless Chromium: the reference renderer (main 5974738, via `git show`, or
// REF_PATH) and the working-tree src/orb-renderer.js each draw the same deterministic scene on their own 515 px canvas at dpr 2, with
// rAF pumped at exactly 60 Hz (both versions then draw on every tick, so the motion state is identical), and every 10th frame the full
// RGBA buffers are compared byte for byte. Scenes cover idle, listening (mic), speaking at full played level with every band, and all
// touch effects at once (hover, click flinch, drag, pulse electrons) in both palettes.
//   NODE_PATH=/path/to/node_modules CHROMIUM_PATH=... node tests/swarm-perf-orb-identity_browser.js
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { console.error('SKIP: playwright-core not found (set NODE_PATH)'); process.exit(2); } }
const ROOT = path.join(__dirname, '..');
const REF = process.env.REF_PATH ? fs.readFileSync(process.env.REF_PATH, 'utf8') : execFileSync('git', ['show', '5974738:src/orb-renderer.js'], { cwd: ROOT, encoding: 'utf8' });
const CUR = fs.readFileSync(path.join(ROOT, 'src', 'orb-renderer.js'), 'utf8');
const PUMP = `(()=>{let q=[],id=0,now=1000;window.requestAnimationFrame=cb=>{q.push([++id,cb]);return id;};window.cancelAnimationFrame=x=>{q=q.filter(e=>e[0]!==x);};
 window.__tick=()=>{now+=1000/60;const run=q;q=[];for(const [,cb] of run)cb(now);};})();`;
// Both renderers live in one page (REF loads first and is kept as window.RefOrb), each on its own canvas, both driven by the same pump.
const html = () => `<!doctype html><body style="margin:0">${['a', 'b'].map(id => `<div class=orb-screen style="width:515px;height:515px"><canvas id=${id} style="width:515px;height:515px;display:block"></canvas></div>`).join('')}`
  + `<script>${REF}</script><script>window.RefOrb=window.AtlasOrb;</script><script>${CUR}</script>`;

async function compare(browser, scene) {
  const ctx = await browser.newContext({ viewport: { width: 800, height: 1100 }, deviceScaleFactor: 2 }), page = await ctx.newPage(), errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(PUMP);
  await page.route('**/*', r => r.fulfill({ contentType: 'text/html', body: html() }));
  await page.goto('https://orb.test/');
  const res = await page.evaluate(scene => {
    if (window.RefOrb === window.AtlasOrb) throw Error('both scripts are the same module');
    const pair = [['a', window.RefOrb], ['b', window.AtlasOrb]].map(([id, M]) => { const cv = document.getElementById(id); return { cv, c: cv.getContext('2d'), orb: M.create(cv, {}) }; });
    const ev = (cv, type, x, y) => { const r = cv.getBoundingClientRect(); cv.dispatchEvent(new PointerEvent(type, { clientX: r.left + x, clientY: r.top + y, bubbles: true, pointerId: 1, button: 0, isPrimary: true })); };
    let diffPx = 0, maxDiff = 0, compared = 0;
    for (const { orb } of pair) { if (scene.palette) orb.setPalette(scene.palette); orb.setState(scene.state); }
    for (let t = 1; t <= 240; t++) {
      for (const { cv, orb } of pair) {
        orb.setLevels(scene.mic || 0, scene.speak || 0, scene.speak ? { low: 1, mid: 1, high: 1 } : null);
        if (scene.fx) { orb.pulse(); ev(cv, 'pointermove', 257 + Math.sin(t * .05) * 90, 257 + Math.cos(t * .07) * 90);
          if (t % 45 === 0) { ev(cv, 'pointerdown', 270, 250); ev(cv, 'pointerup', 270, 250); }
          if (t % 100 === 0) { ev(cv, 'pointerdown', 257, 257); for (let k = 1; k < 8; k++) ev(cv, 'pointermove', 257 + k * 12, 257 + k * 4); ev(cv, 'pointerup', 353, 289); } }
      }
      __tick();
      if (t % 10) continue;
      const [A, B] = pair.map(p => p.c.getImageData(0, 0, p.cv.width, p.cv.height).data); compared++;
      for (let i = 0; i < A.length; i += 4) { let d = 0; for (let j = 0; j < 4; j++) d = Math.max(d, Math.abs(A[i + j] - B[i + j])); if (d) { diffPx++; if (d > maxDiff) maxDiff = d; } }
    }
    const [ia, ib] = pair.map(p => p.orb.inspect());
    return { diffPx, maxDiff, compared, frames: [ia.frames, ib.frames], quality: [ia.quality, ib.quality], electrons: ib.touch.electrons, connections: ib.connections, size: [pair[1].cv.width, pair[1].cv.height] };
  }, scene);
  await ctx.close();
  return { ...res, errors };
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  let bad = 0, compared = 0;
  try {
    for (const scene of [{ state: 'idle' }, { state: 'listening', mic: 1 }, { state: 'speaking', speak: 1 }, { state: 'speaking', speak: 1, fx: true },
      { state: 'connecting', fx: true, palette: 'blue' }, { state: 'listening', mic: .6, fx: true }]) {
      const r = await compare(browser, scene); compared += r.compared;
      const same = !r.errors.length && r.diffPx === 0 && r.frames[0] === r.frames[1] && r.quality[0] === r.quality[1];
      console.log(`${same ? 'PASS' : 'FAIL'} ${JSON.stringify(scene)} canvas=${r.size} frames=${r.frames} connections=${r.connections} electrons=${r.electrons} differing_pixels=${r.diffPx} max_channel_diff=${r.maxDiff}${r.errors.length ? ' errors=' + r.errors : ''}`);
      if (!same) bad++;
    }
  } finally { await browser.close(); }
  console.log(`${compared} full-canvas frames compared, ${bad} scene(s) differ`);
  process.exitCode = bad ? 1 : 0;
})();
