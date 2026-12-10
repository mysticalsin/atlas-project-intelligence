// ATL-104: an in-memory stand-in for the Cloudflare Vectorize Workers binding. Test and dev only: nothing here is deployed,
// nothing touches a network, and it creates no Cloudflare resource.
// It implements the methods the product uses (upsert, query, queryById, getByIds, deleteByIds, describe) and enforces the
// documented limits so a test fails for the same reasons production would (limits as of Cloudflare docs, 2026-12-09):
//   dimensions <= 1536 float32; vector id <= 64 bytes; namespace <= 64 bytes; metadata <= 10 KiB per vector;
//   upsert batch <= 1000 from a Worker; topK <= 100 without values or metadata, <= 50 with returnMetadata 'all' or returnValues.
// Namespace filtering is applied BEFORE scoring, as Vectorize does, so a query without a namespace sees only the default
// (empty) namespace and a query with one sees only that one.
// Eventual consistency: `lagMs` (with an injected `clock`) holds every write back until it is that old. `settle()` makes
// everything visible at once. `lagMs` 0 is immediate.
// Test hooks: `poison` (extra matches appended to every query, for the cross-tenant test), `failNext(n, what)` (the next n
// calls of a method throw), and `calls` (every call, for assertions).
const enc = new TextEncoder();
const bytes = s => enc.encode(String(s)).length;

function cosine(a, b) {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x && y ? d / Math.sqrt(x * y) : 0;
}
function matches(meta, filter) {
  for (const [key, want] of Object.entries(filter || {})) {
    const have = meta?.[key];
    if (want && typeof want === 'object' && !Array.isArray(want)) {
      for (const [op, v] of Object.entries(want)) {
        if (op === '$eq' && have !== v) return false;
        else if (op === '$ne' && have === v) return false;
        else if (op === '$in' && !v.includes(have)) return false;
        else if (op === '$nin' && v.includes(have)) return false;
        else if (!['$eq', '$ne', '$in', '$nin'].includes(op)) throw new Error('fake Vectorize: unsupported filter operator ' + op);
      }
    } else if (have !== want) return false;
  }
  return true;
}

