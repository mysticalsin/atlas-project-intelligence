// Property tests (seeded, no dependency) for security-log errorReason / errorFingerprint (6b67def): they never throw for any thrown
// value, the fingerprint is 8 hex characters, the message text never reaches the fingerprint, the reason is on the allowlist.
import test from 'node:test';
import assert from 'node:assert/strict';
import { errorReason, errorFingerprint } from '../src/security-log.js';
import { forAll } from './prop.js';

const NAMES = ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'DOMException', 'AbortError', 'TimeoutError', 'RatingError'];
const ALLOWED = new Set(['UNCAUGHT:UNKNOWN', 'UNCAUGHT:OTHER', ...NAMES.map(n => 'UNCAUGHT:' + n.toUpperCase())]);
const FRAMES = ['    at handle (file:///srv/app/src/worker.js:120:15)', '    at async Object.fetch (/build/src/app.js:88:3)', '    at /build/src/x.js:7:1', '    at new Foo (/src/foo.js:1:2)', '    at <anonymous>'];

const hostile = r => r.weighted([
  [3, () => null], [1, () => undefined], [2, () => r.unicode(0, 40)], [1, () => r.int(-5, 1e9)], [1, () => r.bool()], [1, () => Symbol('s')], [1, () => 10n],
  [2, () => ({})], [2, () => ({ name: r.unicode(0, 12), message: r.unicode(0, 50), stack: r.unicode(0, 400) })],
  [2, () => ({ name: r.pick(NAMES), message: r.unicode(0, 30), stack: r.pick(NAMES) + ': x\n' + r.array(rr => rr.pick(FRAMES), 0, 20).join('\n') })],
  [2, () => ({ get name() { throw new Error('boom name'); }, message: 'm', stack: 's' })],
  [2, () => ({ name: 'Error', get message() { throw new Error('boom message'); }, stack: 's' })],
  [2, () => ({ name: 'Error', message: 'm', get stack() { throw new Error('boom stack'); } })],
  [1, () => new Proxy({}, { get() { throw new Error('boom proxy'); }, has() { throw new Error('boom has'); } })],
  [1, () => ({ name: { toString() { throw new Error('boom toString'); } }, message: { toString() { throw new Error('boom msg toString'); } }, stack: 7 })],
  [1, () => ({ name: 'Error', message: 'x'.repeat(r.int(1e5, 3e5)), stack: 'Error: x\n' + FRAMES[0] })],
  [1, () => ({ name: 'Error', message: '', stack: ('    at a (b.js:1:1)\n').repeat(r.int(2000, 20000)) })],
  [1, () => ({ name: 'Error', message: '', stack: ' '.repeat(r.int(1e5, 5e5)) + 'at x (y.js:1:1)' })],
  [1, () => Object.create(null)],
  [1, () => [r.unicode(0, 5)]],
  [1, () => () => 1],
  [1, () => Object.assign(new Error(r.unicode(0, 60)), { name: r.unicode(0, 10) })],
  [1, () => new Error(r.unicode(0, 60), { cause: r.unicode(0, 9) })],
])();

test('property: errorReason and errorFingerprint never throw for any thrown value; fingerprint is 8 hex; reason is on the allowlist', async () => {
  await forAll('security-log never throws', hostile, e => {
    let reason, fp;
    assert.doesNotThrow(() => { reason = errorReason(e); }, 'errorReason threw');
    assert.doesNotThrow(() => { fp = errorFingerprint(e); }, 'errorFingerprint threw');
    assert.match(fp, /^[0-9a-f]{8}$/);
    assert.ok(ALLOWED.has(reason), 'reason not on the allowlist: ' + reason);
  }, { seed: 6001, runs: 400 });
});

// One call site, so every Error built here has the same frames whatever its message.
const make = (message, name = 'Error') => { const e = new Error(message); e.name = name; return e; };

test('property: the same stack with different messages gives the same fingerprint (the message never reaches it)', async () => {
  await forAll('security-log fp ignores message (real Errors)', r => ({ a: r.unicode(0, 80), b: r.unicode(0, 80), name: r.pick(NAMES) }), ({ a, b, name }) => {
    const ea = make(a, name), eb = make(b, name);
    assert.equal(errorFingerprint(ea), errorFingerprint(eb));
  }, { seed: 6002, runs: 300 });
});

test('property: constructed stacks whose header carries the message and whose frames are fixed give one fingerprint per frame list', async () => {
  const lineBreaks = r => r.weighted([[3, () => ''], [1, () => '\n'], [1, () => '\n    at evil (/etc/passwd:1:1)\n'], [1, () => '\r\n  at x (y.js:2:2)']])();
  await forAll('security-log fp ignores message (constructed)', r => ({
    frames: r.array(rr => rr.pick(FRAMES), 0, 14), name: r.pick(NAMES),
    a: r.unicode(0, 40) + lineBreaks(r) + r.unicode(0, 20), b: r.unicode(0, 40) + lineBreaks(r) + r.unicode(0, 20),
  }), ({ frames, name, a, b }) => {
    const mk = m => ({ name, message: m, stack: (m ? name + ': ' + m : name) + '\n' + frames.join('\n') });
    assert.equal(errorFingerprint(mk(a)), errorFingerprint(mk(b)));
    assert.equal(errorFingerprint(mk(a)), errorFingerprint(mk(a)), 'deterministic');
  }, { seed: 6003, runs: 300 });
});

// Same stack string, different `message` field. The header slice only happens when the message still matches the stack's own header,
// so a header whose message held frame-looking lines ("\n    at x (f.js:1:1)") contributes frames when the message field differs
// (a message rewritten after the Error was built). Real V8 Errors format the stack lazily on first read, so this needs a constructed
// stack to show. The minimal counterexample is in the todo text.
test('property: one stack string with different message fields gives the same fingerprint', {
  todo: 'BUG: errorFingerprint({name:"Error", message:"zzz", stack:"Error: abc\\n    at evil (/etc/passwd:1:1)\\nx\\n    at f (a.js:1:1)"}) differs from the same stack with message "abc\\n    at evil (/etc/passwd:1:1)\\nx": frames from the stack header leak in when the message field is not the header text',
}, async () => {
  const lineBreaks = r => r.weighted([[3, () => ''], [1, () => '\n'], [1, () => '\n    at evil (/etc/passwd:1:1)\n']])();
  await forAll('security-log fp ignores a rewritten message', r => ({ original: r.unicode(0, 30) + lineBreaks(r) + r.unicode(0, 20), rewritten: r.unicode(0, 40), frames: r.array(rr => rr.pick(FRAMES), 1, 5) }), ({ original, rewritten, frames }) => {
    const stack = 'Error: ' + original + '\n' + frames.join('\n');
    assert.equal(errorFingerprint({ name: 'Error', message: rewritten, stack }), errorFingerprint({ name: 'Error', message: original, stack }));
  }, { seed: 6004, runs: 300 });
});

test('property: fingerprint changes with the frames (it is not a constant)', async () => {
  const seen = new Set();
  await forAll('security-log fp varies with frames', r => r.array(rr => rr.pick(FRAMES), 1, 8), frames => {
    seen.add(errorFingerprint({ name: 'Error', message: '', stack: 'Error\n' + frames.join('\n') }));
  }, { seed: 6005, runs: 200 });
  assert.ok(seen.size > 20, 'only ' + seen.size + ' distinct fingerprints');
});
