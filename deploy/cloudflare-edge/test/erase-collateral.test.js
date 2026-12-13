// Erase does not depend on a rate_hits table. No migration, Durable Object or Worker creates one: the rate limiter
// is in memory, so a guard on that table could never run in production (review of Cursor #97).
// Synthetic addresses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { ensureJourney } from '../src/journey.js';
import { eraseMine } from '../src/subject-rights.js';
import * as privacy from '../src/privacy.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ADA = 'ada@example.test';
const BOB = 'bob@example.test';
const SUBJ = 'ab'.repeat(16);

const library = () => new Library(memorySql(), { now: () => '2026-11-18T00:00:00.000Z' });
const user = () => ({ email: ADA, mail: ADA, role: 'user', tenant: TENANT, tenantEnforced: true });

function seedJourney(lib, subject) {
  ensureJourney(lib);
  sqlOf(lib).exec('INSERT INTO journey (subject, tenant, payload, updated_at) VALUES (?, ?, ?, ?)', subject, TENANT, '{}', '2026-11-18T00:00:00.000Z');
}
const journeys = lib => sqlOf(lib).exec('SELECT subject FROM journey ORDER BY subject').toArray().map(row => row.subject);
function flag(lib) {
  privacy.ensure(lib);
  sqlOf(lib).exec('INSERT OR REPLACE INTO privacy_flags (subject, restricted, object_scoring, object_matching, object_memory, updated_at) VALUES (?, 1, 0, 0, 0, ?)', ADA, '2026-11-18T00:00:00.000Z');
}

test('no rate_hits table still erases the subject journey and leaves the restriction', () => {
  const lib = library();
  seedJourney(lib, ADA);
  flag(lib);
  const out = eraseMine(lib, user(), SUBJ);
  assert.equal(out.erased, true);
  assert.deepEqual(journeys(lib), []);
  assert.equal(sqlOf(lib).exec('SELECT restricted FROM privacy_flags WHERE subject = ?', ADA).toArray()[0]?.restricted, 1);
});

test('a stray rate_hits table neither blocks nor changes the erasure', () => {
  const lib = library();
  seedJourney(lib, ADA);
  seedJourney(lib, BOB);
  flag(lib);
  const sql = sqlOf(lib);
  sql.exec('CREATE TABLE rate_hits (bucket TEXT NOT NULL, at_ms INTEGER NOT NULL)');
  sql.exec('INSERT INTO rate_hits (bucket, at_ms) VALUES (?, 1)', 'ask:' + ADA);
  const out = eraseMine(lib, user(), SUBJ);
  assert.equal(out.erased, true);
  assert.equal(out.counts.rateHits, undefined);
  assert.deepEqual(journeys(lib), [BOB]);
});
