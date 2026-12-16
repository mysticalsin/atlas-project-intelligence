// swarm/once: the two bearer ingresses under at-least-once delivery, through the real Worker `handle` and the real library object.
//   /api/triggers (project-management webhook) invariants:
//     I1 one open invitation per (person, reason, project, reference, tenant), however often and however concurrently the event is delivered;
//        a redelivery while it is open answers that same invitation.
//     I2 one outreach row per (invitation, channel), and one staffing row per (project, consultant): a redelivery queues and stores nothing new.
//   /api/directory/push (DNA push) invariants:
//     D1 a part delivered twice (a pusher retry after a timeout, in a row or at once) leaves the directory, the import record (rows, rejected) and
//        the row numbers of rejections exactly as one delivery does.
//     D2 a final part delivered again after the batch was applied changes nothing.
//     D3 a final part numbered n applies only after parts 1..n-1 of its batch arrived (none lost, none still in flight); then the batch is
//        exactly one ordered delivery.
//     D4 a batch whose part receipts were lost while it was staged (a tenant move does not copy directory_import_parts; a batch staged before
//        the deploy that added them has none) still ends as exactly one ordered delivery once the sender resends the parts PARTS_MISSING names.
// No network, no secret: the bearer values are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { handle } from '../src/app.js';
import { ORIGIN, ENV } from './security-harness.js';
import { forAll } from './prop.js';

