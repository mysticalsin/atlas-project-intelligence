// swarm/once: consent receipts (v2.2 G2, src/privacy.js). The person's Interview object holds the consent in force; the library object keeps
// the append-only receipts, the evidence. recordConsent writes the receipts first and the state only after (all or nothing).
// Invariants, under duplicate submissions, a lost answer from the library, a crash between the receipt and the state, and a library clock
// that steps back (an object that moved to another machine):
//   C1 no duplicate receipt: for a purpose, two receipts in a row never say the same thing (same choice, same notice version);
//   C2 the evidence matches the consent in force: after every completed choice, the state the receipts give equals the person's state;
//   C3 no choice in force without its receipt (a consequence of C2 after every completed choice).
// Real Library on SQLite behind a fake namespace; the Interview storage is an in-memory map.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { recordConsent, stateFromReceipts, receiptsOf, loadState, PURPOSES, ensure as ensurePrivacy } from '../src/privacy.js';
import { forAll } from './prop.js';

const SUBJ = 'a1b2c3d4e5f60718293a4b5c6d7e8f90', T0 = Date.UTC(2026, 11, 12, 15, 0, 0);
const memoryStorage = () => { const m = new Map(), s = { failPut: 0 }; return Object.assign(s, { get: async k => m.get(k), put: async (k, v) => { if (s.failPut > 0) { s.failPut--; throw new Error('the Interview object died'); } m.set(k, structuredClone(v)); } }); };

export function consentWorld() {
  const clock = { t: T0 }, faults = { lose: 0 };
  const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt', now: () => new Date(clock.t).toISOString() });
  ensurePrivacy(lib);
  const env = { ATLAS_TENANT_ISOLATION: 'local-synthetic', LOG_SALT: 'synthetic-log-salt' };
  env.LIBRARY = { idFromName: n => n, get: () => ({ fetch: async r => {
    const res = await libraryRoutes(r, lib, { env });
    if (faults.lose > 0) { faults.lose--; throw new Error('the answer of the library was lost'); }
    return res;
  } }) };
  const storage = memoryStorage(), who = { user: 'ada@example.test', role: 'user', mail: 'ada@example.test', subj: SUBJ, tenant: '' };
  const choose = wanted => recordConsent(storage, env, who, wanted, { channel: 'consent-dialog' });
  const receipts = () => sqlOf(lib).exec('SELECT purpose, granted, notice_version AS v FROM consent_receipts WHERE subject = ? ORDER BY rowid', SUBJ).toArray();
  return { lib, clock, faults, storage, choose, receipts };
}
export function consentHolds(w, inForce) {
  const seen = {};
  for (const r of w.receipts()) {
    const k = `${r.granted}|${r.v}`;
    assert.notEqual(seen[r.purpose], k, `C1: two receipts in a row for ${r.purpose} say ${k}`);
    seen[r.purpose] = k;
  }
  const evidence = stateFromReceipts(w.lib, SUBJ);
  for (const p of Object.keys(inForce)) assert.equal(evidence[p]?.granted === true, inForce[p], `C2: the receipts say ${p} is ${evidence[p]?.granted === true}, the consent in force is ${inForce[p]}`);
}

// steps: { wanted, dup (send it twice), lose (the library answer is lost once), crash (the Interview object dies after the receipt), back (ms the
// library clock steps back before this choice) }. A failed choice is retried until it completes, as the page does.
export async function consentRun(steps) {
  const w = consentWorld();
  for (const s of steps) {
    w.clock.t += 1000 - (s.back || 0);
    if (s.lose) w.faults.lose = 1;
    if (s.crash) w.storage.failPut = 1;
    for (let tries = 0; ; tries++) {
      try { await w.choose(s.wanted); break; } catch (e) { assert.ok(tries < 3, 'a choice completes after the faults: ' + e.message); }
    }
    if (s.dup) await w.choose(s.wanted);
    const state = await loadState(w.storage), inForce = Object.fromEntries(PURPOSES.map(p => [p, state.purposes[p]?.granted === true]));
    consentHolds(w, inForce);
  }
  return w;
}

test('C2 counterexample: the library clock steps back one second between a grant and its withdrawal; the receipts must still say withdrawn', async () => {
  const p = PURPOSES[0];
  await consentRun([{ wanted: { [p]: true } }, { wanted: { [p]: false }, back: 2000 }, { wanted: { [p]: true } }]);
});

test('C1/C3: a duplicate submit, a lost answer and a crash between the receipt and the state never add a second receipt or leave a choice unreceipted', async () => {
  const p = PURPOSES[0];
  const w = await consentRun([{ wanted: { [p]: true }, dup: true }, { wanted: { [p]: false }, lose: true }, { wanted: { [p]: true }, crash: true }, { wanted: { [p]: true }, dup: true }]);
  assert.deepEqual(w.receipts().map(r => r.granted), [1, 0, 1]);
});

test('the receipt export lists receipts in recording order, so its last receipt per purpose is the one in force after a clock step back', async () => {
  const p = PURPOSES[0];
  const w = await consentRun([{ wanted: { [p]: true } }, { wanted: { [p]: false }, back: 2000 }]);
  const exported = receiptsOf(w.lib, SUBJ).filter(r => r.purpose === p);
  assert.deepEqual(exported.map(r => r.granted), [true, false]);
  assert.equal(exported.at(-1).granted, stateFromReceipts(w.lib, SUBJ)[p].granted);
});

const STEP = r => ({ wanted: Object.fromEntries(r.shuffle(PURPOSES).slice(0, r.int(1, PURPOSES.length)).map(p => [p, r.bool()])), dup: r.bool(0.3), lose: r.bool(0.2), crash: r.bool(0.2),
  back: r.weighted([[6, 0], [1, 500], [1, 1500], [1, 5000]]) });
test('property C1/C2/C3: choices with duplicates, lost answers, crashes and clock steps back keep one receipt per change and evidence equal to the consent in force', async () => {
  await forAll('consent receipts once', r => r.array(STEP, 1, 12), async steps => { await consentRun(steps); }, { seed: 0xc0e, runs: 150 });
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/consent-*.json).
test('replay seeds: every saved consent counterexample now holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  const files = readdirSync(dir).filter(x => /^consent-.*\.json$/.test(x));
  assert.ok(files.length >= 1);
  for (const f of files) await consentRun(JSON.parse(readFileSync(new URL(f, dir), 'utf8')).input);
});
