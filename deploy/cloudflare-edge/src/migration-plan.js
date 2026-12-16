// ATL-108: the global to tenant migration plan. Pure data and statement text: no imports, so library.js can take the table list, the DDL and the
// statements the 'migration' housekeeping door allows without an import cycle. The logic is in tenant-migration.js.
//
// Every table of the LibraryStore schema is either COPIED (below: tenant scoped, copied page by page into the tenant object) or NOT_COPIED (with the
// reason and where it goes). A test (test/tenant-migration.test.js) reads the live schema and fails if a table is in neither list, or if a plan
// column list differs from the table's columns. Scope text is the source-side filter; `?` is the tenant id in lower case.

const T = "lower(COALESCE(tenant, '')) = ?";
const REF = "id IN (SELECT id FROM refs WHERE lower(COALESCE(tenant, '')) = ?)";
// kind: how a row is tied to the tenant. check(row, tid): the receiving side refuses a page with any row that fails it.
//   col     the row has a tenant column (named `by`)
//   parent  the row belongs to a parent row (table.column) that is already in the tenant object
//   subject the row is keyed by a person: a tid-prefixed subject, or the pseudonym of a profile of this tenant
//   config  Interaction Studio configuration that has no tenant column (see the decision note)
// redact: columns whose value is replaced by a constant on every read of that table (source copy, source digest and target digest alike, so the content
//   hashes stay comparable) and which the receiving side refuses to hold any other value in. Rule: a person-entered column of platform-wide configuration
//   (author, set_by) becomes 'platform' and a free-text column (note, reason) becomes '' : a tenant object never carries another tenant's people or words.
const REDACT_VERSION = Object.freeze({ author: 'platform', note: '' });
const REDACT_ACTIVE = Object.freeze({ set_by: 'platform', reason: '' });
export const PLAN = Object.freeze([
  { table: 'migration_subjects', cols: ['tenant', 'subject_hash'], scope: 'tenant = ?', kind: 'col', by: 'tenant', page: 500 },
  { table: 'profiles', cols: ['subject', 'tenant', 'email', 'edits', 'signin', 'consents', 'created_at', 'updated_at', 'seen_at'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'directory', cols: ['key', 'source', 'name', 'given_name', 'title', 'manager_name', 'manager_email', 'batch', 'fetched_at', 'tenant', 'entra_oid'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'directory_imports', cols: ['batch', 'tenant', 'source', 'by', 'started_at', 'finished_at', 'rows', 'rejected', 'state'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'profile_collapsed', cols: ['id', 'subject', 'tenant', 'reason'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'manager_trust', cols: ['owner', 'email', 'source', 'tenant', 'at'], scope: T, kind: 'col', by: 'tenant', page: 200 },
  { table: 'staffing', cols: ['project_id', 'consultant_email', 'manager_email', 'manager_name', 'project_title', 'end_date', 'source', 'updated_at', 'tenant'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'refs', cols: ['id', 'owner', 'local_id', 'title', 'status', 'revision', 'content_hash', 'practice', 'industry', 'country', 'manager_email', 'members', 'quality_score', 'created_at', 'updated_at', 'updated_by', 'next_review', 'merged_into', 'data', 'state', 'embedding', 'tenant'], scope: T, kind: 'col', by: 'tenant', page: 10 },
  { table: 'revisions', cols: ['id', 'revision', 'data', 'author', 'at'], scope: REF, kind: 'parent', parent: ['refs', 'id'], by: 'id', page: 20 },
  { table: 'claims', cols: ['id', 'ref_id', 'revision', 'topic', 'idx', 'text', 'sentence_hash', 'status', 'by_mail', 'at', 'confirmed_revision', 'note', 'created_by', 'created_at'], scope: 'ref_id IN (SELECT id FROM refs WHERE ' + T + ')', kind: 'parent', parent: ['refs', 'id'], by: 'ref_id', page: 100 },
  { table: 'vector_ids', cols: ['vid', 'id'], scope: REF, kind: 'parent', parent: ['refs', 'id'], by: 'id', page: 200 },
  { table: 'confirmation_requests', cols: ['id', 'ref_id', 'revision', 'kind', 'to_email', 'manager_source', 'claim_ids', 'status', 'created_by', 'created_by_mail', 'created_at', 'expires_at', 'decided_at', 'tenant'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'invitations', cols: ['id', 'email', 'project_id', 'title', 'reason', 'slot', 'reference_id', 'status', 'created_at', 'source', 'tenant'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'bids', cols: ['id', 'owner', 'owner_mail', 'title', 'alias', 'prospects', 'brief', 'pseudo', 'requirements', 'customer', 'req_method', 'match', 'status', 'outcome', 'outcome_note', 'decided_at', 'decided_by', 'purged_at', 'created_at', 'updated_at', 'tenant', 'opportunity_ref', 'crm_sent_digest', 'crm_sent_at'], scope: T, kind: 'col', by: 'tenant', page: 10 },
  { table: 'bid_references', cols: ['bid_id', 'ref_id', 'revision', 'proof_type', 'used_at', 'used_by'], scope: 'bid_id IN (SELECT id FROM bids WHERE ' + T + ')', kind: 'parent', parent: ['bids', 'id'], by: 'bid_id', page: 200 },
  { table: 'gap_requests', cols: ['id', 'bid_id', 'requirement_ids', 'asks', 'email', 'assignee_name', 'reference_id', 'project_id', 'status', 'created_by', 'created_by_mail', 'created_at', 'answered_at', 'results', 'pseudo', 'source', 'tenant'], scope: T, kind: 'col', by: 'tenant', page: 50 },
  { table: 'outreach', cols: ['id', 'kind', 'subject_id', 'channel', 'to_email', 'status', 'reason', 'payload', 'aad_object_id', 'created_at', 'approved_by', 'approved_at', 'sent_at', 'activity_id', 'tenant', 'directory_tenant', 'conversation_id', 'idempotency_key'], scope: T, kind: 'col', by: 'tenant', page: 50 },
  // ATL-23: the Idempotency-Key rows of the two inbound docks. Copied, so a sender that retries just after the move is still recognised (hashes and a status only).
  { table: 'inbound_keys', cols: ['tenant', 'source', 'key', 'body_hash', 'status', 'response_status', 'created_at'], scope: T, kind: 'col', by: 'tenant', page: 200 },
  { table: 'teams_conversations', cols: ['subject', 'aad_object_id', 'tenant_id', 'teams_user_id', 'conversation_id', 'service_url', 'email', 'status', 'updated_at'], scope: "lower(COALESCE(tenant_id, '')) = ?", kind: 'col', by: 'tenant_id', page: 100 },
  { table: 'journey', cols: ['subject', 'tenant', 'payload', 'updated_at'], scope: T, kind: 'col', by: 'tenant', page: 20 },
  { table: 'telemetry', cols: ['id', 'at', 'tenant', 'persona', 'kind', 'feature', 'outcome', 'latency_ms', 'tokens_in', 'tokens_out', 'token_status', 'model', 'error_class'], scope: T, kind: 'col', by: 'tenant', page: 200 },
  { table: 'voice_runs', cols: ['id', 'at', 'tenant', 'persona', 'config_version', 'config_source', 'config_hash', 'sandbox', 'mode', 'stt_model', 'tts_voice', 'talker_model', 'duration_s', 'end_reason', 'stop_code', 'p50_gap_ms', 'p95_gap_ms', 'p50_first_audio_ms', 'counters'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  { table: 'erasure_holds', cols: ['id', 'kind', 'entity', 'subject_hash', 'reason', 'at', 'status', 'resolved_at', 'resolved_by', 'note', 'tenant'], scope: T, kind: 'col', by: 'tenant', page: 100 },
  // privacy_flags.subject is the library identity (Entra: tid:oid). consent_receipts.subject is the pseudonym of that identity, so the scope is the set of
  // pseudonyms of this tenant's profiles (migration_subjects, built first).
  { table: 'privacy_flags', cols: ['subject', 'restricted', 'object_scoring', 'object_matching', 'object_memory', 'updated_at'], scope: "lower(subject) LIKE ? || ':%'", kind: 'subject', by: 'subject', page: 200 },
  { table: 'consent_receipts', cols: ['id', 'subject', 'purpose', 'granted', 'notice_version', 'text_sha256', 'at', 'channel'], scope: 'subject IN (SELECT subject_hash FROM migration_subjects WHERE tenant = ?)', kind: 'subject', by: 'subject', page: 200, appendOnly: 'id' },
  { table: 'outbox', cols: ['id', 'tenant', 'record_id', 'revision', 'target', 'op', 'payload_hash', 'idempotency_key', 'status', 'attempts', 'next_at', 'last_error', 'created_at', 'delivered_at'], scope: T, kind: 'col', by: 'tenant', page: 100 }, // ATL-20: pending rows and history move with the stories; keys are unique, so a receiver dedupes the move
  { table: 'interaction_drafts', cols: ['id', 'base_version', 'data', 'hash', 'author', 'tenant', 'created_at', 'updated_at', 'eval', 'eval_hash', 'status'], scope: T, kind: 'col', by: 'tenant', page: 20 },
  // The studio configuration is platform wide (one active version, versions are immutable and numbered once). The tenant gets the active version and any
  // version one of its drafts is based on; nothing else, so another tenant's authors and notes never travel.
  { table: 'interaction_versions', cols: ['version', 'data', 'hash', 'base_version', 'author', 'note', 'eval', 'created_at'], scope: "(version = (SELECT version FROM interaction_active WHERE id = 1) OR version IN (SELECT base_version FROM interaction_drafts WHERE " + T + '))', kind: 'config', page: 20, appendOnly: 'version', redact: REDACT_VERSION },
  { table: 'interaction_active', cols: ['id', 'version', 'set_by', 'set_at', 'reason'], scope: 'id = 1 AND ? IS NOT NULL', kind: 'config', page: 5, redact: REDACT_ACTIVE },
]);
export const PLAN_BY_TABLE = Object.freeze(Object.fromEntries(PLAN.map(e => [e.table, e])));

// Tables that are not copied, and where each one goes. Keys are checked against the live schema by a test.
export const NOT_COPIED = Object.freeze({
  audit: 'The global chain stays whole in the sealed global object. The tenant chain starts empty and its first row after chain-start is chain-provenance {sourceDb, sealedN, sealedHead}. Erasure and DSAR reach the sealed rows (see the decision note).',
  audit_anchor: 'Per-chain state; the tenant object makes its own.',
  audit_checkpoint: 'Per-chain state; the tenant object makes its own.',
  maintenance_jobs: 'Per-object job state; the tenant object creates its own rows (ensureAll) at the end of the copy.',
  ref_terms: 'Derived from refs; rebuilt in the tenant object by the existing reindex.', ref_tags: 'Derived from refs; rebuilt by reindex.', ref_index: 'Derived from refs; rebuilt by reindex.',
  ref_index_state: 'Derived state; reset and rebuilt by reindex.', ref_people: 'Derived from refs; rebuilt by reindex.',
  client_names: 'Derived from refs (ATL-114); rebuilt by reindex, which records each story\'s names; the target resets names_complete so the scan answers until done.', ref_names: 'Derived from refs (ATL-114); one row per story, rebuilt by reindex.',
  vector_outbox: 'Transient queue. Vectors are keyed by story id in the per-tenant Vectorize namespace, which already exists; nothing to copy.',
  vector_state: 'Transient state of the global drain.',
  vector_backfill: 'Re-run, not copied: the tenant object gets a not-ready backfill row, so every story is queued again (a Vectorize upsert of the same id is idempotent). Safe if the index was incomplete.',
  privacy_gate: 'Internal switch of the consent retention sweep.',
  teams_seen: 'Dedupe cache of Teams activity ids with a short life; not tenant scoped; the bot re-dedupes.',
  erasure_log: 'Log of erasures (subject hash, counts) with no tenant column: stays in the global object; new erasures log in the tenant object.',
  tenant_registry: 'Registry object only.',
  migration_state: 'The migration tool\'s own state (read-only flag, seal).', migration_runs: 'The migration tool\'s own state.',
  ai_keys: 'ATL-130: AI provider keys of the operator tenant, encrypted with AAD bound to that tenant. They never travel; an admin of the operator tenant enters them again after a move.',
  kill_switches: 'ATL-46: the stored kill switches of the operator tenant (one row). They are the deployment\'s, not a tenant\'s data: nothing to carry over, an admin sets them again after a move (the environment switches still apply).',
  ai_live_tickets: 'ATL-130: used live showcase ticket nonces, kept only until they expire (60 s). Nothing to carry over: an old ticket is never valid again.',
  directory_import_parts: 'swarm/once: the answer of each part of a directory import that is still staging (counts, row numbers, fixed reasons). It is dropped when the batch is applied or refused; a push staging during the move is refused by the read-only source and sent again. A batch staged before the move arrives without them: its final part restages it and names every earlier part (src/profile.js), so nothing is counted twice.',
  bid_crm_claims: 'swarm/once: the send lock of an approved CRM note (bid id, digest, random token, time), held for minutes. The source is read-only during the copy, so no send can take a lock there; the recorded send (bids.crm_sent_digest) travels with the bid.',
});

export const DDL = Object.freeze([
  'CREATE TABLE IF NOT EXISTS migration_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS migration_runs (tenant TEXT PRIMARY KEY, phase TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL, updated_at TEXT NOT NULL, report TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '')",
  'CREATE TABLE IF NOT EXISTS migration_subjects (tenant TEXT NOT NULL, subject_hash TEXT NOT NULL, PRIMARY KEY (tenant, subject_hash))',
]);
export const TABLES = Object.freeze(['migration_state', 'migration_runs', 'migration_subjects']);

export const SQL = Object.freeze({
  statePut: 'INSERT OR REPLACE INTO migration_state (name, value) VALUES (?, ?)',
  stateDel: 'DELETE FROM migration_state WHERE name = ?',
  runPut: 'INSERT OR REPLACE INTO migration_runs (tenant, phase, cursor, started_at, updated_at, report, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
  runSet: 'UPDATE migration_runs SET phase = ?, cursor = ?, updated_at = ?, report = ?, error = ? WHERE tenant = ?',
  subjectsClear: 'DELETE FROM migration_subjects WHERE tenant = ?',
});

// One statement per copied table. A fixed arity (the column count of that table, at most 22), never a growing list. Append-only tables (consent
// receipts, studio versions) use a plain INSERT after an existence check: their triggers refuse a REPLACE.
const marks = n => { let s = '?'; for (let i = 1; i < n; i++) s += ', ?'; return s; };
export const IMPORT_SQL = Object.freeze(Object.fromEntries(PLAN.map(e => [e.table,
  (e.appendOnly ? 'INSERT INTO ' : 'INSERT OR REPLACE INTO ') + e.table + ' (' + e.cols.join(', ') + ') VALUES (' + marks(e.cols.length) + ')'])));
export const HOUSEKEEPING = Object.freeze([...Object.values(SQL), ...Object.values(IMPORT_SQL)]);

// True while the source object refuses writes (HTTP and alarm jobs): the flag set by the migration's freeze.
export function frozen(lib) {
  try { return lib.rows("SELECT value FROM migration_state WHERE name = 'read_only'")[0]?.value === '1'; } catch { return false; }
}
export function sealOf(lib) {
  try { const v = lib.rows("SELECT value FROM migration_state WHERE name = 'seal'")[0]?.value; return v ? JSON.parse(v) : null; } catch { return null; }
}
