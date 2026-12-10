// ATL-112 restore drill, local and offline: real Library objects and the real admin routes over a FAKE storage that implements the documented
// Durable Object PITR API (test/fake-pitr-storage.js). No network, no Cloudflare account, no provider. It rehearses the same steps as the staging
// drill in docs/RESTORE_RUNBOOK.md and exits 0 only when every check holds:
//   two tenants and the global object, a recovery point, a "bad import" into tenant A, dry run, refused restore (switch off), real restore,
//   other objects untouched, chain verifies, the witness that is ahead is reported, the rewind is recorded, the witness is explained.
//   node dev/restore-drill.mjs
import { libraryRoutes } from '../src/library-routes.js';
import { FakeObject, FakeAbort } from '../test/fake-pitr-storage.js';
import { createHash } from 'node:crypto';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111', KEY = 'local-restore-drill-key', HOUR = 36e5;
const REASON = 'drill: roll back a bad import';
const objects = new Map(), secLines = [];
const objFor = name => { if (!objects.has(name)) objects.set(name, new FakeObject(KEY)); return objects.get(name); };
let enabled = false;
// The object's own env carries the LIBRARY binding: the restore route reaches the registry object (the restore ledger, which a restore never rewinds) through it.
const LIBRARY = { idFromName: n => n, get: name => ({ fetch: r => { const o = objFor(name); return libraryRoutes(r, o.lib, { env: envNow(), storage: o.storage, abort: () => o.storage.abort(), log: line => secLines.push(JSON.parse(line)) }); } }) };
const envNow = () => ({ ORIGIN: 'https://atlas.local', CSRF_SECRET: 'local', LOG_SALT: KEY, LIBRARY_ROUTING: 'tenant', LIBRARY, ...(enabled ? { ATLAS_RESTORE_ENABLED: '1' } : {}) });
const story = title => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [`Story ${title}: routing work for claims.`, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });

