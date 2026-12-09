// Tiny property-test helper (no dependency, no shrinking). A seeded PRNG (mulberry32), a few generators, and forAll(): N cases from a
// fixed seed. On a failure the error message carries the seed, the case number and the failing input, so the run can be replayed:
// case i of a property uses the case seed (seed + i * 0x9e3779b1), and forAll(..., { seed, only: i }) reruns just that case.
// This file is a copy of tests/prop.js; keep the two in step.
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = {
    seed, next,
    float: (lo = 0, hi = 1) => lo + next() * (hi - lo),
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), // inclusive
    bool: (p = 0.5) => next() < p,
    pick: list => list[Math.floor(next() * list.length)],
    weighted: pairs => { // [[weight, value], ...]
      const total = pairs.reduce((n, [w]) => n + w, 0); let x = next() * total;
      for (const [w, v] of pairs) { if ((x -= w) < 0) return v; }
      return pairs[pairs.length - 1][1];
    },
    shuffle: list => { const a2 = [...list]; for (let i = a2.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [a2[i], a2[j]] = [a2[j], a2[i]]; } return a2; },
    array: (gen, lo, hi) => Array.from({ length: r.int(lo, hi) }, () => gen(r)),
    string: (alphabet, lo, hi) => { const cs = Array.from(alphabet); return Array.from({ length: r.int(lo, hi) }, () => r.pick(cs)).join(''); },
    // Any code point except lone surrogates, skewed to the awkward ones (controls, zero-width, direction marks, astral, combining).
    unicode: (lo, hi) => Array.from({ length: r.int(lo, hi) }, () => String.fromCodePoint(r.weighted([
      [3, () => r.int(0, 0x7f)], [2, () => r.int(0x80, 0x7ff)], [2, () => r.int(0x800, 0xd7ff)], [2, () => r.int(0xe000, 0xfffd)],
      [2, () => r.int(0x10000, 0x10ffff)], [2, () => r.pick([0x200b, 0x200e, 0x202e, 0x2028, 0xfeff, 0x0301, 0x00a0, 0x0085, 0x3f, 0x40])],
    ])())).join(''),
  };
  return r;
}

const show = v => {
  try {
    return JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) + 'n' : x instanceof Uint8Array ? 'u8[' + [...x.subarray(0, 64)].join(',') + (x.length > 64 ? ',...' : '') + ']' : x), 1).slice(0, 4000);
  } catch { return String(v); }
};

// forAll(name, gen, check, { seed, runs, only }): gen(r) makes an input from the case's PRNG, check(input, r) throws (or rejects) when
// the property is broken. Returns the number of cases run.
export async function forAll(name, gen, check, { seed = 1, runs = 200, only = null } = {}) {
  let n = 0;
  for (let i = 0; i < runs; i++) {
    if (only !== null && i !== only) continue;
    const caseSeed = (seed + Math.imul(i, 0x9e3779b1)) >>> 0, r = rng(caseSeed);
    let input;
    try { input = gen(r); } catch (e) { throw new Error(`property "${name}": generator threw (seed ${seed}, case ${i}): ${e?.stack || e}`); }
    try { await check(input, r); }
    catch (e) {
      const err = new Error(`property "${name}" failed: seed ${seed}, case ${i} (case seed ${caseSeed}), after ${n} passing cases\nfailing input: ${show(input)}\n${e?.message || e}`);
      err.cause = e; err.seed = seed; err.caseIndex = i; err.input = input;
      throw err;
    }
    n++;
  }
  console.log(`# property "${name}": ${n} cases, seed ${seed}`);
  return n;
}
