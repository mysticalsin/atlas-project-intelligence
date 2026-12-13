// Real journeys in headless Chromium against the local edge (dev/local-edge.mjs: real handle(), real Library on node:sqlite, stand-in
// model, loopback only, no provider reachable). Signs in as a consultant, an admin (ATLAS.Admin) and a reviewer (ATLAS.Reviewer), opens
// every header view each one can see, every admin tab (Operations, Interaction Studio, Voice health, Scale, Integrations, AI providers),
// runs a consultant interview start to end in text mode (project form, six answers) and the silent orb previews, and fails on any page
// error, console error or warning, failed request or HTTP status of 400 or more. Voice itself is not driven here: local-edge has no
// voice socket (see tests/ai_browser.js for the stubbed live path).
//   python3 build.py && cp ATLAS_Voice.html deploy/cloudflare-edge/src/atlas.html
//   NODE_PATH=/path/to/node_modules CHROMIUM_PATH=... node tests/swarm-perf-journeys_browser.js
let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { console.error('SKIP: playwright-core not found (set NODE_PATH)'); process.exit(2); } }
 const { spawn } = require('child_process'); const net = require('net');
const path = require('path'), EDGE = process.argv[2] || path.join(__dirname, '..', 'deploy', 'cloudflare-edge');
const port = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
(async () => {
  const P = await port(), BASE = `http://127.0.0.1:${P}`;
  const srv = spawn('node', ['--no-warnings', 'dev/local-edge.mjs', String(P)], { cwd: EDGE, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/__settle'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const issues = [];
  async function open(who, roles) {
    const c = await b.newContext({ viewport: { width: 1440, height: 950 } }), p = await c.newPage();
    p.on('pageerror', e => issues.push([who, 'pageerror', String(e).slice(0, 300)]));
    p.on('console', m => { if (['error', 'warning'].includes(m.type())) issues.push([who, 'console.' + m.type(), m.text().slice(0, 300)]); });
    p.on('requestfailed', r => issues.push([who, 'requestfailed', r.url().replace(BASE, ''), r.failure()?.errorText]));
    p.on('response', r => { if (r.status() >= 400) issues.push([who, 'http ' + r.status(), r.request().method() + ' ' + r.url().replace(BASE, '')]); });
    const q = '/?as=' + encodeURIComponent(who) + (roles ? '&idp=' + encodeURIComponent(JSON.stringify({ roles })) : '');
    await p.goto(BASE + q, { waitUntil: 'load' }); await p.waitForTimeout(800);
    return p;
  }
  async function views(p, who) {
    for (const v of ['interview', 'projects', 'library', 'stories', 'journey', 'bids', 'admin']) {
      const btn = p.locator(`header [data-view=${v}]`);
      if (!(await btn.count()) || !(await btn.first().isVisible())) { console.log(who, 'view hidden:', v); continue; }
      await btn.first().click(); await p.waitForTimeout(900);
      const alerts = await p.evaluate(() => [...document.querySelectorAll('[role=alert],.error,.banner,.notice-error,[data-state=error]')].filter(e => e.offsetParent && e.textContent.trim()).map(e => e.textContent.trim().slice(0, 160)));
      console.log(who, 'view', v, 'alerts:', JSON.stringify(alerts));
      if (v === 'admin') { const tabs = p.locator('#adminTabs [role=tab]'); const n = await tabs.count(); const names = [];
        for (let i = 0; i < n; i++) { const t = tabs.nth(i); names.push(await t.innerText()); await t.click(); await p.waitForTimeout(900);
          const panel = await p.evaluate(i => { const el = document.querySelectorAll('#adminTabs [role=tab]')[i]; const pn = document.getElementById(el.getAttribute('aria-controls')); return pn ? pn.innerText.replace(/\s+/g, ' ').slice(0, 220) : 'NO PANEL'; }, i);
          console.log(who, '  tab', names[i], '=>', panel); }
        console.log(who, 'admin tabs:', names.join(' | ')); }
    }
  }
  try {
    const c = await open('consultant@example.test');
    await views(c, 'consultant');
    await c.locator('header [data-view=interview]').click();
    await c.locator('.studio-left [data-action=new-project]').click();
    for (const [k, v] of Object.entries({ projectTitle: 'Pilot knowledge capture', consultantName: 'Alex Example', consultantRole: 'Delivery engineer', sectorInput: 'Manufacturing' })) await c.locator('#' + k).fill(v);
    await c.locator('#projectForm button[type=submit]').click();
    await c.locator('#voiceTextToggle').click();
    const answers = ['Claims bounced between three teams; payouts were slow.', 'I designed the routing model and ran the pilot.', 'We compared rules vs a model and kept a manual fallback.', 'Triage fell from 40 to 12 minutes per claim per the ops dashboard.', 'Ops dashboard export v3.', 'Any insurer with manual routing.'];
    for (const a of answers) { await c.locator('#answerInput').fill(a); await c.locator('#nextButton').click(); await c.waitForTimeout(250); }
    console.log('consultant capture count:', (await c.locator('#captureCount').innerText()).replace(/\s/g, ''));
    // orb preview + studio tabs
    for (const k of ['listening', 'speaking', 'sequence']) { const pb = c.locator(`[data-orb-preview=${k}]`); if (await pb.count()) { await pb.first().click(); await c.waitForTimeout(500); } }
    await c.locator('#studioPreview').click().catch(() => {});
    const a = await open('admin@example.test', ['ATLAS.Admin']);
    await views(a, 'admin');
    const r = await open('reviewer@example.test', ['ATLAS.Reviewer']);
    await views(r, 'reviewer');
  } catch (e) { issues.push(['driver', 'error', e.message.slice(0, 500)]); }
  finally { await b.close(); srv.kill(); }
  console.log('ISSUES', issues.length); for (const i of issues) console.log(JSON.stringify(i));
  if (/Error/.test(log)) { console.log('SERVER LOG:', log.slice(-3000)); issues.push(['server', 'log', 'error in server log']); }
  console.log(issues.length ? 'FAIL' : 'PASS', 'journeys:', issues.length, 'issue(s)'); process.exitCode = issues.length ? 1 : 0;
})();
