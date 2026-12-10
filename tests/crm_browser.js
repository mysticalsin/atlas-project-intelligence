// ATL-120/122/123 in a real browser, fetch stubbed (also the CRM outcome chip and the approved CRM note): the admin Integrations tab (rows, deep link, lazy load, test button) and the
// bid "Start from a CRM opportunity" panel (search, select, banner, keyboard, no-CRM fallback). Synthetic data only; no network.
//   node tests/crm_browser.js            (needs playwright-core: NODE_PATH=/path/to/node_modules, CHROMIUM_PATH optional)
//   SHOTS=/dir node tests/crm_browser.js writes screenshots
// This repo's other browser tests are Python; Python Playwright was not installable where this was written, so this one is Node.
const fs = require('fs'), path = require('path');
let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { console.error('SKIP: playwright-core not found (set NODE_PATH)'); process.exit(2); } }
const H = fs.readFileSync(process.env.HTML_PATH || path.join(__dirname, '..', 'ATLAS_Project_Intelligence.html'), 'utf8');
const ERR = [], CALLS = [];
let pass = 0;
const check = (n, v) => { console.log((v ? 'PASS ' : 'FAIL ') + n); if (!v) { process.exitCode = 1; throw new Error('FAILED: ' + n); } pass++; };

const REPORT = {
  crm: { provider: 'dynamics', status: 'on', reason: '', needs: [], capabilities: ['accounts.read', 'opportunities.read'] },
  teams: { status: 'BLOCKED_EXTERNAL', needs: ['TEAMS_APP_ID', 'TEAMS_TENANT_ID', 'TEAMS_BOT_SECRET'] },
  directory: { push: { status: 'BLOCKED_EXTERNAL', reason: 'Test mode.', needs: ['DIRECTORY_PUSH_SECRET'] }, pull: { status: 'BLOCKED_EXTERNAL', reason: 'x', needs: ['from Mantu IT: DNA_PROFILE_URL, DNA_FIELD_MAP, the secret DNA_API_KEY'] } },
};
const opp = (i, extra = {}) => ({ ref: { provider: 'dynamics', id: 'id-' + i }, accountRef: { provider: 'dynamics', id: 'acc-' + i }, name: 'Claims modernisation ' + i, stage: 'Proposal', status: 'open', closeDate: '2027-03-31', amount: 1200000, currency: 'EUR', description: 'Insurer needs faster claims handling. <b>not bold</b>', url: 'https://crm.example/secret-path', ...extra });
const acct = (i, extra = {}) => ({ ref: { provider: 'dynamics', id: '00000000-0000-4000-8000-00000000000' + i }, name: 'Zebracorp ' + i, domain: 'zebra.example', industry: 'Insurance', country: 'France', url: 'https://crm.example/a' + i, ...extra });
const DIGEST = 'a'.repeat(64), NOTE_TEXT = 'ATLAS shortlist for this opportunity (published stories, client names masked):\n\n1. Claims triage rollout\n   https://atlas.test/#library/' + 's'.repeat(32) + '\n   Why it matches: Same claims routing problem.\n\nRelevance and reasons are interpretation.';
const SENT_AT = new Date(2026, 11, 10, 14, 5, 9).toISOString();
const bidFixture = (extra = {}) => ({ id: 'c'.repeat(32), view: 'author', title: 'Internal', alias: 'Falcon', status: 'open', outcome: 'pending', prospectNames: [], briefChars: 50, maskedPreview: 'x', requirements: [{ id: 'R1', text: 'Claims routing', kind: 'capability', must: true }],
  reqMethod: 'model', customer: { problem: '', buyer: '', constraints: '', desired_outcome: '' }, match: { runAt: 'x', verdict: 'strong', method: 'm', results: [], coverage: [], note: '', label: 'l' }, used: [], gaps: [], purged: false,
  createdAt: 'x', updatedAt: 'x', permissions: { edit: true, decide: true, delete: true }, opportunityRef: { provider: 'dynamics', id: 'id-1' }, ...extra });
const FEATURES = { bids: true, ask: false, spokenAsk: false, wins: true };
const boot = role => ({ protocol: 'atlas-personaplex-pcm-v1', provider: 'workers', providerLabel: 'ATLAS voice', csrf: 'tok', identity: { name: role + '@example.com', mode: 'access', subjectKey: role }, email: role + '@example.com',
  library: true, libraryRole: role, voices: ['atlas'], defaultVoice: 'atlas', captureRequired: true, codecAvailable: true, busy: false, capacity: 1, maxSeconds: 900, speakingSeconds: 600, memory: false, transcription: true, playbackAck: true, jevClassify: false, features: FEATURES });