const TID = '11111111-1111-4111-8111-111111111111';
const pause = ms => new Promise(r => setTimeout(r, ms));
export function ingress({ jitter = [0] } = {}) {
  const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt' });
  let step = 0;
  const env = { ...ENV, TRIGGER_SECRET: 'trigger-secret-not-real', DIRECTORY_PUSH_SECRET: 'push-secret-not-real', ATLAS_SYSTEM_TENANT: TID };
  env.LIBRARY = { idFromName: n => n, get: () => ({ fetch: async r => { await pause(jitter[step++ % jitter.length] || 0); return libraryRoutes(r, lib, { env }); } }) };
  // Every delivery carries a fresh Idempotency-Key (ATL-23): these invariants are about the natural keys, the second line of defence behind the key
  // (a sender that retries with a new key, or an old sender). Same-key redelivery is in inbound-replay.test.js.
  const post = (path, secret, body) => handle(new Request(ORIGIN + path, { method: 'POST', body: JSON.stringify(body), headers: { Authorization: 'Bearer ' + secret, 'Idempotency-Key': crypto.randomUUID() } }), env, '', { log: () => {} });
  const trigger = async body => { const r = await post('/api/triggers', env.TRIGGER_SECRET, body); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const push = async body => { const r = await post('/api/directory/push', env.DIRECTORY_PUSH_SECRET, body); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const q = (sql, ...p) => sqlOf(lib).exec(sql, ...p).toArray();
  const has = t => q("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).length > 0;
  return { lib, env, trigger, push, q, has };
}

// ---- triggers ----
const PEOPLE = ['ana@example.com', 'ben@example.com'], PROJECTS = ['PRJ-1', 'PRJ-2'], REASONS = ['project_end', 'milestone'];
const EVENT = r => ({ email: r.pick(PEOPLE), projectId: r.pick(PROJECTS), reason: r.pick(REASONS), title: 'Rollout', ...(r.bool(0.6) ? { managerEmail: 'boss@example.com', managerName: 'Boss', endDate: '2026-12-20' } : {}) });
export async function triggerRun(plan) {
  const w = ingress({ jitter: plan.jitter });
  const answers = [];
  for (const wave of plan.waves) answers.push(...await Promise.all(wave.map(i => w.trigger(plan.events[i]).then(a => ({ ...a, i })))));
  for (const a of answers) assert.ok([200, 201].includes(a.status), `trigger answered ${a.status} ${JSON.stringify(a.body)}`);
  const open = w.q("SELECT lower(email) AS e, reason, lower(project_id) AS p, reference_id AS ref, COUNT(*) AS n FROM invitations WHERE status IN ('open', 'scheduled') GROUP BY 1, 2, 3, 4");
  for (const g of open) assert.equal(g.n, 1, `I1: ${g.n} open invitations for one (${g.e}, ${g.reason}, ${g.p})`);
  const byEvent = new Map();
  for (const a of answers) {
    const k = JSON.stringify([plan.events[a.i].email, plan.events[a.i].reason, plan.events[a.i].projectId]);
    if (!byEvent.has(k)) byEvent.set(k, a.body.id); else assert.equal(a.body.id, byEvent.get(k), 'I1: a redelivery while open answers the same invitation');
  }
  if (w.has('outreach')) for (const g of w.q('SELECT kind, subject_id AS s, channel, COUNT(*) AS n FROM outreach GROUP BY 1, 2, 3')) assert.equal(g.n, 1, 'I2: one outreach row per invitation and channel');
  if (w.has('staffing')) for (const g of w.q('SELECT lower(project_id) AS p, lower(consultant_email) AS c, COUNT(*) AS n FROM staffing GROUP BY 1, 2')) assert.equal(g.n, 1, 'I2: one staffing row');
  return { w, answers };
}
test('property I1/I2: webhook events delivered once, twice or three times, some at the same moment, make one invitation, one outreach row per channel, one staffing row', async () => {
  await forAll('trigger redelivery', r => {
    const events = r.array(EVENT, 1, 4), deliveries = events.flatMap((_, i) => Array(r.int(1, 3)).fill(i));
    const order = r.shuffle(deliveries), waves = [];
    for (let k = 0; k < order.length;) { const n = r.int(1, 3); waves.push(order.slice(k, k + n)); k += n; }
    return { events, waves, jitter: r.array(rr => rr.int(0, 2), 2, 6) };
  }, async plan => { await triggerRun(plan); }, { seed: 0x7a1, runs: 40 });
});

// ---- directory push ----
const ROWS = n => Array.from({ length: n }, (_, i) => (i % 5 === 4 ? { email: 'not-an-address-' + i } : { email: `p${i}@example.com`, name: 'Person ' + i }));
export async function pushRun(plan) {
  const one = ingress(), many = ingress({ jitter: plan.jitter });
  const batch = 'b'.repeat(32), parts = plan.parts.map((n, k) => ({ batch, part: k + 1, final: k === plan.parts.length - 1, rows: ROWS(n).map(r => ({ ...r, email: `k${k}.${r.email}` })) }));
  // `one`: every part delivered once, in order. `many`: the same parts, every part delivered as plan.copies[k] says (1 to 3 times; `together`:
  // the copies at the same moment), the final part last.
  const onceAnswers = []; for (const p of parts) onceAnswers.push(await one.push(p));
  const manyAnswers = [];
  for (let k = 0; k < parts.length; k++) {
    const copies = Array(plan.copies[k]).fill(parts[k]);
    const got = plan.together[k] ? await Promise.all(copies.map(p => many.push(p))) : await (async () => { const out = []; for (const p of copies) out.push(await many.push(p)); return out; })();
    manyAnswers.push(got);
  }
  if (plan.finalAgain) manyAnswers.push([await many.push(parts.at(-1))]);
  const dir = w => w.q("SELECT key, source, name, manager_email AS m FROM directory ORDER BY key");
  const imp = w => w.q('SELECT batch, source, rows, rejected, state FROM directory_imports');
  assert.deepEqual(dir(many), dir(one), 'D1: the directory equals one delivery of every part');
  assert.deepEqual(imp(many), imp(one), 'D1: the import record (rows, rejected, state) equals one delivery of every part');
  for (let k = 0; k < parts.length; k++) {
    const ok = manyAnswers[k].filter(a => a.status === 200);
    assert.ok(ok.length >= 1, `part ${k + 1} was accepted (${JSON.stringify(manyAnswers[k].map(a => a.status))})`);
    for (const a of ok) assert.deepEqual(a.body.rejected, onceAnswers[k].body.rejected, `D1: the rejections of part ${k + 1} keep their row numbers`);
  }
  return { one, many };
}
test('property D1/D2: a DNA push whose parts are delivered more than once (in a row or at once) imports exactly what one delivery imports', async () => {
  await forAll('push part redelivery', r => {
    const parts = r.array(rr => rr.int(1, 12), 1, 4);
    return { parts, copies: parts.map(() => r.int(1, 3)), together: parts.map(() => r.bool()), finalAgain: r.bool(0.3), jitter: r.array(rr => rr.int(0, 2), 2, 6) };
  }, async plan => { await pushRun(plan); }, { seed: 0xd1a, runs: 40 });
});

test('D1 counterexample: part 1 of a two-part push is retried after a timeout; the import record and the row numbers stay those of one delivery', async () => {
  await pushRun({ parts: [8, 3], copies: [2, 1], together: [false, false], finalAgain: false, jitter: [0] });
});

// D3 no skipped part: a final part numbered n that arrives before parts 1..n-1 of its batch all did (one lost, or still in flight from a pusher
// that sends in parallel) applies nothing: 409 PARTS_MISSING, the earlier push stays in place and the batch stays staged. Once the missing
// parts arrive, the final part sent again applies every part, exactly what one ordered delivery applies.
export async function lostPartRun(plan) {
  const one = ingress(), w = ingress({ jitter: plan.jitter });
  const earlier = { batch: 'c'.repeat(32), part: 1, final: true, rows: [{ email: 'earlier.p0@example.com', name: 'Earlier Person' }] };
  for (const x of [one, w]) assert.equal((await x.push(earlier)).status, 200, 'the earlier push applies');
  const batch = 'd'.repeat(32), parts = plan.parts.map((n, k) => ({ batch, part: k + 1, final: k === plan.parts.length - 1, rows: ROWS(n).map(r => ({ ...r, email: `k${k}.${r.email}` })) }));
  for (const p of parts) assert.equal((await one.push(p)).status, 200, 'one ordered delivery applies');
  const applied = x => x.q("SELECT key, source, name FROM directory WHERE source NOT LIKE 'staged:%' ORDER BY key");
  const before = applied(w);
  for (const p of parts.slice(0, -1)) if (!plan.lost.includes(p.part)) assert.equal((await w.push(p)).status, 200);
  const early = await w.push(parts.at(-1));
  assert.equal(early.status, 409, `D3: a final part with part(s) ${plan.lost} missing answered ${early.status}`);
  assert.equal(early.body.code, 'PARTS_MISSING');
  assert.deepEqual(applied(w), before, 'D3: nothing was applied, the earlier push stays');
  assert.equal(w.q('SELECT state FROM directory_imports WHERE batch = ?', batch)[0]?.state ?? 'staged', 'staged', 'D3: the batch stays staged');
  let late;
  if (plan.together) { // the missing parts and the final part again, all at the same moment: the final part applies only after all of them
    const got = await Promise.all([...plan.lost.map(k => w.push(parts[k - 1])), w.push(parts.at(-1))]);
    for (const a of got.slice(0, -1)) assert.equal(a.status, 200);
    late = got.at(-1);
    if (late.status !== 200) { assert.equal(late.body.code, 'PARTS_MISSING', JSON.stringify(late.body)); late = await w.push(parts.at(-1)); }
  } else {
    for (const k of plan.lost) assert.equal((await w.push(parts[k - 1])).status, 200);
    late = await w.push(parts.at(-1));
  }
  assert.equal(late.status, 200, JSON.stringify(late.body));
  const dir = x => x.q('SELECT key, source, name FROM directory ORDER BY key'), imp = x => x.q('SELECT batch, source, rows, rejected, state FROM directory_imports ORDER BY batch');
  assert.deepEqual(dir(w), dir(one), 'D3: the directory equals one ordered delivery'); assert.deepEqual(imp(w), imp(one), 'D3: the import records equal one ordered delivery');
}
test('D3 counterexample: part 2 of three is lost; the final part must not apply the batch without it', async () => {
  await lostPartRun({ parts: [6, 6, 3], lost: [2] });
});
test('property D3: any earlier parts lost when the final part arrives: nothing applied until they arrive, then exactly one ordered delivery', async () => {
  await forAll('push no skipped part', r => {
    const parts = r.array(rr => rr.int(1, 8), 2, 5), earlier = Array.from({ length: parts.length - 1 }, (_, i) => i + 1);
    return { parts, lost: r.shuffle(earlier).slice(0, r.int(1, earlier.length)).sort((a, b) => a - b), together: r.bool(), jitter: r.array(rr => rr.int(0, 2), 2, 6) };
  }, async plan => lostPartRun(plan), { seed: 0xd3, runs: 40 });
});

// D4 (verifier round 1, D1 across a tenant move): the first `movedAfter` parts are staged, then their receipts are lost (the move copies the
// import record and the staged rows, not the receipts). The rest arrives in order; when the final part answers PARTS_MISSING, the sender resends
// the parts the answer names, then the final part. The import record and the directory must equal one ordered delivery.
export async function movedRun(plan) {
  const one = ingress(), w = ingress();
  const batch = 'e'.repeat(32), parts = plan.parts.map((n, k) => ({ batch, part: k + 1, final: k === plan.parts.length - 1, rows: ROWS(n).map(r => ({ ...r, email: `k${k}.${r.email}` })) }));
  for (const p of parts) assert.equal((await one.push(p)).status, 200, 'one ordered delivery applies');
  for (const p of parts.slice(0, plan.movedAfter)) assert.equal((await w.push(p)).status, 200);
  w.q('DELETE FROM directory_import_parts'); // the move: receipts NOT_COPIED
  for (const p of parts.slice(plan.movedAfter, -1)) assert.equal((await w.push(p)).status, 200);
  let fin = await w.push(parts.at(-1));
  if (fin.status === 409) {
    assert.equal(fin.body.code, 'PARTS_MISSING', JSON.stringify(fin.body));
    const named = String(fin.body.error).match(/missing part ([\d, ]+)\./)[1].split(',').map(x => Number(x.trim()));
    for (const k of named) assert.equal((await w.push(parts[k - 1])).status, 200, `resend part ${k}`);
    fin = await w.push(parts.at(-1));
  }
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  const dir = x => x.q('SELECT key, source, name FROM directory ORDER BY key'), imp = x => x.q('SELECT batch, source, rows, rejected, state FROM directory_imports ORDER BY batch');
  assert.deepEqual(imp(w), imp(one), 'D4: the import record equals one ordered delivery');
  assert.deepEqual(dir(w), dir(one), 'D4: the directory equals one ordered delivery');
}
test('D4 verifier counterexample: part 1 (8 rows) staged, the tenant moves, the final part 2 (3 rows): the import record says 11 rows, not 19', async () => {
  await movedRun({ parts: [8, 3], movedAfter: 1 });
});
test('property D4: receipts lost after any number of staged parts: once the named parts are resent, exactly one ordered delivery', async () => {
  await forAll('push receipts lost', r => {
    const parts = r.array(rr => rr.int(1, 8), 2, 5);
    return { parts, movedAfter: r.int(1, parts.length - 1) };
  }, async plan => movedRun(plan), { seed: 0xd4, runs: 30 });
});

// I2 under a crash: the object dies after the webhook's invitation committed and before its outreach rows did. Without a redelivery the
// invitation must not be left without its Teams and email draft rows: the invitation and its rows commit together, or not at all.
test('I2 crash: an invitation from a webhook is never left without its outreach rows when the object dies between them', async () => {
  const outreach = await import('../src/outreach.js');
  for (let k = 1; k <= 4; k++) {
    const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt' });
    const user = { email: 'pm-system', role: 'system', tenant: TID, tenantEnforced: true };
    const realRecorded = lib.recorded, realTx = lib.transactionSync; let n = 0;
    lib.recorded = fn => { if (++n === k) throw new Error('the object died'); return realRecorded(fn); };
    try { outreach.onTrigger(lib, user, { email: 'ana@example.com', projectId: 'PRJ-9', reason: 'project_end', title: 'Rollout' }); } catch { /* died */ }
    lib.recorded = realRecorded; lib.transactionSync = realTx;
    const q = sql => sqlOf(lib).exec(sql).toArray();
    const inv = q("SELECT id FROM invitations WHERE reason = 'project_end'"), rows = q("SELECT name FROM sqlite_master WHERE name = 'outreach'").length ? q('SELECT channel FROM outreach') : [];
    assert.ok(inv.length === 0 ? rows.length === 0 : rows.length === 2, `crash at write ${k}: ${inv.length} invitation(s) with ${rows.length} outreach row(s)`);
  }
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/ingress-*.json).
test('replay seeds: every saved ingress counterexample now holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  for (const f of readdirSync(dir).filter(x => /^ingress-.*\.json$/.test(x))) {
    const seed = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    if (seed.kind === 'push') await pushRun(seed.input); else if (seed.kind === 'push-lost') await lostPartRun(seed.input); else if (seed.kind === 'push-moved') await movedRun(seed.input); else await triggerRun(seed.input);
  }
});
