// ATL-20: the systems an approval is delivered to. A target is { name, deliver(row, ctx) } and answers one of
//   { ok: true }                  delivered (the receiver dedupes by row.idempotency_key)
//   { retry: true, code }         try again later; counts as an attempt, dead-lettered after MAX_ATTEMPTS (src/outbox.js)
//   { blocked: true | code }      cannot deliver yet (not configured); no attempt counted, the row waits and nothing is lost
// `row` carries ids, revision, op, payload_hash and idempotency_key. It never carries story content: a target reads what it needs at delivery
// time. `ctx` is { now }. Codes are short words (never a message: a provider message can hold client data).
// Spotlight is wired in ATL-21 (E/src/connectors/spotlight.js); until its contract exists the target is blocked, and its rows wait.
export const TARGETS = Object.freeze([
  Object.freeze({ name: 'spotlight', deliver: async () => ({ blocked: 'not_configured' }) }),
]);
