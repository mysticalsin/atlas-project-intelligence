// ATL-120/122: pure logic for the admin Integrations tab and the bid "Start from a CRM opportunity" panel. No DOM, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/crm-core.js');

test('async machine: idle -> loading -> ok|error -> idle, and a second start while loading is ignored', () => {
  const s = C.asyncInitial();
  assert.equal(s.status, 'idle');
  const r = C.asyncTransition(s, { type: 'start' });
  assert.equal(r.state.status, 'loading'); assert.deepEqual(r.effects, ['fetch']);
  const again = C.asyncTransition(r.state, { type: 'start' });
  assert.equal(again.ignored, true); assert.equal(again.state.status, 'loading'); assert.deepEqual(again.effects, []);
  const ok = C.asyncTransition(r.state, { type: 'succeed', result: { ms: 212 } });
  assert.equal(ok.state.status, 'ok'); assert.deepEqual(ok.state.result, { ms: 212 });
  const err = C.asyncTransition(r.state, { type: 'fail', code: 'auth' });
  assert.equal(err.state.status, 'error'); assert.equal(err.state.code, 'auth');
  assert.equal(C.asyncTransition(ok.state, { type: 'reset' }).state.status, 'idle');
  assert.equal(C.asyncTransition(err.state, { type: 'reset' }).state.status, 'idle');
  assert.equal(C.asyncTransition(ok.state, { type: 'start' }).state.status, 'loading'); // a new run after a result is allowed
});

test('async machine: abort returns loading to idle; every other pair is illegal and changes nothing', () => {
  const loading = { status: 'loading' };
  assert.equal(C.asyncTransition(loading, { type: 'abort' }).state.status, 'idle');
  for (const st of ['idle', 'ok', 'error']) {
    for (const type of ['succeed', 'fail', 'abort']) {
      const r = C.asyncTransition({ status: st }, { type, code: 'x' });
      assert.equal(r.ok, false, st + '+' + type); assert.equal(r.state.status, st);
    }
  }
  assert.equal(C.asyncTransition({ status: 'idle' }, { type: 'reset' }).state.status, 'idle');
  assert.equal(C.asyncTransition({ status: 'loading' }, { type: 'reset' }).ok, false);
  assert.equal(C.asyncTransition({ status: 'bogus' }, { type: 'start' }).ok, false);
  assert.equal(C.asyncTransition(loading, { type: 'nope' }).ok, false);
});

test('error codes are short tokens only; anything else collapses to "upstream"', () => {
  assert.equal(C.safeCode('rate_limited'), 'rate_limited');
  assert.equal(C.safeCode('auth'), 'auth');
  assert.equal(C.safeCode('Bearer abc.def.ghi'), 'upstream');
  assert.equal(C.safeCode('x'.repeat(40)), 'upstream');
  assert.equal(C.safeCode(undefined), 'upstream');
  assert.equal(C.safeCode(42), 'upstream');
});

test('test result text: ok · N ms, or the code', () => {
  assert.equal(C.testResultText({ ok: true, ms: 212 }), 'ok · 212 ms');
  assert.equal(C.testResultText({ ok: true, ms: 'abc' }), 'ok');
  assert.equal(C.testResultText({ ok: false, code: 'timeout' }), 'timeout');
  assert.equal(C.testResultText({ ok: false, code: '<img src=x>' }), 'upstream');
  assert.equal(C.testResultText(null), 'upstream');
});

test('setting names: only UPPER_SNAKE tokens survive, deduped, never prose or values', () => {
  assert.deepEqual(C.settingNames(['TEAMS_APP_ID', 'TEAMS_BOT_SECRET']), ['TEAMS_APP_ID', 'TEAMS_BOT_SECRET']);
  assert.deepEqual(C.settingNames(['from Mantu IT: DNA_PROFILE_URL, DNA_FIELD_MAP, the secret DNA_API_KEY and, if not Authorization, DNA_AUTH_HEADER']),
    ['DNA_PROFILE_URL', 'DNA_FIELD_MAP', 'DNA_API_KEY', 'DNA_AUTH_HEADER']);
  assert.deepEqual(C.settingNames(['CRM_PROVIDER', 'CRM_PROVIDER']), ['CRM_PROVIDER']);
  assert.deepEqual(C.settingNames(['sk-live-0123456789abcdef', 'eyJhbGciOi.payload.sig']), []);
  assert.deepEqual(C.settingNames('nope'), []);
  assert.equal(C.settingNames(Array.from({ length: 30 }, (_, i) => 'SETTING_' + String.fromCharCode(65 + (i % 26)) + i)).length, 12);
});

