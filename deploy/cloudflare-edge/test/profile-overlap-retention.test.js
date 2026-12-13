// Profile retention compares seen_at as an instant, and overlapping profile saves (a directory fetch sits between the read and
// the write) keep each other's unrelated fields and consents. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as profile from '../src/profile.js';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';

const TENANT = 'abcdefab-cdef-4abc-8def-0123456789ab';
const OTHER = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const NOW = '2026-11-21T00:00:00.000Z';

const caller = (role = 'user', email = 'casey@example.test') => ({
  email, mail: email, role, tenant: TENANT, tenantEnforced: true,
});

function open(now = NOW) {
  const sql = memorySql();
  const lib = new Library(sql, { now: () => now });
  return { sql, lib };
}

test('L5 offset forms of one instant are kept or deleted together', () => {
  const forms = (instant) => {
    const z = new Date(instant).toISOString();
    return [z, z.replace(/Z$/, '+00:00'), z.replace(/Z$/, '-00:00'), z.replace(/Z$/, '+0000')];
  };
  const { lib } = open();
  const now = NOW;
  const cutoff = Date.parse(now) - 395 * 86400000;
  profile.ensure(lib);
  const insert = (subject, seen) => sqlOf(lib).exec(
    'INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    subject, TENANT, subject, '{}', '{}', '{}', NOW, NOW, seen,
  );
  for (const seen of forms(cutoff)) insert('keep-' + seen, seen);
  for (const seen of forms(cutoff - 1)) insert('drop-' + seen, seen);
  insert('bad-word@example.test', 'not-a-date');
  insert('bad-empty@example.test', '');
  insert('bad-calendar@example.test', '2026-13-40T00:00:00Z');
  sqlOf(lib).exec(
    'INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'other-tenant@example.test', OTHER, 'other-tenant@example.test', '{}', '{}', '{}', NOW, NOW,
    new Date(cutoff - 86400000).toISOString(),
  );
  profile.daily(lib, now, { tenantEnforced: true, tenant: TENANT });
  const left = new Set(lib.rows('SELECT email FROM profiles').map(r => r.email));
  const kept = forms(cutoff).map(seen => left.has('keep-' + seen));
  const dropped = forms(cutoff - 1).map(seen => left.has('drop-' + seen));
  assert.equal(new Set(kept).size, 1);
  assert.equal(kept[0], true);
  assert.equal(new Set(dropped).size, 1);
  assert.equal(dropped[0], false);
  assert.equal(left.has('bad-word@example.test'), true);
  assert.equal(left.has('bad-empty@example.test'), true);
  assert.equal(left.has('bad-calendar@example.test'), true);
  assert.equal(left.has('other-tenant@example.test'), true);
});

test('F2 a partition of profile fields and a later revoke keep every unrelated key', async () => {
  const { lib } = open();
  const user = caller();
  const values = {
    name: 'Ada Example',
    preferredName: 'Ada',
    title: 'Delivery Lead',
    managerName: 'Mina North',
    managerEmail: 'mina@example.test',
  };
  const keys = Object.keys(values);
  let seed = 9;
  const order = keys.slice();
  for (let i = order.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const j = seed % (i + 1);
    const swap = order[i];
    order[i] = order[j];
    order[j] = swap;
  }
  const left = order.slice(0, 2);
  const right = order.slice(2);
  let waiting = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  lib.services = {
    fetch: async () => {
      waiting += 1;
      if (waiting >= 2) release();
      await gate;
      return new Response(JSON.stringify({ name: 'Dna Name', title: 'Dna Title' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
  };
  const env = {
    DATA_MODE: 'production',
    DNA_PROFILE_URL: 'https://dna.example.test/people/{email}',
    DNA_FIELD_MAP: JSON.stringify({ name: 'name', title: 'title' }),
    DNA_API_KEY: 'synthetic-key',
  };
  const post = (set) => profile.routes({ method: 'POST', parts: ['profile'], user, lib, env, body: { set } });
  const both = Promise.all([
    post(Object.fromEntries(left.map(k => [k, values[k]]))),
    post(Object.fromEntries(right.map(k => [k, values[k]]))),
  ]);
  await Promise.race([gate, new Promise(resolve => setTimeout(resolve, 500))]);
  release();
  await both;
  const view = await profile.routes({ method: 'GET', parts: ['profile'], user, lib, env, body: {} });
  for (const key of keys) assert.equal(view.body.fields[key].value, values[key], key);
  assert.equal(view.body.fields.name.value, 'Ada Example');
  let consentWaiting = 0;
  let consentRelease;
  const consentGate = new Promise(resolve => { consentRelease = resolve; });
  lib.services = {
    fetch: async () => {
      consentWaiting += 1;
      if (consentWaiting >= 2) consentRelease();
      await consentGate;
      return new Response(JSON.stringify({ name: 'Dna Name' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const grant = (kind, granted) => profile.routes({
    method: 'POST', parts: ['profile', 'consent'], user, lib, env, body: { kind, version: 1, granted },
  });
  const grants = Promise.all([grant('spokenAsk', true), grant('jevRating', true)]);
  await Promise.race([consentGate, new Promise(resolve => setTimeout(resolve, 500))]);
  consentRelease();
  await grants;
  let revokeWaiting = 0;
  let revokeRelease;
  const revokeGate = new Promise(resolve => { revokeRelease = resolve; });
  lib.services = {
    fetch: async () => {
      revokeWaiting += 1;
      if (revokeWaiting >= 2) revokeRelease();
      await revokeGate;
      return new Response(JSON.stringify({ name: 'Dna Name' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const revoke = Promise.all([grant('spokenAsk', false), grant('jevRating', true)]);
  await Promise.race([revokeGate, new Promise(resolve => setTimeout(resolve, 500))]);
  revokeRelease();
  await revoke;
  const row = JSON.parse(lib.rows('SELECT consents FROM profiles')[0].consents || '{}');
  assert.equal(row.spokenAsk, undefined);
  assert.equal(row.jevRating.version, 1);
});
