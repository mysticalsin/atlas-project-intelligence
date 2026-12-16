// ATL-23: Idempotency-Key storage for the two inbound docks (POST /api/triggers and POST /api/directory/push).
// One row per (tenant, source, key). The row holds a hash of the key, a hash of the request body, a status and a time. It never holds a body,
// an address, a name or the key itself, so retention is a matter of size, not of privacy. Pure module: library.js takes STATEMENTS from here.
//
// Rules (Stripe style):
//   same key, same body   the stored status and { replayed: true }; the work does not run again
//   same key, other body  409 IDEMPOTENCY_KEY_REUSED
//   only success is remembered: a throw or a status of 400 or more releases the claim, so the sender can retry the same key
// Two ways to run the work, because the two docks differ:
//   atomic  (trigger): claim, work and settle are one transaction, so a crash leaves neither a key without its work nor work without its key.
//   staged  (directory push): importPart commits a restage or a refusal and then answers 409, and one outer transaction would undo that. So the
//           claim is its own write ('processing'), the work follows, and the settle is a third. A duplicate while processing is 409
//           IDEMPOTENCY_IN_PROGRESS. A claim a crash left behind is taken over after IN_PROGRESS_MS; the push is idempotent on its batch and part.
import { fail } from './util.js';

export const SOURCES = Object.freeze(['trigger', 'directory']);
const KEY = /^[\x21-\x7e]{1,200}$/, HEX64 = /^[0-9a-f]{64}$/;
export const validKey = v => typeof v === 'string' && KEY.test(v);
export const IN_PROGRESS_MS = 60000;
export const RETENTION_MS = 7 * 86400000; // a sender that retries for longer than a week is a new request
export const PRUNE_BATCH = 500; // rows one slice may delete; the 'inbound-keys-prune' job repeats slices (after the budget gap) until a slice is short, so a backlog clears the same day

const PRUNE = 'DELETE FROM inbound_keys WHERE rowid IN (SELECT rowid FROM inbound_keys WHERE created_at < ? ORDER BY created_at LIMIT ?)';
const CLAIM = "INSERT INTO inbound_keys (tenant, source, key, body_hash, status, response_status, created_at) VALUES (?, ?, ?, ?, 'processing', 0, ?)";
const TAKEOVER = "UPDATE inbound_keys SET created_at = ? WHERE tenant = ? AND source = ? AND key = ? AND status = 'processing'";
// SETTLE and RELEASE name the claim by its created_at (the owner's stamp): a call that was slow enough to be taken over cannot settle or release the new owner's claim.
const SETTLE = "UPDATE inbound_keys SET status = 'done', response_status = ? WHERE tenant = ? AND source = ? AND key = ? AND status = 'processing' AND created_at = ?";
const RELEASE = "DELETE FROM inbound_keys WHERE tenant = ? AND source = ? AND key = ? AND status = 'processing' AND created_at = ?";
// The statements the 'inbound-keys' housekeeping door allows. Nothing here reads or writes any other table.
export const STATEMENTS = Object.freeze([PRUNE, CLAIM, TAKEOVER, SETTLE, RELEASE]);

export async function sha256Hex(data) {
  const bytes = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data);
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// The Idempotency-Key header of a request: { key } when it is acceptable, otherwise the 400 answer to give ({ code, message }).
export function keyHeader(request) {
  const given = request.headers.get('idempotency-key');
  if (given === null) return { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'This call needs an Idempotency-Key header: a unique value (1 to 200 printable characters, for example a UUID) that you reuse when you retry the same request.' };
  if (!validKey(given)) return { code: 'IDEMPOTENCY_KEY_INVALID', message: 'The Idempotency-Key must be 1 to 200 printable characters with no spaces.' };
  return { key: given };
}

// The row id of one call: the key and the body are reduced to hashes. null when the key, the body hash or the source is not acceptable.
export async function identify({ tenant, source, key, bodyHash }) {
  if (!validKey(key) || !HEX64.test(String(bodyHash)) || !SOURCES.includes(source)) return null;
  return { tenant: String(tenant ?? '').toLowerCase(), source, key: await sha256Hex(key), bodyHash };
}

const refusal = (message, code) => Object.assign(fail(409, message), { code });
const REPLAY = status => ({ status, body: { replayed: true } });
const at = id => [id.tenant, id.source, id.key];

// Look the key up and, if it is new (or an abandoned claim), claim it. `write(fn)` opens the door the claim is written through.
// Returns { replay } with the stored answer for a replay, otherwise { stamp }: the created_at this call now owns.
function claim(lib, id, write) {
  const now = lib.now();
  const row = lib.rows('SELECT body_hash, status, response_status, created_at FROM inbound_keys WHERE tenant = ? AND source = ? AND key = ?', ...at(id))[0];
  if (!row) { write(() => lib.exec(CLAIM, ...at(id), id.bodyHash, now)); return { stamp: now }; }
  if (row.body_hash !== id.bodyHash) throw refusal('This Idempotency-Key was already used with a different request body.', 'IDEMPOTENCY_KEY_REUSED');
  if (row.status === 'done') return { replay: REPLAY(Number(row.response_status)) };
  if (Date.parse(now) - Date.parse(row.created_at) < IN_PROGRESS_MS) throw refusal('A request with this Idempotency-Key is still being processed. Try again shortly.', 'IDEMPOTENCY_IN_PROGRESS');
  write(() => lib.exec(TAKEOVER, now, ...at(id))); // a crash left it processing: the work starts again
  return { stamp: now };
}
const keep = out => Number(out?.status) < 400 || out?.status == null; // an error answer is not remembered
const inDoor = lib => fn => lib.housekeeping('inbound-keys', fn);

// Trigger: one transaction around claim, work and settle. `work` is synchronous and returns { status, body }.
export function atomic(lib, id, work) {
  return lib.recorded(() => {
    const { replay, stamp } = claim(lib, id, fn => fn());
    if (replay) return replay;
    const out = work();
    if (keep(out)) lib.exec(SETTLE, out.status, ...at(id), stamp);
    else lib.exec(RELEASE, ...at(id), stamp);
    return out;
  });
}

// Directory push: claim, work, settle as separate writes. `work` may be async and returns { status, body }.
export async function staged(lib, id, work) {
  const { replay, stamp } = claim(lib, id, inDoor(lib));
  if (replay) return replay;
  let out;
  try { out = await work(); }
  catch (e) { try { inDoor(lib)(() => lib.exec(RELEASE, ...at(id), stamp)); } catch { /* the original error is the one to report */ } throw e; }
  inDoor(lib)(() => lib.exec(keep(out) ? SETTLE : RELEASE, ...(keep(out) ? [out?.status ?? 200] : []), ...at(id), stamp));
  return out;
}

// Delete up to `limit` (at most PRUNE_BATCH) keys older than the retention. Returns how many went. Oldest first, so a backlog is worked off in order.
export function prune(lib, now = lib.now(), limit = PRUNE_BATCH) {
  const cutoff = new Date(Date.parse(now) - RETENTION_MS).toISOString(), batch = Math.max(1, Math.min(Math.trunc(Number(limit)) || PRUNE_BATCH, PRUNE_BATCH));
  const due = Math.min(batch, Number(lib.rows('SELECT COUNT(*) AS n FROM (SELECT 1 FROM inbound_keys WHERE created_at < ? LIMIT ?)', cutoff, batch)[0].n));
  if (!due) return 0;
  lib.housekeeping('inbound-keys', () => lib.exec(PRUNE, cutoff, batch));
  return due;
}