test('provider label', () => {
  assert.equal(C.providerLabel('dynamics'), 'Dynamics 365');
  assert.equal(C.providerLabel('salesforce'), 'Salesforce');
  assert.equal(C.providerLabel('hubspot'), 'HubSpot');
  assert.equal(C.providerLabel('odoo'), 'Odoo');
  assert.equal(C.providerLabel('rest'), 'Generic REST');
  assert.equal(C.providerLabel(''), '');
  assert.equal(C.providerLabel('<b>x</b>'), '');
});

const REPORT = {
  crm: { provider: 'dynamics', status: 'on', reason: '', needs: [], capabilities: ['accounts.read', 'opportunities.read'] },
  teams: { status: 'BLOCKED_EXTERNAL', needs: ['TEAMS_APP_ID', 'TEAMS_BOT_SECRET'] },
  directory: { push: { status: 'BLOCKED_EXTERNAL', reason: 'x', needs: ['DIRECTORY_PUSH_SECRET'] }, pull: { status: 'on', placeholder: 'email', header: 'Authorization', map: { name: 'a' } } },
};

test('rows: only what the server sent, status words, no values from the report leak through', () => {
  const rows = C.integrationRows(REPORT);
  assert.deepEqual(rows.map(r => r.id), ['crm', 'teams', 'dir-push', 'dir-pull']);
  const crm = rows[0];
  assert.equal(crm.word, 'On'); assert.equal(crm.status, 'on'); assert.equal(crm.test, true);
  assert.equal(crm.detail, 'Dynamics 365'); assert.equal(crm.writeLabel, 'write off');
  const teams = rows[1];
  assert.equal(teams.word, 'Needs IT'); assert.deepEqual(teams.needs, ['TEAMS_APP_ID', 'TEAMS_BOT_SECRET']); assert.equal(teams.test, false);
  assert.equal(rows[3].word, 'On');
  assert.equal(JSON.stringify(rows).includes('Authorization'), false);
  assert.equal(JSON.stringify(rows).includes('"map"'), false);
});

test('rows: CRM off, needs IT, error, write on', () => {
  const off = C.integrationRows({ crm: { provider: '', status: 'off', reason: 'CRM_PROVIDER is not set.', needs: [], capabilities: [] } });
  assert.equal(off.length, 1); assert.equal(off[0].word, 'Off'); assert.equal(off[0].status, 'off'); assert.equal(off[0].test, false); assert.equal(off[0].writeLabel, '');
  const needs = C.integrationRows({ crm: { provider: 'salesforce', status: 'BLOCKED_EXTERNAL', needs: ['SALESFORCE_INSTANCE_URL'], capabilities: [] } })[0];
  assert.equal(needs.word, 'Needs IT'); assert.deepEqual(needs.needs, ['SALESFORCE_INSTANCE_URL']); assert.equal(needs.test, false);
  const bad = C.integrationRows({ crm: { provider: 'odoo', status: 'error', code: 'auth', needs: [] } })[0];
  assert.equal(bad.word, 'Error'); assert.equal(bad.code, 'auth');
  const w = C.integrationRows({ crm: { provider: 'hubspot', status: 'on', capabilities: ['accounts.read', 'notes.write'] } })[0];
  assert.equal(w.writeLabel, 'write on, approval per note');
  const unknown = C.integrationRows({ crm: { provider: 'odoo', status: 'weird' } })[0];
  assert.equal(unknown.word, 'Error'); assert.equal(unknown.code, 'upstream'); // an unrecognised status is never shown as On
});

test('rows: a missing or malformed report gives no rows', () => {
  assert.deepEqual(C.integrationRows(null), []);
  assert.deepEqual(C.integrationRows('x'), []);
  assert.deepEqual(C.integrationRows({}), []);
  assert.deepEqual(C.integrationRows({ crm: 'on' }), []);
});

test('who may use the CRM panel', () => {
  for (const r of ['presales', 'reviewer', 'admin']) assert.equal(C.canUseCrm(r), true, r);
  for (const r of ['consultant', 'plain', '', undefined, null, 'owner']) assert.equal(C.canUseCrm(r), false, String(r));
});

test('prefill button: role AND CRM on', () => {
  assert.equal(C.showPrefill('admin', 'on'), true);
  assert.equal(C.showPrefill('presales', 'on'), true);
  assert.equal(C.showPrefill('presales', 'off'), false);
  assert.equal(C.showPrefill('presales', 'unknown'), false);
  assert.equal(C.showPrefill('consultant', 'on'), false);
});

