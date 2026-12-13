// In-memory stand-in for the Hindsight HTTP API used by local runs and browser tests (same paths and shapes as
// @vectorize-io/hindsight-client 0.10.1). Recall returns a stored sentence that shares two query words, or one
// word of the quoted project title. A measured outcome that only names the project stays in the private note.
export function fakeHindsight() {
  const banks = new Map(), bank = id => { if (!banks.has(id)) banks.set(id, new Map()); return banks.get(id); };
  const words = t => new Set(String(t).toLowerCase().match(/[a-z0-9]{4,}/g) || []);
  // Common words in a title ("with", "from") say nothing about the project, so they never match on their own.
  const COMMON = new Set(['with', 'from', 'this', 'that', 'these', 'those', 'into', 'over', 'under', 'about', 'after', 'before', 'their', 'there', 'them', 'they', 'were', 'have', 'been', 'what', 'when', 'which', 'while', 'than', 'then', 'also', 'more', 'most', 'some', 'team', 'project']);
  return async (url, init = {}) => {
    if ((init.headers?.Authorization || '') !== 'Bearer local-hindsight-key') return new Response('{}', { status: 401 });
    const u = new URL(url), m = u.pathname.match(/^\/v1\/default\/banks\/([^/]+)(\/.*)?$/), body = init.body ? JSON.parse(init.body) : {};
    if (!m) return new Response('{}', { status: 404 });
    const id = decodeURIComponent(m[1]), rest = m[2] || '', b = bank(id), ok = x => new Response(JSON.stringify(x));
    if (init.method === 'PUT' && !rest) return ok({ bank_id: id });
    if (init.method === 'DELETE' && !rest) { const n = b.size; banks.delete(id); return ok({ success: true, deleted_count: n }); }
    if (init.method === 'POST' && rest === '/memories') { for (const it of body.items || []) b.set(it.document_id || crypto.randomUUID(), { content: it.content, tags: it.tags || [], updated_at: it.timestamp || new Date().toISOString() }); return ok({ success: true, items_count: (body.items || []).length }); }
    if (init.method === 'POST' && rest === '/memories/recall') {
      const raw = String(body.query || ''), q = words(raw), title = new Set([...words((raw.match(/"([^"]*)"/) || [])[1] || '')].filter(x => !COMMON.has(x))), results = [];
      for (const [doc, d] of b) { if (body.tags && !d.tags.some(t => body.tags.includes(t)) && d.tags.length) continue;
        for (const line of d.content.split('\n')) { const w = words(line); let n = 0, titled = false; for (const x of q) if (w.has(x)) { n++; if (title.has(x)) titled = true; } if (n >= 2 || titled) results.push({ text: line, tags: d.tags, document_id: doc, mentioned_at: d.updated_at }); } }
      return ok({ results: results.slice(0, 8) });
    }
    if (init.method === 'GET' && rest === '/documents') return ok({ items: [...b].map(([doc, d]) => ({ id: doc, updated_at: d.updated_at, memory_unit_count: d.content.split('\n').length, tags: d.tags })) });
    if (init.method === 'DELETE' && rest.startsWith('/documents/')) { b.delete(decodeURIComponent(rest.slice(11))); return ok({ success: true }); }
    if (init.method === 'GET' && rest === '/stats') return ok({ documents: b.size });
    return new Response('{}', { status: 404 });
  };
}
