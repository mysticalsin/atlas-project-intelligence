// ATL-15: ATLAS_EGRESS_OFF is a kill switch, so an operator sees it the way they see the others: by name, never by value, in the
// once-per-isolate flag_state line and in securityFlags (the admin readiness view).
import test from 'node:test';
import assert from 'node:assert/strict';
import { activeSwitches, securityFlags, egressOffNames } from '../src/kill-switches.js';
import { announceFlags, resetAnnounced } from '../src/security-log.js';

test('ATLAS_EGRESS_OFF is listed by name when it names a target, and not when it is empty', () => {
  assert.deepEqual(activeSwitches({ ATLAS_EGRESS_OFF: '' }), []);
  assert.deepEqual(activeSwitches({ ATLAS_EGRESS_OFF: ' , ' }), []);
  assert.deepEqual(activeSwitches({ ATLAS_EGRESS_OFF: 'teams,crm' }), ['ATLAS_EGRESS_OFF']);
  assert.deepEqual(securityFlags({ ATLAS_AI_OFF: '1', ATLAS_EGRESS_OFF: 'teams' }), ['ATLAS_AI_OFF', 'ATLAS_EGRESS_OFF']);
  assert.ok(!JSON.stringify(securityFlags({ ATLAS_EGRESS_OFF: 'secret-target-name' })).includes('secret-target-name'), 'a name, never the value');
  assert.deepEqual([...egressOffNames({ ATLAS_EGRESS_OFF: ' Teams, CRM ,,' })], ['teams', 'crm']);
});

test('the flag_state line keeps the EGRESS_OFF bucket', async () => {
  resetAnnounced();
  const lines = [];
  await announceFlags({}, ['ATLAS_AI_OFF', 'ATLAS_EGRESS_OFF'], l => lines.push(typeof l === 'string' ? l : JSON.stringify(l)));
  resetAnnounced();
  assert.equal(lines.length, 1); assert.match(lines[0], /AI_OFF-EGRESS_OFF/);
});