test('query rule: 2 to 100 characters after trimming', () => {
  assert.equal(C.queryOk('a'), false);
  assert.equal(C.queryOk(' a '), false);
  assert.equal(C.queryOk('ab'), true);
  assert.equal(C.queryOk('x'.repeat(100)), true);
  assert.equal(C.queryOk('x'.repeat(101)), false);
  assert.equal(C.queryOk(undefined), false);
  assert.equal(C.clampQuery('x'.repeat(150)).length, 100);
});

const OPP = { ref: { provider: 'dynamics', id: '11111111-2222-3333-4444-555555555555' }, accountRef: 'dynamics:aaa', name: 'Claims modernisation', stage: 'Proposal', status: 'open', closeDate: '2027-03-31', amount: 1200000, currency: 'EUR', description: 'Insurer needs faster claims handling.', url: 'https://crm.example/o/1' };

test('result line: name · account · stage · close date, only the parts present', () => {
  assert.equal(C.opportunityLine(OPP), 'Claims modernisation · Proposal · 2027-03-31');
  assert.equal(C.opportunityLine({ ...OPP, accountName: 'Acme Insurance' }), 'Claims modernisation · Acme Insurance · Proposal · 2027-03-31');
  assert.equal(C.opportunityLine({ ref: { provider: 'odoo', id: '7' }, name: 'Only name' }), 'Only name');
  assert.equal(C.opportunityLine(null), '');
});

test('results are capped at 10 and malformed items dropped', () => {
  const many = Array.from({ length: 14 }, (_, i) => ({ ...OPP, ref: { provider: 'dynamics', id: String(i) }, name: 'Opp ' + i }));
  const out = C.cleanResults({ items: [...many, null, { name: 'no ref' }, { ref: 'dynamics:str', name: 'string ref' }, 'x'] });
  assert.equal(out.length, 10);
  assert.deepEqual(C.cleanResults(null), []);
  assert.deepEqual(C.cleanResults({ items: 'x' }), []);
});

test('prefill: brief from the description, prospect from the account name when sent, close date, banner, reference only', () => {
  const p = C.prefillFromOpportunity(OPP);
  assert.match(p.brief, /^Insurer needs faster claims handling\./);
  assert.match(p.brief, /Expected close date: 2027-03-31/);
  assert.equal(p.prospect, '');
  assert.equal(p.banner, 'Prefilled from Dynamics 365 opportunity Claims modernisation. Check before saving.');
  assert.deepEqual(p.opportunityRef, OPP.ref); // exactly {provider, id}, nothing else
  assert.equal(JSON.stringify(p).includes('crm.example'), false); // never the record's url, amount or the raw record
  assert.equal(JSON.stringify(p).includes('1200000'), false);
  const q = C.prefillFromOpportunity({ ...OPP, accountName: 'Acme Insurance', description: '', closeDate: '' });
  assert.equal(q.prospect, 'Acme Insurance'); assert.equal(q.brief, '');
  assert.equal(C.prefillFromOpportunity({ name: 'x' }), null); // no ref, nothing to store
  assert.equal(C.prefillFromOpportunity({ name: 'x', ref: { provider: 'odoo', id: '9' } }).banner, 'Prefilled from Odoo opportunity x. Check before saving.');
  assert.deepEqual(C.prefillFromOpportunity({ name: 'x', ref: { provider: 'odoo', id: '9', extra: 'secret' } }).opportunityRef, { provider: 'odoo', id: '9' });
});

test('merging into an existing brief appends rather than overwrites', () => {
  assert.equal(C.mergeBrief('', 'New text'), 'New text');
  assert.equal(C.mergeBrief('My own words', 'New text'), 'My own words\n\nNew text');
  assert.equal(C.mergeBrief('My own words', ''), 'My own words');
});

test('error copy for the prefill panel', () => {
  assert.equal(C.searchErrorText('rate_limited'), 'CRM is not reachable right now (rate_limited). Type the brief instead.');
  assert.equal(C.searchErrorText('<x>'), 'CRM is not reachable right now (upstream). Type the brief instead.');
});

