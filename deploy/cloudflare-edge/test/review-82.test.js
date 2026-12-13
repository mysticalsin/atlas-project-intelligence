// Review of Cursor #82: a lone carriage return in an .ics text value must not start a new content line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';

const ORIGIN = 'https://atlas.example';
const who = (email, role = 'user') => ({ email, mail: email, role });
const REV = who('rev@mantu.com', 'reviewer'), SYS = { email: 'pm-system', mail: '', role: 'system' };

test('an .ics SUMMARY escapes CRLF, LF and a lone CR', async () => {
  const sql = memorySql(); let n = 0;
  const l = new Library(sql, { now: () => '2026-09-29T08:00:00.000Z', newId: () => (++n).toString(16).padStart(32, '0') });
  const call = async (u, method, path, body) => {
    const r = await libraryRoutes(new Request(ORIGIN + '/api/library/' + path, { method, headers: { 'x-atlas-user': u.email, 'x-atlas-role': u.role, 'x-atlas-email': u.mail, 'Content-Type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined }), l, { env: { ORIGIN, ATLAS_TENANT_ISOLATION: 'local-synthetic' } });
    return { status: r.status, body: await r.json() };
  };
  await call(SYS, 'POST', 'trigger', { email: 'alex@mantu.com', reason: 'project_end', projectId: 'PRJ-9', title: 'Claims triage', slot: '2026-10-01T09:30' });
  const email = (await call(REV, 'GET', 'outreach?status=pending_approval')).body.items.find(i => i.channel === 'email_draft');
  const row = l.rows('SELECT payload FROM outreach WHERE id = ?', email.id)[0];
  for (const [subject, want] of [['one\rtwo', 'one\\ntwo'], ['one\r\ntwo', 'one\\ntwo'], ['one\ntwo', 'one\\ntwo']]) {
    sqlOf(l).exec('UPDATE outreach SET payload = ? WHERE id = ?', JSON.stringify({ ...JSON.parse(row.payload), subject }), email.id);
    const a = await call(REV, 'POST', 'outreach/' + email.id, { action: 'approve' });
    const lines = a.body.draft.ics.split('\r\n');
    assert.ok(lines.includes('SUMMARY:' + want), JSON.stringify(subject) + ' -> ' + lines.find(x => x.startsWith('SUMMARY')));
    assert.ok(lines.every(x => !/[\r\n]/.test(x)));
    assert.ok(!a.body.draft.ics.replace(/\r\n/g, '').includes('\r'), 'no stray CR');
  }
});