// cfg: { role, report, testMode: 'ok'|'err'|'hold', crm: 'on'|'off'|'rate_limited', opps: fn(q) -> items }
function router(cfg) {
  cfg.held = [];
  return async route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    if (u.origin !== 'https://atlas.test') return route.abort();
    if (p === '/') return route.fulfill({ body: H, contentType: 'text/html' });
    if (p === '/api/bootstrap') return route.fulfill({ json: boot(cfg.role) });
    if (!p.startsWith('/api/')) return route.fulfill({ status: 404, body: '' });
    CALLS.push({ who: cfg.role, m, p, q: u.search, csrf: req.headers()['x-atlas-csrf'], body: req.postData() });
    if (p === '/api/admin/integrations') return route.fulfill({ json: cfg.report || REPORT });
    if (p === '/api/admin/integrations/crm/test') {
      if (cfg.testMode === 'hold') { cfg.held.push(route); return; }
      return route.fulfill({ json: cfg.testMode === 'err' ? { ok: false, code: 'rate_limited' } : { ok: true, ms: 212 } });
    }
    if (p === '/api/crm/opportunities') {
      if (cfg.crm === 'off') return route.fulfill({ status: 503, json: { error: 'The CRM is not connected.', status: 'BLOCKED_EXTERNAL', provider: '', needs: ['CRM_PROVIDER'] } });
      if (cfg.crm === 'rate_limited' && u.searchParams.get('q')) return route.fulfill({ status: 429, json: { error: 'slow', code: 'rate_limited' } });
      if (cfg.crm === 'hold' && u.searchParams.get('q')) { cfg.held.push(route); return; }
      const q = u.searchParams.get('q') || '';
      return route.fulfill({ json: { items: cfg.opps ? cfg.opps(q) : Array.from({ length: 12 }, (_, i) => opp(i)) } });
    }
    if (p === '/api/crm/accounts') {
      if (cfg.crm === 'off') return route.fulfill({ status: 503, json: { error: 'The CRM is not connected.', status: 'BLOCKED_EXTERNAL', provider: '', needs: ['CRM_PROVIDER'] } });
      if (cfg.crm === 'rate_limited' && u.searchParams.get('q')) return route.fulfill({ status: 429, json: { error: 'slow', code: 'rate_limited' } });
      const q = u.searchParams.get('q') || '';
      return route.fulfill({ json: { items: cfg.accts ? cfg.accts(q) : Array.from({ length: 12 }, (_, i) => acct(i)) } });
    }
    if (p === '/api/crm/status') return route.fulfill(cfg.crm === 'off' ? { json: { status: 'off', provider: '', write: 'off' } } : { json: { status: 'on', provider: 'dynamics', write: cfg.write || 'off' } });
    if (cfg.bid && m === 'GET' && p === '/api/library/bids/' + cfg.bid.id) return route.fulfill({ json: cfg.bid });
    if (cfg.bid && m === 'GET' && p === `/api/library/bids/${cfg.bid.id}/crm`) {
      if (cfg.outcome === 'error') return route.fulfill({ status: 502, json: { error: 'The CRM could not be read.', code: 'auth' } });
      return route.fulfill({ json: { provider: 'dynamics', id: 'id-1', name: 'Claims modernisation 1', stage: cfg.stage || '3-Propose', status: cfg.outcome || 'open', closeDate: '', url: '' } });
    }
    if (cfg.bid && m === 'POST' && p === `/api/library/bids/${cfg.bid.id}/crm-note/preview`) {
      if (cfg.previewMode === 'err') return route.fulfill({ status: 409, json: { error: 'No published story on the shortlist can be written to the CRM. Run the match first.' } });
      return route.fulfill({ json: { text: NOTE_TEXT, storyIds: ['s'.repeat(32)], opportunity: { provider: 'dynamics', id: 'id-1', name: '' }, digest: DIGEST } });
    }
    if (cfg.bid && m === 'POST' && p === `/api/library/bids/${cfg.bid.id}/crm-note`) {
      if (cfg.sendMode === 'hold') { cfg.held.push(route); return; }
      if (cfg.sendMode === 'stale') return route.fulfill({ status: 409, json: { error: 'The shortlist changed after you prepared the note. Prepare it again and check it.', code: 'stale' } });
      if (cfg.sendMode === 'err') return route.fulfill({ status: 502, json: { ok: false, error: 'The CRM could not be read.', code: 'auth' } });
      return route.fulfill({ json: { ok: true, at: SENT_AT } });
    }
    if (p === '/api/library/bids' && m === 'GET') return route.fulfill({ json: { items: [] } });
    if (p === '/api/library/bids' && m === 'POST') return route.fulfill({ status: 201, json: { id: 'a'.repeat(32), alias: 'x', title: 'x', prospects: [], requirements: [], reqMethod: 'model', customer: {}, match: null, used: [], gaps: [], status: 'open', outcome: 'pending' } });
    if (p === '/api/library/invitations') return route.fulfill({ json: { items: [] } });
    if (p === '/api/library/wins') return route.fulfill({ json: { minN: 5, proofTypes: [], stories: [], totals: { bids: 0, decided: 0 }, label: '' } });
    if (p === '/api/library/admin/metrics') return route.fulfill({ json: { events: 0, errors: 0, tokens: { actualIn: 0, missing: 0, unknown: 0 }, latencyMs: { average: null }, workflow: { published: 0, awaiting_manager: 0, awaiting_presales: 0, admin_test: 0 }, series: [], estimatedCost: null, note: 'n' } });
    if (p === '/api/library') return route.fulfill({ json: { items: [], total: 0, facets: { country: {}, industry: {} } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked: ' + p } });
  };
}
const shot = async (pg, name) => { if (process.env.SHOTS) await pg.screenshot({ path: path.join(process.env.SHOTS, name), fullPage: true }); };
const callsTo = (p, who) => CALLS.filter(c => c.p === p && (!who || c.who === who));

(async () => {
  const br = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  async function open(cfg, hash = '', w = 1366, h = 1000) {
    const ctx = await br.newContext({ viewport: { width: w, height: h } });
    const pg = await ctx.newPage(); pg.on('pageerror', e => ERR.push(cfg.role + ': ' + e.message));
    await pg.route('**/*', router(cfg)); await pg.goto('https://atlas.test/' + hash); return pg;
  }
  try {
    // ---------- Admin -> Integrations ----------
    const A = { role: 'admin', testMode: 'ok' };
    let pg = await open(A, '#admin/integrations');
    await pg.locator('#integList').waitFor();
    const tabs = await pg.locator('#adminTabs [role=tab]').allInnerTexts();
    check('Integrations is the fifth admin tab, after Scale (AI providers follows, ATL-130)', tabs.length === 6 && tabs[3] === 'Scale' && tabs[4] === 'Integrations' && tabs[5] === 'AI providers');
    check('#admin/integrations deep link opens it', await pg.locator('#adminTab-integrations').getAttribute('aria-selected') === 'true' && await pg.locator('#adminTitle').innerText() === 'Integrations.');
    check('intro line is the specified copy', (await pg.locator('#admin .journey-head p:not(.eyebrow)').first().innerText()).startsWith('What ATLAS is connected to, and what IT still has to provide. Names only; secrets are never shown.'));
    const rows = await pg.locator('.integ-row').evaluateAll(n => n.map(r => ({ id: r.dataset.integ, status: r.dataset.status, text: r.innerText })));
    check('rows come from the server report, in order', rows.map(r => r.id).join() === 'crm,teams,dir-push,dir-pull');
    check('CRM row: provider, On word, write label', /Dynamics 365/.test(rows[0].text) && /On/.test(rows[0].text) && /write off/.test(rows[0].text));
    check('Needs IT rows show the word and setting NAMES, monospace', /Needs IT/.test(rows[1].text) && await pg.locator('.integ-row[data-integ=teams] code').allInnerTexts().then(t => t.join() === 'TEAMS_APP_ID,TEAMS_TENANT_ID,TEAMS_BOT_SECRET')
      && await pg.locator('.integ-row[data-integ=teams] code').first().evaluate(e => /mono/i.test(getComputedStyle(e).fontFamily)));
    check('prose in a needs entry is reduced to names', await pg.locator('.integ-row[data-integ=dir-pull] code').allInnerTexts().then(t => t.join() === 'DNA_PROFILE_URL,DNA_FIELD_MAP,DNA_API_KEY'));
    check('status is a word with a mark, not colour alone', await pg.locator('.integ-row .integ-status').allInnerTexts().then(t => t[0] === '● On' && t[1] === '○ Needs IT'));
    check('only the CRM row has Test connection', await pg.locator('.integ-row button', { hasText: 'Test connection' }).count() === 1 && await pg.locator('.integ-row[data-integ=crm] button').count() === 1);
    check('integrations read once on first show', callsTo('/api/admin/integrations').length === 1);
    await shot(pg, 'integrations-desktop.png');
    // lazy: other tab does not read it
    const LZ = { role: 'admin' }; const lz = await open(LZ, '#admin/scale');
    await lz.locator('#adminTab-scale[aria-selected=true]').waitFor(); await lz.waitForTimeout(300);
    const before = callsTo('/api/admin/integrations').length;
    await lz.locator('#adminTab-integrations').click(); await lz.locator('#integList').waitFor();
    check('lazy load: not read until the tab is first shown', callsTo('/api/admin/integrations').length === before + 1);
    await lz.locator('#adminTab-scale').click(); await lz.locator('#adminTab-integrations').click(); await lz.waitForTimeout(200);
    check('and not read again on re-show', callsTo('/api/admin/integrations').length === before + 1);
    await lz.context().close();
    // test button: disabled while running, aria-live, ok line, no retry
    A.testMode = 'hold'; const btn = pg.locator('.integ-row[data-integ=crm] button');
    check('result region is aria-live polite', await pg.locator('.integ-result').getAttribute('aria-live') === 'polite');
    await btn.click(); await pg.waitForFunction(() => document.querySelector('.integ-row[data-integ=crm] button').disabled);
    await btn.click({ force: true }).catch(() => {});
    check('disabled while running; a second click sends nothing', await btn.isDisabled() && callsTo('/api/admin/integrations/crm/test').length === 1);
    check('the POST carries the CSRF token', callsTo('/api/admin/integrations/crm/test')[0].csrf === 'tok');
    A.testMode = 'ok'; await A.held.pop().fulfill({ json: { ok: true, ms: 212 } });
    await pg.locator('.integ-result', { hasText: 'ok · 212 ms' }).waitFor();
    check('result reads "ok · 212 ms", button enabled again, no automatic retry', await btn.isEnabled() && callsTo('/api/admin/integrations/crm/test').length === 1);
    A.testMode = 'err'; await btn.click(); await pg.locator('.integ-result', { hasText: 'rate_limited' }).waitFor();
    check('an error shows the code only', (await pg.locator('.integ-result').innerText()) === 'rate_limited' && callsTo('/api/admin/integrations/crm/test').length === 2);
    await pg.waitForTimeout(450);
    check('error keeps its text after the shake ends (red border, never colour alone)', (await pg.locator('.integ-result').innerText()) === 'rate_limited' && await pg.locator('.integ-result.studio-invalid').count() === 1);
    await pg.context().close();

    // Off, Needs IT CRM, Error, hostile text, mobile
    const O = { role: 'admin', report: { crm: { provider: '', status: 'off', reason: 'CRM_PROVIDER is not set.', needs: [], capabilities: [] }, teams: { status: 'on', needs: [] }, secretish: { token: 'sk-live-ABCDEF' } } };
    pg = await open(O, '#admin/integrations'); await pg.locator('#integList').waitFor();
    check('CRM off: the Off word, no Test connection, no raw reason', /Off/.test(await pg.locator('.integ-row[data-integ=crm]').innerText()) && await pg.locator('.integ-row button').count() === 0 && !/not set/.test(await pg.locator('#integList').innerText()));
    check('unknown report fields are never rendered', !/sk-live/.test(await pg.locator('#admin').innerText()));
    await pg.context().close();
    const X = { role: 'admin', report: { crm: { provider: 'dynamics', status: 'BLOCKED_EXTERNAL', needs: ['<img src=x onerror=alert(1)>', 'CRM_DYNAMICS_URL'], capabilities: [] }, teams: { status: 'error', code: 'Bearer abc.def', needs: [] } } };
    pg = await open(X, '#admin/integrations', 390, 900); await pg.locator('#integList').waitFor();
    check('hostile text is inert: no injected element, names only', await pg.locator('#integList img').count() === 0 && await pg.locator('.integ-row[data-integ=crm] code').allInnerTexts().then(t => t.join() === 'CRM_DYNAMICS_URL'));
    check('Error shows a code only (a token-shaped code collapses to upstream)', /Error · upstream/.test(await pg.locator('.integ-row[data-integ=teams]').innerText()));
    check('mobile: rows stack and nothing overflows', await pg.evaluate(() => document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth + 1) && await pg.locator('.integ-row').first().evaluate(r => getComputedStyle(r).gridTemplateColumns.split(' ').length === 1));
    await shot(pg, 'integrations-mobile.png'); await pg.context().close();
    // a failed read
    const F = { role: 'admin' }; pg = await open(F, '');
    await pg.route('**/api/admin/integrations', r => r.fulfill({ status: 403, json: { error: 'Integrations are only for a verified admin.' } }));
    await pg.locator('#adminNav').waitFor({ state: 'visible' }); await pg.locator('#adminNav').click(); await pg.locator('#adminTab-integrations').click();
    await pg.locator('#integOut', { hasText: 'only for a verified admin' }).waitFor();
    check('a refused read shows the message, no rows', await pg.locator('.integ-row').count() === 0);
    await pg.context().close();

    // ---------- Bids -> Start from an opportunity ----------
    const openBids = async cfg => { const p = await open(cfg); await p.locator('header nav [data-view=bids]').click(); await p.locator('#bidNew').waitFor(); return p; };
    // presales with CRM on
    const P = { role: 'presales', crm: 'on' };
    pg = await openBids(P); await pg.locator('#bidCrmOpen').waitFor();
    check('presales + CRM on: the secondary button shows, above the brief', await pg.locator('#bidCrmOpen').isVisible() && await pg.evaluate(() => document.getElementById('bidCrm').compareDocumentPosition(document.getElementById('bidBrief')) & Node.DOCUMENT_POSITION_FOLLOWING) > 0);
    check('the page read /api/crm/status once, and never probed the opportunities route', callsTo('/api/crm/status', 'presales').length === 1 && callsTo('/api/crm/opportunities', 'presales').length === 0 && callsTo('/api/admin/integrations', 'presales').length === 0);
    check('the panel is closed until asked', await pg.locator('#bidCrmPanel').isHidden());
    await pg.locator('#bidCrmOpen').click();
    check('opening focuses the search box', await pg.evaluate(() => document.activeElement.id) === 'bidCrmQ');
    await pg.locator('#bidCrmQ').pressSequentially('c');
    await pg.waitForTimeout(450);
    check('one character does not search', callsTo('/api/crm/opportunities', 'presales').length === 0 && /at least 2/i.test(await pg.locator('#bidCrmMsg').innerText()));
    await pg.locator('#bidCrmQ').pressSequentially('l', { delay: 0 }); await pg.locator('#bidCrmQ').pressSequentially('a', { delay: 0 });
    check('debounced 300 ms: nothing sent immediately', callsTo('/api/crm/opportunities', 'presales').length === 0);
    await pg.locator('#bidCrmList button').first().waitFor();
    const searches = callsTo('/api/crm/opportunities', 'presales');
    check('one request for the burst, q and limit=10', searches.length === 1 && /q=cla/.test(searches[0].q) && /limit=10/.test(searches[0].q));
    check('at most 10 results, each name · stage · close date', await pg.locator('#bidCrmList button').count() === 10 && (await pg.locator('#bidCrmList button').first().innerText()) === 'Claims modernisation 0 · Proposal · 2027-03-31');
    check('results are inert text (no markup, no url)', await pg.locator('#bidCrmList b').count() === 0 && !/crm\.example/.test(await pg.locator('#bidCrmPanel').innerHTML()));
    await shot(pg, 'bids-prefill-desktop.png');
    // keyboard
    await pg.locator('#bidCrmQ').press('ArrowDown'); await pg.locator('#bidCrmQ').press('ArrowDown');
    check('ArrowDown moves the selection (aria-selected + activedescendant)', await pg.locator('#bidCrmList button[aria-selected=true]').getAttribute('data-i') === '1' && await pg.locator('#bidCrmQ').getAttribute('aria-activedescendant') === 'bidCrmOpt1');
    await pg.locator('#bidCrmQ').press('ArrowUp'); await pg.locator('#bidCrmQ').press('ArrowUp');
    check('ArrowUp wraps to the last', await pg.locator('#bidCrmList button[aria-selected=true]').getAttribute('data-i') === '9');
    await pg.locator('#bidCrmQ').press('Escape');
    check('Escape closes the panel and returns focus to the button', await pg.locator('#bidCrmPanel').isHidden() && await pg.evaluate(() => document.activeElement.id) === 'bidCrmOpen');
    check('Enter in the search box never submits the bid form', callsTo('/api/library/bids', 'presales').filter(c => c.m === 'POST').length === 0);
    await pg.locator('#bidCrmOpen').click(); await pg.locator('#bidCrmQ').fill('cl'); await pg.waitForTimeout(450); await pg.locator('#bidCrmList button').first().waitFor();
    await pg.locator('#bidCrmQ').press('ArrowDown'); await pg.locator('#bidCrmQ').press('ArrowDown'); await pg.locator('#bidCrmQ').press('Enter');
    check('Enter selects: banner names the CRM and opportunity', await pg.locator('#bidCrmBanner').innerText() === 'Prefilled from Dynamics 365 opportunity Claims modernisation 1. Check before saving.');
    const brief = await pg.locator('#bidBrief').inputValue();
    check('customer problem and close date land in the editable brief', brief.startsWith('Insurer needs faster claims handling.') && /Expected close date: 2027-03-31\./.test(brief) && await pg.locator('#bidBrief').isEditable());
    check('panel closes and focus goes to the brief', await pg.locator('#bidCrmPanel').isHidden() && await pg.evaluate(() => document.activeElement.id) === 'bidBrief');
    check('the character counter follows the prefilled brief', (await pg.locator('#bidBriefCount').innerText()).startsWith(brief.length.toLocaleString()));
    // create: only the reference is sent
    await pg.locator('#bidTitle').fill('Internal title'); await pg.locator('#bidAlias').fill('Project Falcon');
    await pg.locator('#bidBrief').fill(brief + ' ' + 'x'.repeat(10));
    await pg.locator('#bidCreate').click(); await pg.waitForFunction(() => document.getElementById('bidCrmBanner') === null);
    const post = callsTo('/api/library/bids', 'presales').filter(c => c.m === 'POST')[0], body = JSON.parse(post.body);
    check('create sends only the opportunity reference {provider,id}', JSON.stringify(body.opportunityRef) === JSON.stringify({ provider: 'dynamics', id: 'id-1' }) && !/crm\.example|1200000|amount|accountRef/.test(post.body));
    check('the draft forgets the prefill after the bid is created', await pg.locator('#bidCrmBanner').count() === 0);
    // a second search, then abort on a new query
    P.crm = 'hold'; await pg.locator('#bidCrmOpen').click(); await pg.locator('#bidCrmQ').fill('ab'); await pg.waitForTimeout(450);
    const aborted = pg.waitForEvent('requestfailed', { predicate: r => /api\/crm\/opportunities/.test(r.url()), timeout: 3000 }).then(() => true).catch(() => false);
    await pg.locator('#bidCrmQ').fill('abc'); await pg.waitForTimeout(450);
    check('a new query aborts the request still in flight', await aborted);
    P.held.splice(0).forEach(r => r.abort().catch(() => {}));
    // error copy
    P.crm = 'rate_limited'; await pg.locator('#bidCrmQ').fill('abcd'); await pg.waitForTimeout(450);
    await pg.locator('#bidCrmMsg', { hasText: 'CRM is not reachable right now (rate_limited). Type the brief instead.' }).waitFor();
    check('error copy names the code and says to type the brief; the form still works', await pg.locator('#bidBrief').isEditable() && await pg.locator('#bidCreate').isEnabled());
    check('the error line is a live region', await pg.locator('#bidCrmMsg').getAttribute('aria-live') === 'polite');
    await shot(pg, 'bids-prefill-error.png');
    await pg.context().close();

    // prospect from an account name when the server sends one; existing brief is appended to
    const N = { role: 'reviewer', crm: 'on', opps: () => [opp(5, { accountName: 'Acme Insurance' })] };
    pg = await openBids(N); await pg.locator('#bidCrmOpen').waitFor();
    await pg.locator('#bidBrief').fill('My own words about the customer.');
    await pg.locator('#bidCrmOpen').click(); await pg.locator('#bidCrmQ').fill('claims'); await pg.waitForTimeout(450);
    check('account name shows in the result line when the server sends it', (await pg.locator('#bidCrmList button').first().innerText()).includes('Acme Insurance'));
    await pg.locator('#bidCrmList button').first().click();
    check('an existing brief is appended to, not overwritten; prospect chip added', (await pg.locator('#bidBrief').inputValue()).startsWith('My own words about the customer.\n\nInsurer') && await pg.locator('#bidProspectChips').innerText().then(t => t.includes('Acme Insurance')));
    await pg.context().close();

    // admin reads the report, not the CRM
    const AD = { role: 'admin', crm: 'on' };
    pg = await openBids(AD); await pg.locator('#bidCrmOpen').waitFor();
    check('admin: the same config-only status read, no CRM call just to show the button', callsTo('/api/crm/status', 'admin').length === 1 && callsTo('/api/crm/opportunities', 'admin').length === 0);
    await pg.context().close();
    const AO = { role: 'admin', crm: 'off' };
    pg = await openBids(AO); await pg.waitForTimeout(500);
    check('admin with the CRM off: no button, the form still works', await pg.locator('#bidCrmOpen').count() === 0 && await pg.locator('#bidBrief').isEditable());
    await pg.context().close();

    // no-CRM fallback and role gate
    const NC = { role: 'presales', crm: 'off' };
    pg = await openBids(NC); await pg.waitForTimeout(500);
    check('503 not_configured hides the button; the form is unchanged', await pg.locator('#bidCrmOpen').count() === 0 && await pg.locator('#bidCrm').isHidden() && await pg.locator('#bidBrief').isEditable() && await pg.locator('#bidCreate').isEnabled());
    await shot(pg, 'bids-no-crm.png'); await pg.context().close();
    const CO = { role: 'owner', crm: 'on' };
    pg = await openBids(CO); await pg.waitForTimeout(500);
    check('a consultant never sees the button and neither the status nor the CRM is read', await pg.locator('#bidCrmOpen').count() === 0 && callsTo('/api/crm/opportunities', 'owner').length === 0 && callsTo('/api/crm/status', 'owner').length === 0);
    await pg.context().close();
    // mobile
    const MB = { role: 'presales', crm: 'on' };
    pg = await open(MB, '', 390, 900); await pg.locator('header nav [data-view=bids]').click().catch(async () => { await pg.evaluate(() => document.querySelector('[data-view=bids]').click()); });
    await pg.locator('#bidCrmOpen').waitFor(); await pg.locator('#bidCrmOpen').click(); await pg.locator('#bidCrmQ').fill('cl'); await pg.waitForTimeout(450); await pg.locator('#bidCrmList button').first().waitFor();
    check('mobile: panel fits without horizontal overflow', await pg.evaluate(() => document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth + 1));
    await shot(pg, 'bids-prefill-mobile.png'); await pg.context().close();

    // ---------- Bids -> outcome chip and Prepare CRM note (ATL-122/123) ----------
    const openBid = async (cfg, w = 1366) => { cfg.held = cfg.held || []; const p = await open(cfg, '#bid/' + cfg.bid.id, w, 1100); await p.locator('#bidHeading').waitFor(); return p; };
    const W = { role: 'presales', crm: 'on', write: 'approval', bid: bidFixture({ id: 'c'.repeat(32) }), outcome: 'won', stage: 'Closed won' };
    const statusBefore = callsTo('/api/crm/status', 'presales').length;
    pg = await openBid(W); await pg.locator('#bidCrmPrepare').waitFor();
    const bidPath = `/api/library/bids/${W.bid.id}`;
    check('status read once for the whole page, and lazily the outcome once for this bid', callsTo('/api/crm/status', 'presales').length === statusBefore + 1 && callsTo(bidPath + '/crm', 'presales').length === 1);
    await pg.locator('#bidCrmChip:not([hidden])').waitFor();
    check('outcome chip: "CRM: won", with the opportunity and stage as its title', await pg.locator('#bidCrmChip').innerText() === 'CRM: won' && await pg.locator('#bidCrmChip').getAttribute('title') === 'Claims modernisation 1 · Closed won');
    check('Prepare CRM note shows; the box and the approval buttons stay hidden; nothing was sent or even prepared', await pg.locator('#bidCrmPrepare').isVisible() && await pg.locator('#bidCrmNoteText').isHidden() && await pg.locator('#bidCrmApprove').isHidden()
      && callsTo(bidPath + '/crm-note/preview', 'presales').length === 0 && callsTo(bidPath + '/crm-note', 'presales').length === 0);
    await pg.locator('#bidCrmPrepare').click(); await pg.locator('#bidCrmNoteText').waitFor({ state: 'visible' });
    const prev = callsTo(bidPath + '/crm-note/preview', 'presales');
    check('Prepare posts to the preview route with the CSRF token and an empty body', prev.length === 1 && prev[0].csrf === 'tok' && prev[0].body === '{}');
    check('the exact server text is in a read-only box', await pg.locator('#bidCrmNoteText').inputValue() === NOTE_TEXT && await pg.locator('#bidCrmNoteText').getAttribute('readonly') !== null && !await pg.locator('#bidCrmNoteText').isEditable());
    check('Approve and send and Cancel show; nothing is sent yet', await pg.locator('#bidCrmApprove').innerText() === 'Approve and send' && await pg.locator('#bidCrmCancel').isVisible() && callsTo(bidPath + '/crm-note', 'presales').length === 0
      && /Nothing is sent until you approve/.test(await pg.locator('#bidCrmNoteMsg').innerText()));
    await shot(pg, 'bids-crm-note-ready.png');
    await pg.locator('#bidCrmCancel').click();
    check('Cancel hides the text and sends nothing', await pg.locator('#bidCrmNoteText').isHidden() && await pg.locator('#bidCrmApprove').isHidden() && callsTo(bidPath + '/crm-note', 'presales').length === 0);
    // approve: one POST with the digest only; a second click while sending is ignored
    W.sendMode = 'hold';
    await pg.locator('#bidCrmPrepare').click(); await pg.locator('#bidCrmApprove').waitFor({ state: 'visible' });
    await pg.locator('#bidCrmApprove').focus(); await pg.keyboard.press('Enter');
    await pg.waitForFunction(() => document.getElementById('bidCrmApprove').disabled);
    await pg.locator('#bidCrmApprove').click({ force: true }).catch(() => {});
    const sends = callsTo(bidPath + '/crm-note', 'presales');
    check('Approve (by keyboard) sends exactly once; a second click while sending sends nothing', sends.length === 1 && await pg.locator('#bidCrmApprove').isDisabled() && await pg.locator('#bidCrmCancel').isDisabled());
    check('the send carries the CSRF token and the digest only: never the text, the ids or the reference', sends[0].csrf === 'tok' && JSON.stringify(JSON.parse(sends[0].body)) === JSON.stringify({ digest: DIGEST }));
    W.sendMode = 'ok'; await W.held.pop().fulfill({ json: { ok: true, at: SENT_AT } });
    await pg.locator('#bidCrmNoteMsg', { hasText: 'Note added to opportunity Claims modernisation 1 at 14:05' }).waitFor();
    check('result line: "Note added to opportunity <name> at 14:05"; approval buttons gone; still one send, no retry', await pg.locator('#bidCrmApprove').isHidden() && callsTo(bidPath + '/crm-note', 'presales').length === 1);
    check('result region is a polite live region', await pg.locator('#bidCrmNoteMsg').getAttribute('aria-live') === 'polite');
    // stale and error: the code is shown, nothing is retried, Prepare again is the only way forward
    W.sendMode = 'stale'; await pg.locator('#bidCrmPrepare').click(); await pg.locator('#bidCrmApprove').waitFor({ state: 'visible' }); await pg.locator('#bidCrmApprove').click();
    await pg.locator('#bidCrmNoteMsg', { hasText: 'The shortlist changed after the note was prepared' }).waitFor();
    check('stale: told to prepare again; no automatic second send', callsTo(bidPath + '/crm-note', 'presales').length === 2 && await pg.locator('#bidCrmPrepare').isVisible() && await pg.locator('#bidCrmApprove').isHidden());
    W.sendMode = 'err'; await pg.locator('#bidCrmPrepare').click(); await pg.locator('#bidCrmApprove').waitFor({ state: 'visible' }); await pg.locator('#bidCrmApprove').click();
    await pg.locator('#bidCrmNoteMsg', { hasText: 'The note was not sent to the CRM (auth). Nothing was retried.' }).waitFor();
    check('error: the code only, never retried, shown as an error line', callsTo(bidPath + '/crm-note', 'presales').length === 3 && await pg.locator('#bidCrmNoteMsg.crm-error').count() === 1);
    // a refused preview
    W.previewMode = 'err'; await pg.locator('#bidCrmPrepare').click();
    await pg.locator('#bidCrmNoteMsg', { hasText: 'The note could not be prepared' }).waitFor();
    check('a refused preview shows an error, shows no text and offers nothing to approve', await pg.locator('#bidCrmNoteText').isHidden() && await pg.locator('#bidCrmApprove').isHidden() && callsTo(bidPath + '/crm-note', 'presales').length === 3);
    await pg.context().close();

    // write off: no button, but the status and the chip are still there
    const WO = { role: 'reviewer', crm: 'on', write: 'off', bid: bidFixture({ id: 'd'.repeat(32) }), outcome: 'lost' };
    pg = await openBid(WO); await pg.locator('#bidCrmChip:not([hidden])').waitFor();
    check('write off: no Prepare CRM note and no note section; the lost chip shows', await pg.locator('#bidCrmPrepare').count() === 0 && await pg.locator('#bidCrmNote').isHidden() && await pg.locator('#bidCrmChip').innerText() === 'CRM: lost');
    await pg.context().close();
    // no opportunity on the bid, a consultant, CRM off, a failing read-back
    const NR = { role: 'presales', crm: 'on', write: 'approval', bid: bidFixture({ id: 'e'.repeat(32), opportunityRef: null }) };
    pg = await openBid(NR); await pg.waitForTimeout(500);
    check('a bid without an opportunity: no chip, no button, no read-back call', await pg.locator('#bidCrmPrepare').count() === 0 && await pg.locator('#bidCrmChip').isHidden() && callsTo(`/api/library/bids/${NR.bid.id}/crm`, 'presales').length === 0);
    await pg.context().close();
    const CU = { role: 'owner', crm: 'on', write: 'approval', bid: bidFixture({ id: 'f'.repeat(32) }) };
    pg = await openBid(CU); await pg.waitForTimeout(500);
    check('a consultant (no CRM role): no chip, no button, no status or read-back call', await pg.locator('#bidCrmPrepare').count() === 0 && await pg.locator('#bidCrmChip').isHidden() && callsTo('/api/crm/status', 'owner').length === 0 && callsTo(`/api/library/bids/${CU.bid.id}/crm`, 'owner').length === 0);
    await pg.context().close();
    const OFF = { role: 'presales', crm: 'off', bid: bidFixture({ id: '1'.repeat(32) }) };
    pg = await openBid(OFF); await pg.waitForTimeout(500);
    check('CRM off: no chip, no button, and the outcome is not read', await pg.locator('#bidCrmPrepare').count() === 0 && await pg.locator('#bidCrmChip').isHidden() && callsTo(`/api/library/bids/${OFF.bid.id}/crm`, 'presales').length === 0);
    await pg.context().close();
    const ER = { role: 'presales', crm: 'on', write: 'approval', bid: bidFixture({ id: '2'.repeat(32) }), outcome: 'error' };
    pg = await openBid(ER); await pg.locator('#bidCrmPrepare').waitFor(); await pg.waitForTimeout(400);
    check('a failing read-back hides the chip and breaks nothing: the note can still be prepared', await pg.locator('#bidCrmChip').isHidden() && await pg.locator('#bidCrmPrepare').isEnabled());
    await pg.context().close();
    // mobile
    const MN = { role: 'presales', crm: 'on', write: 'approval', bid: bidFixture({ id: '3'.repeat(32) }), outcome: 'open' };
    pg = await openBid(MN, 390); await pg.locator('#bidCrmPrepare').waitFor(); await pg.locator('#bidCrmPrepare').click(); await pg.locator('#bidCrmApprove').waitFor({ state: 'visible' });
    check('mobile: the note box and buttons fit without horizontal overflow', await pg.evaluate(() => document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth + 1) && await pg.locator('#bidCrmNoteText').evaluate(e => e.getBoundingClientRect().right <= innerWidth));
    await shot(pg, 'bids-crm-note-mobile.png'); await pg.context().close();
    // reduced motion
    const rm = await br.newContext({ reducedMotion: 'reduce', viewport: { width: 1366, height: 900 } }); const rp = await rm.newPage();
    await rp.route('**/*', router({ role: 'admin' })); await rp.goto('https://atlas.test/#admin/integrations'); await rp.locator('#integList').waitFor();
    check('reduced motion: rows do not animate', await rp.locator('.integ-row').first().evaluate(r => getComputedStyle(r).animationName === 'none'));
    await rm.close();

    // ---------- ATL-122: Link to CRM account in the story editor ----------
    const openEditor = async cfg => { const q = await open(cfg); await q.locator('[data-action=new-project]:visible').first().click(); await q.locator('#clientName').waitFor(); return q; };
    const L = { role: 'presales', crm: 'on' };
    pg = await openEditor(L); await pg.locator('#clientCrmOpen').waitFor();
    check('link: presales + CRM on: "Link to CRM account" sits inside the confidential client fieldset', await pg.locator('.confidential-client #clientCrmOpen').innerText() === 'Link to CRM account');
    check('link: read /api/crm/status, never probed the accounts route or the admin report before the panel opens', callsTo('/api/crm/status', 'presales').length >= 1 && callsTo('/api/crm/accounts', 'presales').length === 0 && callsTo('/api/admin/integrations', 'presales').length === 0);
    check('link: panel closed until asked; nothing linked yet', await pg.locator('#clientCrmPanel').isHidden() && await pg.locator('#clientCrmLinked').isHidden() && await pg.locator('#clientCrmUnlink').isHidden());
    await pg.locator('#clientCrmOpen').click();
    check('link: opening focuses the search box', await pg.evaluate(() => document.activeElement.id) === 'clientCrmQ');
    await pg.locator('#clientCrmQ').pressSequentially('z');
    await pg.waitForTimeout(450);
    check('link: one character does not search', callsTo('/api/crm/accounts', 'presales').length === 0 && /at least 2/i.test(await pg.locator('#clientCrmMsg').innerText()));
    await pg.locator('#clientCrmQ').pressSequentially('e', { delay: 0 }); await pg.locator('#clientCrmQ').pressSequentially('b', { delay: 0 });
    check('link: debounced 300 ms, nothing sent immediately', callsTo('/api/crm/accounts', 'presales').length === 0);
    await pg.locator('#clientCrmList button').first().waitFor();
    const accSearches = callsTo('/api/crm/accounts', 'presales');
    check('link: one request for the burst, q and limit=10', accSearches.length === 1 && /q=zeb/.test(accSearches[0].q) && /limit=10/.test(accSearches[0].q));
    check('link: at most 10 results, each name · industry · country, inert text', await pg.locator('#clientCrmList button').count() === 10 && await pg.locator('#clientCrmList button').first().innerText() === 'Zebracorp 0 · Insurance · France'
      && !/crm\.example|zebra\.example|0000-8000/.test(await pg.locator('#clientCrmPanel').innerHTML()));
    await pg.locator('#clientCrmQ').press('ArrowDown'); await pg.locator('#clientCrmQ').press('ArrowDown');
    check('link: ArrowDown moves the selection (aria-selected + activedescendant)', await pg.locator('#clientCrmList button[aria-selected=true]').getAttribute('data-i') === '1' && await pg.locator('#clientCrmQ').getAttribute('aria-activedescendant') === 'clientCrmOpt1');
    await pg.locator('#clientCrmQ').press('ArrowUp'); await pg.locator('#clientCrmQ').press('ArrowUp');
    check('link: ArrowUp wraps to the last', await pg.locator('#clientCrmList button[aria-selected=true]').getAttribute('data-i') === '9');
    await pg.locator('#clientCrmQ').press('Escape');
    check('link: Escape closes the panel (not the dialog) and returns focus to the button', await pg.locator('#clientCrmPanel').isHidden() && await pg.locator('#projectDialog').evaluate(d => d.open) && await pg.evaluate(() => document.activeElement.id) === 'clientCrmOpen');
    check('link: Enter in the search box never submits the project form', await pg.locator('#projectDialog').evaluate(d => d.open));
    await pg.locator('#clientCrmOpen').click(); await pg.locator('#clientCrmQ').fill('zeb'); await pg.waitForTimeout(450); await pg.locator('#clientCrmList button').first().waitFor();
    await pg.locator('#clientCrmQ').press('ArrowDown'); await pg.locator('#clientCrmQ').press('ArrowDown'); await pg.locator('#clientCrmQ').press('Enter');
    check('link: Enter selects; the empty client name is prefilled and stays editable', await pg.locator('#clientName').inputValue() === 'Zebracorp 1' && await pg.locator('#clientName').isEditable() && await pg.evaluate(() => document.activeElement.id) === 'clientName');
    check('link: shows the linked account name and Unlink; the button says Change', await pg.locator('#clientCrmLinked').innerText() === 'Linked to Dynamics 365 account Zebracorp 1' && await pg.locator('#clientCrmUnlink').isVisible() && await pg.locator('#clientCrmOpen').innerText() === 'Change CRM account');
    await shot(pg, 'client-link-desktop.png');
    await pg.locator('#clientName').fill('My own spelling'); await pg.locator('#projectTitle').fill('Claims triage'); await pg.locator('#consultantName').fill('Alex');
    await pg.locator('#projectForm button[type=submit]').first().click(); await pg.locator('#projectDialog').waitFor({ state: 'hidden' });
    await pg.evaluate(() => document.querySelector('[data-view=projects]').click()); await pg.locator('[data-action=edit-project]:visible').first().click(); await pg.locator('#clientName').waitFor();
    check('link: saved with the project: reopening shows it linked (no CRM name kept), and the typed name won', await pg.locator('#clientCrmLinked').innerText() === 'Linked to Dynamics 365 account' && await pg.locator('#clientName').inputValue() === 'My own spelling');
    await pg.locator('#clientCrmOpen').click(); await pg.locator('#clientCrmQ').fill('zeb'); await pg.waitForTimeout(450); await pg.locator('#clientCrmList button').first().waitFor();
    await pg.locator('#clientCrmList button').nth(3).click();
    check('link: choosing another account keeps the name the person typed', await pg.locator('#clientName').inputValue() === 'My own spelling' && await pg.locator('#clientCrmLinked').innerText() === 'Linked to Dynamics 365 account Zebracorp 3');
    await pg.locator('#clientCrmUnlink').click();
    check('link: Unlink clears the link and leaves the name', await pg.locator('#clientCrmLinked').isHidden() && await pg.locator('#clientName').inputValue() === 'My own spelling');
    await pg.locator('#projectForm button[type=submit]').first().click(); await pg.locator('#projectDialog').waitFor({ state: 'hidden' });
    await pg.evaluate(() => document.querySelector('[data-view=projects]').click()); await pg.locator('[data-action=edit-project]:visible').first().click(); await pg.locator('#clientName').waitFor();
    check('link: after Unlink and save the project reopens unlinked', await pg.locator('#clientCrmLinked').isHidden() && await pg.locator('#clientCrmOpen').innerText() === 'Link to CRM account');
    await pg.locator('#projectForm [value=cancel], #projectForm button:has-text("Cancel")').first().click().catch(() => {});
    await pg.context().close();

    // error copy, then saving still works
    const LE = { role: 'presales', crm: 'on' };
    pg = await openEditor(LE); await pg.locator('#clientCrmOpen').waitFor(); LE.crm = 'rate_limited';
    await pg.locator('#clientCrmOpen').click(); await pg.locator('#clientCrmQ').fill('abcd'); await pg.waitForTimeout(450);
    await pg.locator('#clientCrmMsg', { hasText: 'CRM is not reachable right now (rate_limited). Type the client name instead.' }).waitFor();
    await pg.locator('#clientName').fill('Typed client'); await pg.locator('#projectTitle').fill('T'); await pg.locator('#consultantName').fill('A');
    await pg.locator('#projectForm button[type=submit]').first().click(); await pg.locator('#projectDialog').waitFor({ state: 'hidden' });
    check('link: a CRM error never blocks saving', await pg.locator('#projectDialog').evaluate(d => !d.open));
    await pg.context().close();

    // CRM off, consultant, admin with CRM off: no control, no CRM call, saving unchanged
    for (const [label, cfg] of [['CRM off', { role: 'presales', crm: 'off' }], ['consultant', { role: 'owner', crm: 'on' }], ['admin with the CRM off', { role: 'admin', crm: 'off', report: { crm: { provider: '', status: 'off', needs: [], capabilities: [] } } }]]) {
      pg = await openEditor(cfg); await pg.waitForTimeout(500);
      check('link: ' + label + ': no control, the client fields still work', await pg.locator('#clientCrmOpen').count() === 0 && await pg.locator('#clientCrmLink').isHidden() && await pg.locator('#clientName').isEditable());
      if (cfg.role === 'owner') check('link: a consultant never triggers a CRM call', callsTo('/api/crm/accounts', 'owner').length === 0);
      await pg.context().close();
    }
    // mobile
    pg = await open({ role: 'presales', crm: 'on' }, '', 390, 900); await pg.locator('[data-action=new-project]:visible').first().click(); await pg.locator('#clientCrmOpen').waitFor();
    await pg.locator('#clientCrmOpen').click(); await pg.locator('#clientCrmQ').fill('zeb'); await pg.waitForTimeout(450); await pg.locator('#clientCrmList button').first().waitFor();
    check('link: mobile: panel fits without horizontal overflow', await pg.evaluate(() => { const d = document.getElementById('projectDialog'); return d.scrollWidth <= d.clientWidth + 1; }));
    await shot(pg, 'client-link-mobile.png'); await pg.context().close();
    check('no page errors', ERR.length === 0 || (console.log(ERR), false));
  } catch (e) { console.error(e.message); process.exitCode = 1; } finally { await br.close(); console.log(pass + ' checks passed' + (process.exitCode ? ', FAILED' : '')); }
})();