test('keyboard: arrows move and wrap, Enter selects, Escape closes', () => {
  assert.deepEqual(C.keyNav(-1, 'ArrowDown', 3), { index: 0, action: 'move' });
  assert.deepEqual(C.keyNav(2, 'ArrowDown', 3), { index: 0, action: 'move' });
  assert.deepEqual(C.keyNav(0, 'ArrowUp', 3), { index: 2, action: 'move' });
  assert.deepEqual(C.keyNav(-1, 'ArrowUp', 3), { index: 2, action: 'move' });
  assert.deepEqual(C.keyNav(1, 'Enter', 3), { index: 1, action: 'select' });
  assert.deepEqual(C.keyNav(-1, 'Enter', 3), { index: -1, action: 'none' });
  assert.deepEqual(C.keyNav(1, 'Escape', 3), { index: -1, action: 'close' });
  assert.deepEqual(C.keyNav(0, 'ArrowDown', 0), { index: -1, action: 'none' });
  assert.deepEqual(C.keyNav(0, 'a', 3), { index: 0, action: 'none' });
});

test('parseStatus: the page learns CRM status and write mode from GET /api/crm/status alone', () => {
  assert.deepEqual(C.parseStatus(200, { status: 'on', provider: 'hubspot', write: 'approval' }), { status: 'on', write: 'approval' });
  assert.deepEqual(C.parseStatus(200, { status: 'on', provider: 'hubspot', write: 'off' }), { status: 'on', write: 'off' });
  assert.deepEqual(C.parseStatus(200, { status: 'on', write: 'yes please' }), { status: 'on', write: 'off' }, 'only the word approval turns the button on');
  assert.deepEqual(C.parseStatus(200, { status: 'BLOCKED_EXTERNAL', provider: 'salesforce', write: 'off' }), { status: 'off', write: 'off' });
  assert.deepEqual(C.parseStatus(200, { status: 'off', provider: '', write: 'approval' }), { status: 'off', write: 'off' }, 'write is never on when the CRM is not');
  for (const h of [403, 404, 503]) assert.deepEqual(C.parseStatus(h, { status: 'BLOCKED_EXTERNAL' }), { status: 'off', write: 'off' }, String(h));
  for (const h of [0, 401, 429, 500, 502]) assert.deepEqual(C.parseStatus(h, null), { status: 'unknown', write: 'off' }, String(h));
  assert.deepEqual(C.parseStatus(200, null), { status: 'off', write: 'off' });
  assert.equal(C.probeStatus, undefined, 'the opportunities probe is gone');
});

test('showNoteButton: a CRM role, the bid has an opportunity reference, write is approval, the bid is not purged', () => {
  const bid = { opportunityRef: { provider: 'hubspot', id: '55' }, purged: false };
  const on = { status: 'on', write: 'approval' };
  assert.equal(C.showNoteButton('presales', on, bid), true); assert.equal(C.showNoteButton('reviewer', on, bid), true); assert.equal(C.showNoteButton('admin', on, bid), true);
  assert.equal(C.showNoteButton('user', on, bid), false);
  assert.equal(C.showNoteButton('presales', { status: 'on', write: 'off' }, bid), false);
  assert.equal(C.showNoteButton('presales', { status: 'off', write: 'approval' }, bid), false);
  assert.equal(C.showNoteButton('presales', on, { ...bid, opportunityRef: null }), false);
  { const { opportunityRef, ...masked } = bid; assert.equal(C.showNoteButton('reviewer', on, { ...masked, view: 'other' }), false, 'the masked (non-author) view has no opportunityRef key at all: no button'); }
  assert.equal(C.showNoteButton('presales', on, { ...bid, opportunityRef: { provider: 'hubspot' } }), false);
  assert.equal(C.showNoteButton('presales', on, { ...bid, purged: true }), false);
  assert.equal(C.showNoteButton('presales', null, bid), false); assert.equal(C.showNoteButton('presales', on, null), false);
});

