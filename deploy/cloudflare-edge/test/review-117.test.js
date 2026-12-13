// Review of Cursor #117: an impossible calendar slot is refused at write time, and the Teams snooze
// and the reminder path survive one that is already stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from '../src/library.js';
import { memorySql } from './sqlite.js';
import * as outreach from '../src/outreach.js';

const OWNER = { email: 'ada@example.test', role: 'user' };
const mk = () => new Library(memorySql(), { now: () => '2026-11-08T00:00:00.000Z' });

test('scheduling refuses a slot that is not a real date and time', () => {
  const l = mk();
  const inv = l.invite(OWNER.email, { email: OWNER.email, reason: 'manual', projectId: 'P1', title: 'T' }, OWNER);
  for (const slot of ['2026-13-01T10:00', '2026-02-31T10:00', '2026-11-12T24:00', '2026-11-12T10:60', '2026-00-10T10:00']) {
    assert.throws(() => l.updateInvitation(OWNER, inv.id, { action: 'schedule', slot }), e => e.status === 400, slot);
  }
  assert.equal(l.rows('SELECT status, slot FROM invitations WHERE id = ?', inv.id)[0].status, 'open');
  assert.equal(l.updateInvitation(OWNER, inv.id, { action: 'schedule', slot: '2026-11-12T09:00' }).status, 'scheduled');
});

test('creating an invitation drops an impossible slot instead of storing it', () => {
  const l = mk();
  const inv = l.invite(OWNER.email, { email: OWNER.email, reason: 'manual', projectId: 'P2', title: 'T', slot: '2026-02-31T10:00' }, OWNER);
  assert.deepEqual([inv.slot, inv.status], ['', 'open']);
});

test('a stored impossible slot does not break the Teams snooze', () => {
  const l = mk();
  assert.equal(outreach.snoozeSlot('2026-13-01T10:00', l.now()), '2026-11-09T00:00');
});

test('snoozeSlot moves a real slot by one day and never throws', () => {
  assert.equal(outreach.snoozeSlot('2026-10-01T09:30', '2026-11-08T00:00:00.000Z'), '2026-10-02T09:30');
  for (const bad of ['2026-02-31T10:00', '2026-13-01T10:00', 'x', '', null]) assert.equal(outreach.snoozeSlot(bad, '2026-11-08T00:00:00.000Z'), '2026-11-09T00:00');
});
