// A rating field name is schema. A masked client name that only matches that
// name must still be scored. Synthetic names only. No provider is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { guard, ratingInput } from '../src/rating.js';
import { Library } from '../src/library.js';
import { memorySql } from './sqlite.js';

const ANSWERS = [
  'The client had a slow queue before the change and missed the cutoff.',
  'I rebuilt the routing step myself.',
  'We kept a manual fallback after comparing two designs.',
  'The queue was shorter on the team dashboard.',
  'Dashboard export v1 from the operations report.',
  'Similar desks with a named owner and a written handover.',
];

function record(name) {
  return {
    title: 'Queue rewrite',
    sector: 'Insurance',
    client: { name, location: 'Lyon', contact: 'Ops' },
    consultant: { name: 'Ada Quinn', role: 'Consultant' },
    answers: ANSWERS,
    details: { projectId: 'PRJ-7', serviceLines: ['Claims'] },
    sources: [],
  };
}

function valuesOf(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) valuesOf(item, out);
  return out;
}

// A real in-memory library: ratingInput reads stored names (backfillNames), which a bare stub does not have.
const lib = new Library(memorySql(), { now: () => '2026-11-12T00:00:00.000Z', auditKey: 'synthetic-log-salt' });

test('a client name that only matches a rating field does not block the guard', () => {
  for (const name of ['Lines', 'Title', 'Approach', 'Story']) {
    const input = ratingInput(lib, record(name));
    const body = JSON.stringify(input.state.reference);
    const values = valuesOf(input.state.reference).join('\n').toLowerCase();
    assert.equal(values.includes(name.toLowerCase()), false, name);
    assert.match(body, /"service_lines"/);
    assert.equal(guard(body, input.terms), true, name);
  }
});

test('a client name left in a rating value still blocks the guard', () => {
  const body = JSON.stringify({ title: 'Queue rewrite', story: { context: 'Lines kept the old queue.' } });
  assert.throws(() => guard(body, ['Lines']), (error) => error.code === 'guard');
});

test('a stoplist word left in a story value still blocks the guard', () => {
  const body = JSON.stringify({ service_lines: ['Claims'], story: { context: 'Similar service desks.' } });
  assert.throws(() => guard(body, ['Service']), (error) => error.code === 'guard');
});

// The guard no longer scans keys. That is safe only while every key ratingInput sends is fixed schema: a record whose
// own data carries odd keys must not add a key to the reference.
test('every key in the rating reference is fixed schema, whatever keys the record carries', () => {
  const keysOf = (value, out = new Set()) => {
    if (Array.isArray(value)) value.forEach(item => keysOf(item, out));
    else if (value && typeof value === 'object') for (const [k, x] of Object.entries(value)) { out.add(k); keysOf(x, out); }
    return out;
  };
  const plain = keysOf(ratingInput(lib, record('Zebracorp')).state.reference);
  const odd = record('Zebracorp');
  odd.details = { ...odd.details, Zebracorp: 'x', serviceLines: ['Claims'] };
  odd.answers = [...ANSWERS, 'extra'];
  odd.Zebracorp = { Zebracorp: 'x' };
  assert.deepEqual([...keysOf(ratingInput(lib, odd).state.reference)].sort(), [...plain].sort());
  assert.equal(plain.has('Zebracorp'), false);
});