test('note machine: idle -> preparing -> ready -> sending -> done | error; the only way to the send effect is Approve from ready', () => {
  const preview = { text: 'T', digest: 'a'.repeat(64), storyIds: ['s1'], opportunity: { provider: 'hubspot', id: '55', name: '' } };
  let r = C.noteTransition(C.noteInitial(), { type: 'prepare' });
  assert.equal(r.state.status, 'preparing'); assert.deepEqual(r.effects, ['preview']);
  assert.equal(C.noteTransition(r.state, { type: 'prepare' }).ignored, true);
  assert.equal(C.noteTransition(r.state, { type: 'approve' }).ok, false, 'nothing to approve before the text is shown');
  const ready = C.noteTransition(r.state, { type: 'prepared', preview });
  assert.equal(ready.state.status, 'ready'); assert.deepEqual(ready.state.preview, preview); assert.deepEqual(ready.effects, ['show_preview']);
  const sending = C.noteTransition(ready.state, { type: 'approve' });
  assert.equal(sending.state.status, 'sending'); assert.deepEqual(sending.effects, ['send']); assert.equal(sending.state.preview.digest, preview.digest);
  assert.equal(C.noteTransition(sending.state, { type: 'approve' }).ignored, true, 'a second click while sending is ignored');
  assert.deepEqual(C.noteTransition(sending.state, { type: 'approve' }).effects, []);
  assert.equal(C.noteTransition(sending.state, { type: 'cancel' }).ignored, true, 'a request in flight cannot be taken back');
  const done = C.noteTransition(sending.state, { type: 'sent', at: '2026-12-10T14:05:00.000Z' });
  assert.equal(done.state.status, 'done'); assert.equal(done.state.at, '2026-12-10T14:05:00.000Z'); assert.deepEqual(done.effects, ['show_result']);
  assert.equal(C.noteTransition(done.state, { type: 'approve' }).ok, false, 'a sent note is not sent again by a click');
  const failed = C.noteTransition(sending.state, { type: 'send_failed', code: 'stale' });
  assert.deepEqual([failed.state.status, failed.state.code, failed.state.phase], ['error', 'stale', 'send']);
  assert.equal(C.noteTransition(failed.state, { type: 'approve' }).ok, false, 'a failed send is never retried by a click: prepare again');
  assert.equal(C.noteTransition(failed.state, { type: 'prepare' }).state.status, 'preparing');
  const pf = C.noteTransition(C.noteTransition(C.noteInitial(), { type: 'prepare' }).state, { type: 'prepare_failed', code: 'Bad Code!' });
  assert.deepEqual([pf.state.status, pf.state.code, pf.state.phase], ['error', 'upstream', 'prepare'], 'only a short code survives');
  for (const s of [ready.state, failed.state, done.state]) assert.equal(C.noteTransition(s, { type: 'cancel' }).state.status, 'idle');
  assert.equal(C.noteTransition(C.noteTransition(C.noteInitial(), { type: 'prepare' }).state, { type: 'cancel' }).state.status, 'idle');
  assert.equal(C.noteTransition({ status: 'nonsense' }, { type: 'prepare' }).ok, false);
});

test('note machine: exhaustive, no event from any other state or in any other order produces the send effect', () => {
  const preview = { text: 'T', digest: 'a'.repeat(64), storyIds: [], opportunity: { provider: 'p', id: 'i', name: '' } };
  const states = [{ status: 'idle' }, { status: 'preparing' }, { status: 'ready', preview }, { status: 'sending', preview }, { status: 'done', at: 'x', preview }, { status: 'error', code: 'upstream', phase: 'send' }];
  const events = [{ type: 'prepare' }, { type: 'prepared', preview }, { type: 'prepare_failed', code: 'x' }, { type: 'approve' }, { type: 'sent', at: 'x' }, { type: 'send_failed', code: 'x' }, { type: 'cancel' }, { type: 'reset' }, { type: 'bogus' }];
  const sends = [];
  for (const s of states) for (const e of events) { const r = C.noteTransition(s, e); if ((r.effects || []).includes('send')) sends.push(s.status + ' + ' + e.type); }
  assert.deepEqual(sends, ['ready + approve']);
});

test('cleanPreview: only a complete, well-formed preview is shown or approved; the digest must be 64 hex', () => {
  const ok = { text: 'Note', digest: 'f'.repeat(64), storyIds: ['s1', 's2'], opportunity: { provider: 'hubspot', id: '55', name: '' } };
  assert.deepEqual(C.cleanPreview(ok), ok);
  assert.equal(C.cleanPreview({ ...ok, digest: 'xyz' }), null); assert.equal(C.cleanPreview({ ...ok, text: '' }), null); assert.equal(C.cleanPreview({ ...ok, storyIds: 'a' }), null);
  assert.equal(C.cleanPreview({ ...ok, opportunity: { provider: 'hubspot' } }), null); assert.equal(C.cleanPreview(null), null);
  assert.deepEqual(C.cleanPreview({ ...ok, extra: 'dropped', storyIds: ['s1', 5] }).storyIds, ['s1']);
});

