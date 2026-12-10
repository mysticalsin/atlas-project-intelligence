// Shared by the connector tests (ATL-120/121): a recording fake fetch that returns vendor-shaped JSON, and injectable deps.
// No network: a fetch the test did not script throws.
export const T0 = Date.UTC(2026, 11, 10, 10, 0, 0);
export const jsonRes = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', headers: Object.fromEntries(new Headers(init.headers || {})), body: init.body === undefined ? undefined : String(init.body), signal: init.signal, redirect: init.redirect };
    calls.push(call);
    const r = await handler(call, calls.length);
    return r instanceof Response ? r : jsonRes(r);
  };
  f.calls = calls;
  return f;
}

export function makeDeps(fetch, extra = {}) {
  const logs = [], sleeps = [], d = { fetch, sleep: async ms => { sleeps.push(ms); }, log: l => logs.push(l), now: () => d.t, t: T0, tokens: new Map(), logs, sleeps, ...extra };
  return d;
}

// Everything a thrown error or a log line must never carry.
export function assertNoLeak(assert, things, secrets) {
  const text = things.map(t => (t instanceof Error ? [t.message, t.stack, JSON.stringify(t)].join('\n') : JSON.stringify(t))).join('\n');
  for (const s of secrets) assert.equal(text.includes(s), false, 'leaked: ' + s);
}