export class FakeVectorize {
  constructor({ dimensions = 1024, lagMs = 0, clock = () => Date.now() } = {}) {
    this.dimensions = dimensions;
    this.lagMs = lagMs;
    this.clock = clock;
    this.store = new Map(); // id -> { id, namespace, values, metadata }  (visible)
    this.held = [];         // [{ at, op: 'upsert'|'delete', ... }] writes not yet queryable
    this.calls = [];
    this.poison = [];       // matches appended to every query result
    this.failures = new Map();
    this.mutations = 0;
    this.queryMs = 0;
  }
  failNext(n = 1, method = 'upsert', error = new Error('fake Vectorize: injected failure')) { this.failures.set(method, { n, error }); }
  #maybeFail(method) {
    const f = this.failures.get(method);
    if (f && f.n > 0) { f.n--; throw f.error; }
  }
  #release() {
    const now = this.clock();
    const keep = [];
    for (const w of this.held) {
      if (now - w.at < this.lagMs) { keep.push(w); continue; }
      if (w.op === 'upsert') this.store.set(w.vector.id, w.vector);
      else this.store.delete(w.id);
    }
    this.held = keep;
  }
  settle() { const lag = this.lagMs; this.lagMs = 0; this.#release(); this.lagMs = lag; }
  // Everything written so far, including writes that are not queryable yet (for assertions).
  allIds(namespace) {
    const live = new Map(this.store);
    for (const w of this.held) { if (w.op === 'upsert') live.set(w.vector.id, w.vector); else live.delete(w.id); }
    return [...live.values()].filter(v => namespace === undefined || v.namespace === namespace).map(v => v.id).sort();
  }
  namespaces() { return [...new Set([...this.store.values(), ...this.held.filter(w => w.op === 'upsert').map(w => w.vector)].map(v => v.namespace))].sort(); }

  async describe() { return { dimensions: this.dimensions, metric: 'cosine', vectorCount: this.store.size }; }

  async upsert(vectors) {
    this.calls.push({ method: 'upsert', n: Array.isArray(vectors) ? vectors.length : -1, namespaces: [...new Set((vectors || []).map(v => v.namespace || ''))] });
    this.#maybeFail('upsert');
    if (!Array.isArray(vectors) || !vectors.length) throw new Error('fake Vectorize: upsert needs a non-empty array');
    if (vectors.length > 1000) throw new Error('fake Vectorize: upsert batch is over 1000');
    const staged = [];
    for (const v of vectors) {
      if (typeof v.id !== 'string' || !v.id || bytes(v.id) > 64) throw new Error('fake Vectorize: vector id must be 1 to 64 bytes');
      const namespace = v.namespace == null ? '' : String(v.namespace);
      if (bytes(namespace) > 64) throw new Error('fake Vectorize: namespace is over 64 bytes');
      const values = Array.from(v.values || []);
      if (values.length !== this.dimensions) throw new Error(`fake Vectorize: expected ${this.dimensions} dimensions, got ${values.length}`);
      if (values.length > 1536) throw new Error('fake Vectorize: dimensions over 1536');
      if (!values.every(Number.isFinite)) throw new Error('fake Vectorize: values must be finite numbers');
      const metadata = v.metadata == null ? undefined : structuredClone(v.metadata);
      if (metadata !== undefined && bytes(JSON.stringify(metadata)) > 10 * 1024) throw new Error('fake Vectorize: metadata is over 10 KiB');
      staged.push({ id: v.id, namespace, values: Float32Array.from(values), metadata });
    }
    const at = this.clock();
    for (const vector of staged) this.held.push({ at, op: 'upsert', vector });
    this.#release();
    this.mutations++;
    return { mutationId: 'm' + this.mutations, count: staged.length, ids: staged.map(v => v.id) };
  }
  async deleteByIds(ids) {
    this.calls.push({ method: 'deleteByIds', n: Array.isArray(ids) ? ids.length : -1 });
    this.#maybeFail('deleteByIds');
    if (!Array.isArray(ids)) throw new Error('fake Vectorize: deleteByIds needs an array');
    const at = this.clock();
    for (const id of ids) this.held.push({ at, op: 'delete', id: String(id) });
    this.#release();
    this.mutations++;
    return { mutationId: 'm' + this.mutations, count: ids.length, ids: ids.map(String) };
  }
  async getByIds(ids) {
    this.calls.push({ method: 'getByIds', n: ids.length });
    this.#release();
    return ids.map(id => this.store.get(String(id))).filter(Boolean).map(v => ({ id: v.id, namespace: v.namespace, values: Array.from(v.values), metadata: v.metadata }));
  }
  async query(vector, { topK = 5, namespace, filter, returnValues = false, returnMetadata = 'none' } = {}) {
    const t0 = performance.now();
    this.calls.push({ method: 'query', topK, namespace, filter, returnMetadata, returnValues });
    this.#maybeFail('query');
    const wide = returnValues || returnMetadata === 'all' || returnMetadata === true;
    if (!Number.isInteger(topK) || topK < 1 || topK > (wide ? 50 : 100)) throw new Error(`fake Vectorize: topK ${topK} is over the limit (${wide ? 50 : 100})`);
    const q = Array.from(vector || []);
    if (q.length !== this.dimensions) throw new Error(`fake Vectorize: query has ${q.length} dimensions, index has ${this.dimensions}`);
    this.#release();
    const ns = namespace == null ? '' : String(namespace);
    const scored = [];
    for (const v of this.store.values()) {
      if (v.namespace !== ns || !matches(v.metadata, filter)) continue; // the namespace is cut BEFORE scoring
      scored.push({ v, score: cosine(q, v.values) });
    }
    scored.sort((a, b) => b.score - a.score || (a.v.id < b.v.id ? -1 : 1));
    const out = scored.slice(0, topK).map(({ v, score }) => ({ id: v.id, score, ...(returnMetadata !== 'none' && returnMetadata !== false ? { metadata: v.metadata } : {}), ...(returnValues ? { values: Array.from(v.values) } : {}) }));
    for (const p of this.poison) out.push(structuredClone(p));
    this.queryMs += performance.now() - t0; // brute force in JavaScript: not Vectorize latency
    return { count: out.length, matches: out };
  }
  async queryById(id, options = {}) {
    const hit = this.store.get(String(id));
    if (!hit) return { count: 0, matches: [] };
    return this.query(Array.from(hit.values), { ...options, namespace: options.namespace ?? hit.namespace });
  }
}
