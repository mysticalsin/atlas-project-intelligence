// ATL-76: the Durable Object's replacement of a person's live interview is serialised: the newest connect wins, an older one that is
// still waiting is refused, and two connects can never both install a session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionSlot } from '../src/session-slot.js';

const delay = ms => new Promise(r => setTimeout(r, ms));
const fake = (name, { failMs = 0 } = {}) => ({ name, alive: true, fails: 0, async fail() { this.fails++; await delay(failMs); this.alive = false; } });

test('two connects during the old session\'s failing: exactly one new session is installed, the older one is refused', async () => {
  const slot = new SessionSlot(), old = fake('old', { failMs: 20 }); slot.session = old;
  const made = [], make = name => () => { const s = fake(name); made.push(s); return s; };
  const [a, b] = await Promise.all([slot.install(make('a'), 'x'), slot.install(make('b'), 'x')]);
  assert.equal(a, null, 'the older pending connect is refused');
  assert.equal(b?.name, 'b'); assert.equal(slot.session, b);
  assert.deepEqual(made.map(s => s.name), ['b'], 'the refused connect never built a session');
  assert.equal(old.fails, 1); assert.equal(old.alive, false);
  assert.equal([old, ...made].filter(s => s.alive).length, 1, 'exactly one live session');
});

test('three concurrent connects: only the newest installs', async () => {
  const slot = new SessionSlot(); slot.session = fake('old', { failMs: 10 });
  const built = [], make = name => () => { const s = fake(name); built.push(name); return s; };
  const out = await Promise.all(['a', 'b', 'c'].map(n => slot.install(make(n), 'x')));
  assert.deepEqual(out.map(s => s?.name ?? null), [null, null, 'c']); assert.deepEqual(built, ['c']);
});

test('a connect with no live session installs at once; a finished one is not failed again; a closing one is left to finish', async () => {
  const slot = new SessionSlot();
  const first = await slot.install(() => fake('a'), 'x'); assert.equal(first.name, 'a');
  first.alive = false; // finished or closing: not alive
  const second = await slot.install(() => fake('b'), 'x');
  assert.equal(second.name, 'b'); assert.equal(first.fails, 0, 'a session that is not alive is never failed');
  const third = await slot.install(() => fake('c'), 'x');
  assert.equal(third.name, 'c'); assert.equal(second.fails, 1); assert.equal(second.alive, false);
});

test('a failing old session does not block the next connect', async () => {
  const slot = new SessionSlot(); slot.session = { alive: true, fail: async () => { throw new Error('boom'); } };
  assert.equal((await slot.install(() => fake('n'), 'x')).name, 'n');
});
