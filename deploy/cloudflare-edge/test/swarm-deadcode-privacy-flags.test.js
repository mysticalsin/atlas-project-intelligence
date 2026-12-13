// DC-1 (swarm/deadcode): the dead-code hunt found two privacy.js checks with no caller (their names are on the KEPT list of the dead-export
// seeds; naming them here would count as a use). They are the checks the
// privacy notice promises ("restriction and objection stop scoring, matching and memory"). Nothing else reads privacy_flags, so a person who
// objects to scoring is still rated. This file replays that counterexample. It is marked todo: it reports, it does not break the suite,
// and it starts passing the day a scoring path consults the flags. Do not delete the two functions; wire them (a decision for Tony).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as profile from '../src/profile.js';
import * as privacy from '../src/privacy.js';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { readFileSync } from 'node:fs';

const SEED = JSON.parse(readFileSync(new URL('./fixtures/swarm-seeds/deadcode/dc1-privacy-flags.json', import.meta.url), 'utf8'));
const NOW = '2026-12-12T10:00:00.000Z';
const TENANT = SEED.tenant;
const OWNER = SEED.owner;

function rated() {
  const lib = new Library(memorySql(), { rater: { available: () => true, blocked: () => false } });
  profile.ensure(lib);
  sqlOf(lib).exec(`INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at)
    VALUES (?, ?, ?, '{}', '{}', ?, ?, ?, ?)`, OWNER, TENANT, OWNER, JSON.stringify(SEED.consents), NOW, NOW, NOW);
  return lib;
}
const row = { owner: OWNER, tenant: TENANT, data: { answers: ['I did the work.'] }, state: { tenant: TENANT } };

test('control: with consent and no objection, the owner\'s story may be rated', () => {
  assert.equal(rated().jevAllowed(row), true);
});

test('the flag itself is stored and read back (the recording half works)', () => {
  const lib = rated();
  privacy.setFlags(lib, OWNER, { objectScoring: true });
  assert.equal(privacy.flagsOf(lib, OWNER).objectScoring, true);
  // The unwired check is deliberately not called here: the dead-export guard keeps it on its KEPT list until a scoring path calls it.
});

for (const c of SEED.cases) {
  test(`DC-1 counterexample: after ${JSON.stringify(c.flags)} the owner's story must not be rated`, { todo: 'DC-1: no scoring path reads privacy_flags' }, () => {
    const lib = rated();
    privacy.setFlags(lib, OWNER, c.flags);
    assert.equal(lib.jevAllowed(row), c.expect_jevAllowed);
  });
}