// The Worker's job, in one place: the object is chosen from the VERIFIED tenant, never from the request.
async function call(tenant, path, body, method = 'POST') {
  const o = objFor('tenant:' + tenant);
  const req = new Request('https://atlas.internal/api/library' + path, { method, body: method === 'GET' ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-atlas-user': 'admin@mantu.example', 'x-atlas-role': 'admin', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '1' } });
  try { const res = await libraryRoutes(req, o.lib, { env: envNow(), storage: o.storage, abort: () => o.storage.abort(), log: line => secLines.push(JSON.parse(line)) }); return { status: res.status, body: await res.json() }; }
  catch (e) { if (e instanceof FakeAbort) return { status: 'restarted', body: null }; throw e; }
}
const save = async (tenant, title) => objFor('tenant:' + tenant).lib.upsert({ email: 'owner@' + tenant.slice(0, 4) + '.example', role: 'user', tenant, tenantEnforced: true }, { localId: title, reference: story(title) });
const hashOf = o => createHash('sha256').update(JSON.stringify(o.storage.sql.exec('SELECT seq, hash FROM audit ORDER BY seq').toArray())).digest('hex').slice(0, 16);
const count = o => o.storage.sql.exec('SELECT COUNT(*) AS n FROM refs').toArray()[0].n;
const checks = [];
const check = (name, ok, detail = '') => { checks.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };

for (const t of [A, B]) { objFor('tenant:' + t).lib; }
objFor('global').lib;
await save(A, 'Story one'); await save(A, 'Story two'); await save(B, 'Contoso one');
const a = objFor('tenant:' + A), b = objFor('tenant:' + B), g = objFor('global');
const p1 = a.storage.mark(Date.now() - HOUR); b.storage.mark(Date.now() - HOUR);
await save(A, 'Bad import one'); await save(A, 'Bad import two');
const before = { a: count(a), b: count(b), bHash: hashOf(b), gHash: hashOf(g) };
const witnessAt = Date.now() - 1000, nBefore = a.lib.chainStatus().n, headBefore = a.storage.sql.exec('SELECT head FROM audit_checkpoint WHERE id = 1').toArray()[0].head.slice(0, 32);
console.log(`tenant A: ${before.a} stories, chain n=${nBefore}, head ${headBefore.slice(0, 16)}; the nightly witness {n:${nBefore}, head:${headBefore.slice(0, 16)}...} is already in the log`);

const at = new Date(Date.now() - HOUR / 2).toISOString();
const dry = await call(A, '/admin/restore/dry-run', { at });
check('dry run returns the recovery point', dry.status === 200 && dry.body.bookmark === p1, dry.body?.bookmark);
check('dry run changed nothing', count(a) === before.a && a.storage.pendingRestore === null);
const off = await call(A, '/admin/restore', { at, confirmBookmark: dry.body.bookmark, reason: REASON });
check('real restore refused while ATLAS_RESTORE_ENABLED is off', off.status === 409 && off.body.code === 'RESTORE_DISABLED' && a.storage.pendingRestore === null);
enabled = true;
const noConfirm = await call(A, '/admin/restore', { at, reason: REASON });
check('real restore refused without the confirmation', noConfirm.status === 400 && noConfirm.body.code === 'CONFIRMATION_REQUIRED');
const done = await call(A, '/admin/restore', { at, confirmBookmark: dry.body.bookmark, reason: REASON });
// (the fake's abort is a throw that the route's catch-all turns into a 500; the platform's ctx.abort() fails the request in its own way)
check('real restore restarted the object', a.storage.generation === 1 && a.storage.calls.at(-1) === 'abort', 'request status ' + done.status);
const lines = secLines.filter(l => l.event === 'audit_restore').map(l => l.reason);
check('RESTORE_REQUESTED and RESTORE_ARMED were logged first', lines.includes('RESTORE_REQUESTED') && lines.indexOf('RESTORE_REQUESTED') < lines.indexOf('RESTORE_ARMED'), lines.join(','));
const undo = secLines.find(l => l.reason === 'RESTORE_ARMED')?.undo;
check('the bookmark that undoes the restore was logged', /^[0-9a-f-]{8,}$/.test(undo || ''), undo);
check('tenant A is back at the recovery point', count(a) === 2, `${count(a)} stories`);
check('tenant B and global are untouched', count(b) === before.b && hashOf(b) === before.bHash && hashOf(g) === before.gHash);
const verdict = a.lib.dailyChain({ slice: 1000, maxSlices: 1 });
check('the chain verifies after the restore', verdict.ok === true, `n=${verdict.checked} (was ${nBefore})`);
const w1 = await call(A, '/admin/restore/witnesses', { witnesses: [{ n: nBefore, head: headBefore, at: witnessAt }] });
check('the witness that is ahead is reported, not accepted silently', w1.body.reconciled === false && w1.body.results[0].status === 'UNEXPLAINED', w1.body.results[0].status);
const rec = await call(A, '/admin/restore/reconcile', { reason: REASON, undo, from: { n: nBefore, head: headBefore } });
check('the rewind is recorded in the chain', rec.status === 200 && rec.body.reconciled === true, `from n=${rec.body.fromN} to n=${rec.body.toN}`);
check('the chain still verifies with the rewind row', a.lib.dailyChain({ slice: 1000, maxSlices: 1 }).ok === true);
const w2 = await call(A, '/admin/restore/witnesses', { witnesses: [{ n: nBefore, head: headBefore, at: witnessAt }] });
check('the old witness is now explained by the rewind record', w2.body.reconciled === true && w2.body.results[0].status === 'REWOUND_EXPLAINED', w2.body.results[0].status);
const again = await call(A, '/admin/restore/reconcile', { reason: REASON, undo, from: { n: nBefore, head: headBefore } });
check('the same rewind cannot be recorded twice', again.status === 409 && again.body.code === 'ALREADY_RECORDED');

const failed = checks.filter(ok => !ok).length;
console.log(failed ? `\nDRILL FAILED: ${failed} of ${checks.length} checks` : `\nDRILL OK: ${checks.length} of ${checks.length} checks (fake PITR storage; nothing here proves the platform's own restore)`);
process.exit(failed ? 1 : 0);