test('noteResultText and noteErrorText: the result line and short, fixed error sentences with the code', () => {
  const at = new Date(2026, 11, 10, 14, 5, 9).toISOString();
  assert.equal(C.noteResultText('Big deal', at), 'Note added to opportunity Big deal at 14:05');
  assert.equal(C.noteResultText('  Big\n deal ', at), 'Note added to opportunity Big deal at 14:05');
  assert.equal(C.noteResultText('', at), 'Note added to the opportunity at 14:05');
  assert.equal(C.noteResultText('Big deal', 'not a date'), 'Note added to opportunity Big deal');
  assert.match(C.noteErrorText('stale', 'send'), /changed.*Prepare/i);
  assert.equal(C.noteErrorText('auth', 'send'), 'The note was not sent to the CRM (auth). Nothing was retried.');
  assert.equal(C.noteErrorText('rate_limited', 'prepare'), 'The note could not be prepared (rate_limited).');
  assert.equal(C.noteErrorText('<script>', 'send'), 'The note was not sent to the CRM (upstream). Nothing was retried.');
  assert.match(C.noteErrorText('no_shortlist', 'prepare'), /no_shortlist/);
});

test('outcomeChip: won, lost and open from the read-back, nothing for an unknown answer', () => {
  assert.deepEqual(C.outcomeChip({ status: 'won', stage: 'Closed won', name: 'Big deal' }), { status: 'won', text: 'CRM: won', title: 'Big deal · Closed won' });
  assert.equal(C.outcomeChip({ status: 'lost', stage: '', name: 'X' }).text, 'CRM: lost');
  assert.deepEqual(C.outcomeChip({ status: 'open', stage: '3-Propose', name: 'X' }), { status: 'open', text: 'CRM: open', title: 'X · 3-Propose' });
  assert.equal(C.outcomeChip({ status: 'weird' }), null); assert.equal(C.outcomeChip(null), null); assert.equal(C.outcomeChip({}), null);
});

// ATL-122: "Link to CRM account" next to the story's client field.
const acct = (i, extra = {}) => ({ ref: { provider: 'hubspot', id: String(100 + i) }, name: 'Zebracorp ' + i, domain: 'zebra.example', industry: 'Insurance', country: 'France', ownerEmail: 'o@x.example', url: 'https://crm.example/' + i, ...extra });
test('client link: shown only for roles that may read the CRM and only when it is on', () => {
  assert.equal(C.showClientLink('presales', 'on'), true); assert.equal(C.showClientLink('reviewer', 'on'), true); assert.equal(C.showClientLink('admin', 'on'), true);
  assert.equal(C.showClientLink('user', 'on'), false); assert.equal(C.showClientLink('external', 'on'), false);
  assert.equal(C.showClientLink('presales', 'off'), false); assert.equal(C.showClientLink('presales', 'unknown'), false);
});
test('client link: results are bounded to 10, need a ref and a name, and show name · industry · country only', () => {
  const body = { items: [...Array.from({ length: 14 }, (_, i) => acct(i)), { name: 'no ref' }, { ref: { provider: 'hubspot', id: '' }, name: 'empty id' }] };
  assert.equal(C.cleanAccounts(body).length, 10);
  assert.deepEqual(C.cleanAccounts({ items: [acct(1), { ref: { provider: 'x', id: '1' }, name: '' }] }).map(a => a.name), ['Zebracorp 1']);
  assert.deepEqual(C.cleanAccounts(null), []); assert.deepEqual(C.cleanAccounts({ items: 'x' }), []);
  assert.equal(C.accountLine(acct(1)), 'Zebracorp 1 · Insurance · France');
  assert.equal(C.accountLine(acct(1, { industry: '', country: '' })), 'Zebracorp 1');
  assert.doesNotMatch(C.accountLine(acct(1)), /crm\.example|o@x|zebra\.example|101/);
});
test('client link: choosing keeps only {provider,id}; the name is a suggestion for the editable field, empty field only', () => {
  assert.deepEqual(C.linkFromAccount(acct(1), ''), { ref: { provider: 'hubspot', id: '101' }, name: 'Zebracorp 1', prefillName: 'Zebracorp 1', label: 'Linked to HubSpot account Zebracorp 1' });
  assert.equal(C.linkFromAccount(acct(1), 'My own spelling').prefillName, '', 'a name the person typed is never replaced');
  assert.equal(C.linkFromAccount(acct(1), '   ').prefillName, 'Zebracorp 1');
  assert.equal(C.linkFromAccount({ name: 'x' }, ''), null); assert.equal(C.linkFromAccount(null, ''), null);
  assert.equal(C.linkLabel({ provider: 'odoo', id: '5' }, ''), 'Linked to Odoo account'); assert.equal(C.linkLabel(null, 'x'), '');
});
