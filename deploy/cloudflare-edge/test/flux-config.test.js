// ATL-73 step 2: flux-en is a sandbox draft setting. Publishing it is refused with a clear message; a draft still validates with the warning.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, DEFAULT_V0 } from '../src/interaction.js';

const flux = () => { const c = JSON.parse(JSON.stringify(DEFAULT_V0)); c.turnEngine = 'flux-en'; return c; };

test('publishing refuses turnEngine flux-en and names why', () => {
  const r = validate(flux(), { forPublish: true, publishing: true });
  const e = r.errors.find(x => x.path === 'turnEngine');
  assert.ok(e, 'an error on turnEngine');
  assert.match(e.msg, /sandbox only until the ATL-61 numbers decide production/);
});

test('a draft with flux-en validates: no error, the existing warning stays', () => {
  const r = validate(flux());
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some(w => w.path === 'turnEngine' && /English only/.test(w.msg)));
});

test('classic publishes as before', () => {
  assert.deepEqual(validate(DEFAULT_V0, { forPublish: true }).errors, []);
});

test('review 4: the runtime check (forPublish without publishing) accepts a stored flux-en config with a warning; only the publish act refuses it', () => {
  const r = validate(flux(), { forPublish: true });
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some(w => w.path === 'turnEngine'));
});
