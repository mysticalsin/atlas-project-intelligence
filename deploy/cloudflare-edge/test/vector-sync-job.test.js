// ATL-104 + ATL-105: the Vectorize drain and backfill run as one more maintenance job on the LibraryStore alarm (`vector-sync`),
// so a tenant reaches `ready` without waiting for the daily cron. No network: the fake Vectorize from test/fake-vectorize.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { FakeVectorize } from './fake-vectorize.js';
import * as maintenance from '../src/maintenance.js';

const T1 = '11111111-1111-4111-8111-111111111111', DIMS = 4, T0 = Date.UTC(2026, 11, 9, 9, 0, 0);
const SYSTEM = { email: 'atlas-cron', role: 'system', tenant: T1, tenantEnforced: true };
const owner = { email: 'owner@mantu.com', role: 'user', tenant: T1, tenantEnforced: true };
const BUDGET = { rows: 50, ms: 200, gapMs: 1000 };
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
const vecOf = text => { let h = 2166136261; const out = []; for (let k = 0; k < DIMS; k++) { for (const c of String(text) + '|' + k) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } out.push((h % 2001) / 1000 - 1 || 0.001); } return out; };
const ref = title => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [`Story about ${title}: routing work for claims.`, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });

async function world(withVectors) {
  const clock = { ms: T0 };
  const fake = withVectors ? new FakeVectorize({ dimensions: DIMS, lagMs: 0, clock: () => clock.ms }) : null;
  const lib = new Library(memorySql(), { now: () => new Date(clock.ms).toISOString(), auditKey: 'vector-sync-key', complete: async () => REVIEW, embed: async t => vecOf(t), vectors: fake, vectorDimensions: DIMS });
  for (let i = 0; i < 6; i++) { clock.ms += 10000; const s = await lib.upsert(owner, { localId: 'v' + i, reference: ref('Vector story ' + i) }); await lib.index(s.id); }
  return { lib, fake, clock };
}
const quiet = async fn => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

test('vector-sync is a maintenance job and the alarm brings a tenant to ready', async () => {
  assert.ok(maintenance.ORDER.includes('vector-sync'), 'vector-sync is in the job order');
  const { lib, fake, clock } = await world(true);
  assert.equal(lib.vectorStatus().tenants.every(t => t.ready), false, 'nothing pushed before the alarm');
  maintenance.ensureAll(lib, SYSTEM, { now: new Date(clock.ms).toISOString() });
  for (let i = 0; i < 20 && !lib.vectorStatus().tenants.every(t => t.ready); i++) {
    clock.ms += 20 * 60000;
    await quiet(() => maintenance.runDue(lib, { budget: BUDGET, now: clock.ms, env: {} }));
  }
  const st = lib.vectorStatus();
  assert.ok(st.tenants.length === 1 && st.tenants[0].ready, 'the tenant is ready after alarms alone');
  assert.equal(fake.store.size, 6, 'all six stories are in Vectorize');
  const job = maintenance.status(lib).find(j => j.name === 'vector-sync');
  assert.ok(job && job.runs >= 1 && !job.lastError, 'the job ran without error');
});

test('without a Vectorize binding the vector-sync job finishes at once, with no error', async () => {
  const { lib, clock } = await world(false);
  maintenance.ensureAll(lib, SYSTEM, { now: new Date(clock.ms).toISOString() });
  await quiet(() => maintenance.runDue(lib, { budget: BUDGET, now: clock.ms + 1000, env: {} }));
  const job = maintenance.status(lib).find(j => j.name === 'vector-sync');
  assert.ok(job && job.runs === 1 && !job.lastError, 'ran once, no error');
  assert.ok(Date.parse(job.nextAt) - (clock.ms + 1000) >= 10 * 60000, 'next run is the regular interval, not the retry gap');
});
