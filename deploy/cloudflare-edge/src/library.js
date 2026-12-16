// Central reference library (system of record): structured records, immutable revisions, audit trail,
// permissions from the verified sign-in, a quality gate and N+1 validation. Storage is SQL through an adapter
// with exec(query, ...params) -> { toArray() } (Durable Object SQLite in production, node:sqlite in tests).
// Confidential client details are visible only to the record's people and reviewers, and never reach a model.
import { reviewReference, forModel, clientScrub, contactLead, READY_SCORE } from './review.js';
import { searchText, cosine, lexical, TARGET_POLICY, parseTarget, RERANK_POLICY, parseRerankStrict, candidateCard, SLIDES_POLICY, parseSlides, INSIGHTS_POLICY, parseInsights, reusable } from './reuse.js';
import { str, para, list, email, https, obj, fail, slotStamp } from './util.js';
import { validCrmRef } from './connectors/index.js';
// Model input from a record goes through recordView (other library clients, contacts and PII masked too); text a
// user types is pseudonymised and the caller gets their own words back (WOW_SPEC §2.3).
import { recordView, pseudonymise, forAuthor, nameMatcher } from './scrub.js';
import { winSignals } from './winloop.js';
// Story rating by TypeSafe JEV (docs/JEV_RATING.md): used only when a rater with a key exists and the owner consented.
import { RatingError, ratingInput, questionPlan, requestBody, compose, agentQuality, noStoryQuality, sha256Hex, BUDGETS, RUBRIC_VERSION, METRIC_CODES, MODEL } from './rating.js';
import { impact as scoreImpact, DIMENSIONS } from './classify.js';
import { profileFold, profileSelection, storedConsent } from './profile.js';
import { placeholders, readChunks } from './sql-bound.js';
import { sameTenant, TENANT_ID } from './authz.js';
import { acknowledgeDamage, appendAudit, beginAudit, checkpointHead, checkpointStatus, ensureChain, moveCheckpoint, verifyChain, verifyNightly, verifyTail, anchoredVerdict, rewriteRows, isTombstoneActor } from './audit-chain.js';
import * as vx from './vectors.js';
import * as ob from './outbox.js'; // ATL-20
import { TARGETS as REGISTERED_TARGETS } from './outbox-targets.js';
import * as cn from './client-names.js';
import * as tr from './tenant-registry.js';
import * as mg from './migration-plan.js';
import * as inboundKeys from './inbound-keys.js';
import { recordUsage } from './telemetry.js';
import { publicationEffect, publicationStatus, publicationTransition, readPublication } from './publication.js';
import { invitationTransition, noteInvitation, INVITATION_REFUSAL, OPEN_INVITATION_SQL } from './invitation.js';
import { bareSemicolon, explainThenMore, hasCreateAsSelect, hiddenWrite, isMutatingStatement, leadingWords, namedVariable, pragmaClass, pragmaSetter, pragmaSetterName, provenRead, remainderIsNoise, splitStatements, sqlShape, unclosedLexeme, unparsedTail, writableAssignment } from './sql-text.js';
import { sqliteRemainder } from './sql-tail.js';
import { clockIso, find, includes, isoFrom, parseDate, some, trim } from './primordials.js';
import { pageSize, encodeCursor, decodeCursor, mergeStreams, storyTags, storyTerms, storyPeople, words, prefixRange, isAscii, FACET_TTL_MS } from './library-index.js';
import { RETENTION } from './policy.generated.js';
function receiptInsert(sql) {
  const words = leadingWords(sql);
  return words[0] === 'insert' && words[1] === 'into' && words[2] === 'consent_receipts';
}
function auditReady(sql) {
  // pragma_table_info returns no row for a missing table; an error here is a real one (a lock), not "no hash column".
  const rows = sql.exec("SELECT name FROM pragma_table_info('audit')").toArray();
  const found = some(rows, (row) => row && row.name === 'hash');
  if (found !== true && found !== false) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: 'CHAIN_DAMAGED' });
  return found === true;
}
// A null prototype, a frozen key list, and Object.hasOwn. A polluted prototype is not a name.
function freezeMap(source) {
  const map = Object.create(null);
  for (const key of Object.keys(source)) {
    const value = source[key];
    map[key] = Array.isArray(value) ? Object.freeze(value.slice()) : value;
  }
  return Object.freeze(map);
}
function ownValue(map, keys, name) {
  if (typeof name !== 'string' || !Object.hasOwn(map, name)) return;
  for (let i = 0; i < keys.length; i++) if (keys[i] === name) return map[name];
}
// Housekeeping runs these statements and no others. The match is the whole statement.
const HOUSEKEEPING = freezeMap({
  retention: [
    "DELETE FROM confirmation_requests WHERE expires_at < ? AND lower(COALESCE(tenant, '')) = ?",
    "DELETE FROM gap_requests WHERE status != 'open' AND created_at < ? AND lower(COALESCE(tenant, '')) = ?",
    "DELETE FROM outreach WHERE created_at < ? AND lower(COALESCE(tenant, '')) = ?",
    "DELETE FROM invitations WHERE status IN ('done', 'dismissed') AND created_at < ? AND lower(COALESCE(tenant, '')) = ?",
    "DELETE FROM staffing WHERE lower(COALESCE(tenant, '')) = ? AND ((end_date != '' AND end_date < ?) OR (end_date = '' AND updated_at < ?))",
    // ATL-106: the same deletes, at most ? rows a slice (the last parameter), and the audit sweep's watermark.
    "DELETE FROM confirmation_requests WHERE rowid IN (SELECT rowid FROM confirmation_requests WHERE expires_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)",
    "DELETE FROM gap_requests WHERE rowid IN (SELECT rowid FROM gap_requests WHERE status != 'open' AND created_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)",
    "DELETE FROM outreach WHERE rowid IN (SELECT rowid FROM outreach WHERE created_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)",
    "DELETE FROM invitations WHERE rowid IN (SELECT rowid FROM invitations WHERE status IN ('done', 'dismissed') AND created_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)",
    "DELETE FROM staffing WHERE rowid IN (SELECT rowid FROM staffing WHERE lower(COALESCE(tenant, '')) = ? AND ((end_date != '' AND end_date < ?) OR (end_date = '' AND updated_at < ?)) LIMIT ?)",
    'INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)',
  ],
  'consent-retention': [
    "INSERT OR REPLACE INTO privacy_gate (name, open) VALUES ('receipts', 1)",
    "INSERT OR REPLACE INTO privacy_gate (name, open) VALUES ('receipts', 0)",
    'DELETE FROM consent_receipts WHERE subject IN (SELECT subject FROM consent_receipts GROUP BY subject HAVING MAX(at) < ?)',
    // ATL-106: one slice of that sweep: the next ? subjects after the cursor (a text compare), those whose newest receipt is older than the cutoff.
    'DELETE FROM consent_receipts WHERE subject IN (SELECT subject FROM consent_receipts WHERE subject IN (SELECT DISTINCT subject FROM consent_receipts WHERE subject > ? ORDER BY subject LIMIT ?) GROUP BY subject HAVING MAX(at) < ?)',
  ],
  'dna-cache': [
    `INSERT OR REPLACE INTO directory (key, source, name, given_name, title, manager_name, manager_email, batch, fetched_at, tenant)
      VALUES (?, 'dna', ?, ?, ?, ?, ?, 'pull', ?, ?)`,
  ],
  'graph-cache': [ // ATL-125b
    `INSERT OR REPLACE INTO directory (key, source, name, given_name, title, manager_name, manager_email, batch, fetched_at, tenant, entra_oid)
      VALUES (?, 'graph', ?, ?, ?, ?, ?, 'pull', ?, ?, ?)`,
  ],
  'sign-in': [
    'INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    'UPDATE profiles SET subject = ?, tenant = ?, email = ?, signin = ?, seen_at = ? WHERE rowid = ?',
  ],
  'profile-daily': [
    "DELETE FROM directory WHERE lower(COALESCE(tenant, '')) = ? AND source = 'graph' AND fetched_at < ?", // ATL-125b
    "DELETE FROM directory WHERE lower(COALESCE(tenant, '')) = ? AND source = 'dna' AND batch = 'pull' AND fetched_at < ?",
    "DELETE FROM directory WHERE source = ? AND lower(COALESCE(tenant, '')) = ?",
    "UPDATE directory_imports SET state = 'refused', finished_at = ? WHERE batch = ? AND lower(COALESCE(tenant, '')) = ?",
    'DELETE FROM directory_import_parts WHERE batch = ? AND tenant = ?', // swarm/once: the part answers of a purged staged batch
  ],
  telemetry: [
    `INSERT INTO telemetry (id, at, tenant, persona, kind, feature, outcome, latency_ms, tokens_in, tokens_out, token_status, model, error_class)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ],
  'telemetry-purge': [
    "DELETE FROM telemetry WHERE at < ? AND lower(COALESCE(tenant, '')) = ?",
  ],
  'voice-runs': [
    'INSERT INTO voice_runs (id, at, tenant, persona, config_version, config_source, config_hash, sandbox, mode, stt_model, tts_voice, talker_model, duration_s, end_reason, stop_code, p50_gap_ms, p95_gap_ms, p50_first_audio_ms, counters) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ],
  'voice-runs-purge': [
    "DELETE FROM voice_runs WHERE at < ? AND lower(COALESCE(tenant, '')) = ?",
  ],
  'teams-seen': [
    'DELETE FROM teams_seen WHERE at < ?',
  ],
  // ATL-130: fleet-wide single use of a live showcase ticket (src/ai-keys.js). Random nonces and expiry times only.
  'ai-live-tickets': [
    'DELETE FROM ai_live_tickets WHERE exp <= ?',
    'INSERT INTO ai_live_tickets (id, exp) VALUES (?, ?)',
  ],
  // swarm/once: the send lock of an approved CRM note (src/bids.js crm-sent/claim and release). A bid id, a digest, a random token and a time.
  'crm-claim': [
    'INSERT OR REPLACE INTO bid_crm_claims (bid_id, digest, token, at) VALUES (?, ?, ?, ?)',
    'DELETE FROM bid_crm_claims WHERE bid_id = ? AND token = ?',
  ],
  // ATL-23: the key of an inbound call (src/inbound-keys.js): claim, settle, release, and the bounded retention sweep. Hashes and a status only.
  'inbound-keys': inboundKeys.STATEMENTS,
  // ATL-104: the Vectorize outbox drain and the backfill (src/vectors.js). Story writes use `recorded`, not this door.
  'vector-outbox': vx.HOUSEKEEPING,
  // ATL-20: the approval outbox drain and replay (src/outbox.js). The write that queues a row runs inside `recorded` (setState).
  outbox: ob.HOUSEKEEPING,
  'tenant-registry': tr.HOUSEKEEPING, // ATL-107
  migration: mg.HOUSEKEEPING, // ATL-108: the migration's state rows and the fixed per-table import statements (migration-plan.js)
  // ATL-105: the job table. Rows hold names, cursors (row positions), times and error codes: never story or person content.
  maintenance: [
    "INSERT OR IGNORE INTO maintenance_jobs (name, cursor, next_at, last_ok, last_error, runs, scope) VALUES (?, '', ?, NULL, '', 0, ?)",
    'UPDATE maintenance_jobs SET scope = ? WHERE name = ? AND scope != ?',
    'UPDATE maintenance_jobs SET next_at = ? WHERE name = ?',
    'UPDATE maintenance_jobs SET cursor = ?, next_at = ?, last_ok = ?, last_error = ?, runs = runs + 1 WHERE name = ?',
    'DELETE FROM maintenance_jobs WHERE name = ?',
    "INSERT OR REPLACE INTO maintenance_jobs (name, cursor, next_at, last_ok, last_error, runs, scope) VALUES (?, ?, ?, NULL, '', 0, ?)",
  ],
  // ATL-103: the search terms and tag counts of one story, rewritten on every write and by the backfill.
  'ref-index': [
    'DELETE FROM ref_terms WHERE (term, id) IN (SELECT value, ? FROM json_each(?))',
    'DELETE FROM ref_tags WHERE id = ?',
    'INSERT OR REPLACE INTO ref_terms (term, id) SELECT value, ? FROM json_each(?)',
    "INSERT OR REPLACE INTO ref_tags (tenant, kind, pub, value, id, n) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[3]'), json_extract(value, '$[1]'), ?, json_extract(value, '$[2]') FROM json_each(?)",
    'INSERT OR REPLACE INTO ref_index (id, terms) VALUES (?, ?)',
    'DELETE FROM ref_index WHERE id = ?',
    'INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)',
    'DELETE FROM ref_people WHERE id = ?',
    'INSERT OR REPLACE INTO ref_people (email, id) SELECT value, ? FROM json_each(?)',
    ...cn.HOUSEKEEPING, // ATL-114: client names and contacts, rewritten with the story's index
  ],
});
const IDX = Object.freeze({ delTerms: HOUSEKEEPING['ref-index'][0], delTags: HOUSEKEEPING['ref-index'][1], addTerms: HOUSEKEEPING['ref-index'][2], addTags: HOUSEKEEPING['ref-index'][3],
  put: HOUSEKEEPING['ref-index'][4], del: HOUSEKEEPING['ref-index'][5], mark: HOUSEKEEPING['ref-index'][6],
  delPeople: HOUSEKEEPING['ref-index'][7], addPeople: HOUSEKEEPING['ref-index'][8] });
const HOUSE_KEYS = Object.freeze(Object.keys(HOUSEKEEPING));
// The only triggers the library will install or run as a multi-statement text. Each is a named entry in MIGRATIONS.
const NAMED_TRIGGERS = Object.freeze(['consent-no-update', 'consent-no-delete', 'consent-no-replace',
  'interaction-versions-no-update', 'interaction-versions-no-delete', 'interaction-versions-no-replace']);
function consentTrigger(sql) {
  const shape = sqlShape(sql);
  if (!shape) return false;
  const named = some(NAMED_TRIGGERS, (name) => sqlShape(ownValue(MIGRATIONS, MIGRATION_KEYS, name)) === shape);
  return named === true;
}
const GUARDED_TABLES = ['audit', 'audit_anchor', 'audit_checkpoint', 'consent_receipts', 'privacy_gate'];
const AUDIT_TABLES = ['audit', 'audit_anchor', 'audit_checkpoint'];
const CATALOG_TABLES = ['sqlite_master', 'sqlite_schema'];
const CONFLICT = ['replace', 'ignore', 'fail', 'abort', 'rollback'];
const CLAUSE = Object.freeze(['where', 'set', 'values', 'select', 'from', 'limit', 'order', 'group', 'having', 'returning', 'on', 'left', 'inner', 'join', 'cross', 'as', 'and', 'or', 'not', 'indexed', 'null', 'default', 'add', 'column', 'rename', 'to', 'cascade', 'restrict', 'when', 'begin', 'end', 'into', 'by', 'asc', 'desc', 'offset', 'union', 'nothing', 'do']);
function namedIn(list, name) {
  const named = includes(list, name);
  if (named !== true && named !== false) return true;
  return named === true;
}
function skipExists(words, i) {
  if (words[i] === 'if' && words[i + 1] === 'not' && words[i + 2] === 'exists') return i + 3;
  if (words[i] === 'if' && words[i + 1] === 'exists') return i + 2;
  return i;
}
function skipOr(words, i) {
  if (words[i] !== 'or') return i;
  for (let k = 0; k < CONFLICT.length; k++) if (CONFLICT[k] === words[i + 1]) return i + 2;
  return i;
}
function clauseWord(word) {
  const named = includes(CLAUSE, word);
  if (named !== true && named !== false) return false;
  return named === true;
}
function listedName(list, name) {
  const named = includes(list, name);
  if (named !== true && named !== false) return false;
  return named === true;
}
function namesAt(words, i) {
  const names = [];
  if (!words[i]) return names;
  names[0] = words[i];
  const next = words[i + 1];
  if (next && !clauseWord(next)) names[1] = next;
  return names;
}
function hits(names, list) {
  for (let i = 0; i < names.length; i++) if (namedIn(list, names[i])) return true;
  return false;
}
function auditIndexName(name) {
  if (name === 'audit' || name === 'audit_one_chain_start') return true;
  if (typeof name !== 'string' || name.length < 6) return false;
  return name[0] === 'a' && name[1] === 'u' && name[2] === 'd' && name[3] === 'i' && name[4] === 't' && name[5] === '_';
}
function targetHits(words, at, list) {
  return hits(namesAt(words, skipExists(words, at)), list);
}
function indexForbidden(words, at) {
  const names = namesAt(words, skipExists(words, at));
  for (let i = 0; i < names.length; i++) if (auditIndexName(names[i])) return true;
  for (let i = at; i < words.length; i++) {
    if (words[i] === 'on' && hits(namesAt(words, i + 1), AUDIT_TABLES)) return true;
  }
  return false;
}
function writeTarget(words, i) {
  const verb = words[i];
  let at = skipOr(words, i + 1);
  if (verb === 'insert' || verb === 'replace') {
    if (words[at] !== 'into') return false;
    at += 1;
    const names = namesAt(words, at);
    const rest = [];
    for (let n = 1; n < names.length; n++) rest[n - 1] = names[n];
    if (verb === 'insert' && words[i + 1] !== 'or' && names[0] === 'consent_receipts' && !hits(rest, GUARDED_TABLES) && !hits(rest, CATALOG_TABLES)) return false;
    return hits(names, GUARDED_TABLES) || hits(names, CATALOG_TABLES);
  }
  if (verb !== 'update') return false;
  const names = namesAt(words, at);
  return hits(names, GUARDED_TABLES) || hits(names, CATALOG_TABLES);
}
function createShadow(words, i) {
  let at = i + 1;
  if (words[at] === 'or') {
    at += 1;
    if (words[at] === 'replace') at += 1;
  }
  if (words[at] === 'temp' || words[at] === 'temporary') at += 1;
  if (words[at] === 'unique') at += 1;
  if (words[at] === 'virtual' && words[at + 1] === 'table') at += 2;
  else if (words[at] === 'table' || words[at] === 'view' || words[at] === 'index' || words[at] === 'trigger') at += 1;
  else return false;
  return targetHits(words, at, GUARDED_TABLES);
}
function renameGuarded(words, i) {
  if (words[i] !== 'alter' || words[i + 1] !== 'table') return false;
  for (let k = i + 2; k < words.length - 1; k++) {
    if (words[k] === 'rename' && words[k + 1] === 'to') return targetHits(words, k + 2, GUARDED_TABLES);
  }
  return false;
}
function receiptIndex(words, at) {
  const tables = ['consent_receipts', 'privacy_gate'];
  for (let i = at; i < words.length; i++) {
    if (words[i] === 'on' && hits(namesAt(words, i + 1), tables)) return true;
  }
  return false;
}
function recordedEarly(sql) {
  let words;
  try { words = leadingWords(sql); }
  catch { return true; }
  if (!words) return true;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === 'create' && (createShadow(words, i) || receiptIndex(words, i))) return true;
    if (renameGuarded(words, i)) return true;
  }
  return false;
}
function refusePragma(sql, kind) {
  let klass = 'setter';
  try { klass = pragmaClass(sql); }
  catch { klass = 'setter'; }
  if (klass === 'writable' || klass === 'setter') {
    if (klass === 'writable') return true;
    if (kind !== 'schema' && kind !== 'registered') return true;
    const name = pragmaSetterName(sql);
    return name !== 'user_version' && name !== 'foreign_keys';
  }
  return false;
}
function recordedForbidden(sql) {
  let words;
  try { words = leadingWords(sql); }
  catch { return true; }
  if (!words) return true;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === 'drop' && words[i + 1] === 'trigger') return true;
    if (words[i] === 'drop' && (words[i + 1] === 'table' || words[i + 1] === 'view') && targetHits(words, i + 2, GUARDED_TABLES)) return true;
    if (words[i] === 'drop' && words[i + 1] === 'index' && (targetHits(words, i + 2, GUARDED_TABLES) || indexForbidden(words, i + 2))) return true;
    if (words[i] === 'alter' && words[i + 1] === 'table' && (targetHits(words, i + 2, GUARDED_TABLES) || renameGuarded(words, i))) return true;
    if (words[i] === 'delete' && words[i + 1] === 'from' && (targetHits(words, i + 2, GUARDED_TABLES) || targetHits(words, i + 2, CATALOG_TABLES))) return true;
    if ((words[i] === 'update' || words[i] === 'insert' || words[i] === 'replace') && writeTarget(words, i)) return true;
    if (words[i] === 'create' && (createShadow(words, i) || receiptIndex(words, i) || (words[i + 1] === 'index' || (words[i + 1] === 'unique' && words[i + 2] === 'index')) && indexForbidden(words, words[i + 1] === 'index' ? i + 2 : i + 3))) return true;
  }
  return false;
}
function explainedStart(words) {
  let i = 0;
  if (words[0] === 'explain') {
    i = 1;
    if (words[1] === 'query' && words[2] === 'plan') i = 3;
  }
  return i;
}
function alwaysBlocked(sql) {
  let words;
  try { words = leadingWords(sql); }
  catch { return true; }
  if (!words || !words.length) return false;
  const i = explainedStart(words);
  const verb = words[i] || '';
  if (verb === 'attach' || verb === 'detach') return true;
  if (writableAssignment(sql)) return true;
  if (verb === 'delete' && words[i + 1] === 'from' && targetHits(words, i + 2, CATALOG_TABLES)) return true;
  if ((verb === 'update' || verb === 'insert' || verb === 'replace' || verb === 'drop' || verb === 'alter') && recordedForbidden(sql)) {
    for (let k = 0; k < words.length; k++) if (namedIn(CATALOG_TABLES, words[k]) || words[k] === 'writable_schema') return true;
  }
  if (verb === 'drop' && words[i + 1] === 'index' && indexForbidden(words, i + 2)) return true;
  if (verb === 'create' && (words[i + 1] === 'index' || (words[i + 1] === 'unique' && words[i + 2] === 'index')) && indexForbidden(words, words[i + 1] === 'index' ? i + 2 : i + 3)) return true;
  return false;
}
function isCreateTrigger(sql) {
  const words = leadingWords(sql);
  if (words[0] !== 'create') return false;
  let i = 1;
  if (words[i] === 'temp' || words[i] === 'temporary') i++;
  if (words[i] === 'if' && words[i + 1] === 'not' && words[i + 2] === 'exists') i += 3;
  return words[i] === 'trigger';
}
function housekeepingAllowed(reason, sql) {
  const list = ownValue(HOUSEKEEPING, HOUSE_KEYS, reason);
  if (!list || !sqlShape(sql)) return false;
  const shape = sqlShape(sql);
  const allowed = some(list, (item) => sqlShape(item) === shape);
  return allowed === true;
}
// The consent-retention delete's only parameter is the cutoff. It is this clock minus the policy period.
// A date supplied by the caller is not bound. Other housekeeping statements still carry their own row values.
const CONSENT_DELETE = 'DELETE FROM consent_receipts WHERE subject IN (SELECT subject FROM consent_receipts GROUP BY subject HAVING MAX(at) < ?)';
const CONSENT_SLICE = 'DELETE FROM consent_receipts WHERE subject IN (SELECT subject FROM consent_receipts WHERE subject IN (SELECT DISTINCT subject FROM consent_receipts WHERE subject > ? ORDER BY subject LIMIT ?) GROUP BY subject HAVING MAX(at) < ?)';
function consentCutoff(now) {
  const category = find(RETENTION.categories, (item) => item.id === 'consent_receipts');
  if (category === null) throw Object.assign(fail(500, 'The consent cutoff is not a finite time.'), { code: 'SQL_DOOR' });
  const span = category && category.hours ? category.hours * 36e5 : ((category && category.days) || 0) * 864e5;
  // A span of zero, below zero or not a number puts the cutoff at now or later: every receipt would go. Refuse it.
  if (!(span > 0) || span === Infinity) throw Object.assign(fail(500, 'The consent retention period is not a positive time.'), { code: 'SQL_DOOR' });
  const parsed = parseDate(now);
  if (parsed == null) throw Object.assign(fail(500, 'The consent cutoff is not a finite time.'), { code: 'SQL_DOOR' });
  const ms = parsed - span;
  const cutoff = isoFrom(ms);
  if (cutoff == null) throw Object.assign(fail(500, 'The consent cutoff is not a finite time.'), { code: 'SQL_DOOR' });
  return cutoff;
}
// Schema accepts CREATE TABLE and CREATE INDEX IF NOT EXISTS on these names.
// Drop, alter, trigger, and CREATE TABLE AS SELECT are not in this set.
const KNOWN_TABLES = Object.freeze([
  'refs', 'revisions', 'audit', 'invitations', 'manager_trust', 'manager_trust_v2',
  'staffing', 'staffing_v2', 'outreach', 'teams_conversations', 'teams_seen',
  'journey', 'journey_v2', 'consent_receipts', 'privacy_flags', 'erasure_log', 'erasure_holds', 'privacy_gate',
  'gap_requests', 'telemetry', 'claims', 'confirmation_requests', 'bids', 'bid_references',
  'profiles', 'profiles_v2', 'profile_collapsed', 'directory', 'directory_v2', 'directory_imports', 'directory_imports_v2',
  'interaction_drafts', 'interaction_versions', 'interaction_active', 'voice_runs',
  // ATL-103: derived search terms and tag counts (rebuilt from refs, never a source of truth)
  'ref_terms', 'ref_tags', 'ref_index', 'ref_index_state',
  // ATL-104: Vectorize outbox, id map, backfill cursor (derived from refs; never a source of truth)
  ...vx.TABLES,
  ...ob.TABLES, // ATL-20: the approval outbox (ids, revision, op, hash, status; never content)
  ...tr.TABLES, // ATL-107: the tenant registry (only the registry object fills it)
  ...mg.TABLES, // ATL-108: the migration tool's own state
  'maintenance_jobs',
  // ATL-106: which stories name an address (erasure and export read it instead of every story)
  'ref_people',
  // ATL-114: client names and contacts the name matcher is built from (derived from refs)
  ...cn.TABLES,
  // ATL-125b: the SCIM user table (src/scim.js)
  'scim_users',
  // ATL-130: encrypted AI provider keys of the operator tenant (src/ai-keys.js)
  'ai_keys',
  // ATL-130: used live showcase ticket nonces until they expire (src/ai-keys.js ticket-use)
  'ai_live_tickets',
  // ATL-46: the stored kill switches of the operator tenant (src/switches.js)
  'kill_switches',
  // swarm/once: the send lock of an approved CRM note (src/bids.js)
  'bid_crm_claims',
  // swarm/once: the answer of each part of a staged directory import (src/profile.js), so a redelivered part counts once
  'directory_import_parts',
  // ATL-23: the Idempotency-Key of an inbound trigger or directory push (src/inbound-keys.js)
  'inbound_keys',
]);
const KNOWN_INDEXES = Object.freeze([
  'refs_owner_local', 'invitations_open_scope', 'outreach_subject', 'outreach_status',
  'teams_conversations_email', 'journey_tenant_subject', 'consent_receipts_subject',
  'telemetry_at', 'claims_ref', 'claims_sentence', 'confirmation_requests_ref',
  'confirmation_requests_to', 'bids_owner', 'interaction_drafts_tenant', 'voice_runs_at',
  // ATL-77: one name per line so a merge with another list change stays clean.
  'refs_live_tenant',
  'manager_trust_owner_lc',
  'gap_requests_created_by',
  'gap_requests_assigned',
  'gap_requests_bid',
  'bids_tenant_updated',
  'bid_references_ref',
  'outreach_tenant_created',
  'staffing_tenant_updated',
  'staffing_consultant_lc',
  // ATL-103: indexed, paged library reads
  'refs_t_upd_id',
  'refs_t_status_upd',
  'refs_t_owner_upd',
  'refs_t_pub_quality',
  'ref_tags_id',
  'manager_trust_email_lc',
  // ATL-104
  ...vx.INDEXES,
  ...ob.INDEXES, // ATL-20
  'profiles_email_lc',
  'profiles_subject_lc',
  // ATL-105: the stale scan pages the live stories by next_review
  'refs_next_review',
  // ATL-106: erasure, export and retention reach one person's rows by these
  'ref_people_id',
  'revisions_author',
  'invitations_email_lc',
  'invitations_source_lc',
  'invitations_created',
  'refs_t_upd_asc',
  'telemetry_persona',
  'voice_runs_persona',
  // ATL-125b
  'scim_users_tenant_oid',
  'scim_users_name_lc',
  // ATL-23: retention reads the oldest keys first
  'inbound_keys_created',
]);
function schemaAllowed(statement) {
  if (splitStatements(statement).length !== 1 || hasCreateAsSelect(statement)) return false;
  const words = leadingWords(statement);
  if (words[0] !== 'create') return false;
  if (words[1] === 'trigger') {
    const shape = sqlShape(statement);
    const named = some(NAMED_TRIGGERS, (name) => sqlShape(ownValue(MIGRATIONS, MIGRATION_KEYS, name)) === shape);
    return named === true;
  }
  if (words[1] === 'table') {
    let at = 2;
    if (words[at] === 'if' && words[at + 1] === 'not' && words[at + 2] === 'exists') at += 3;
    const name = words[at];
    return !!name && name !== 'audit_anchor' && name !== 'audit_checkpoint' && listedName(KNOWN_TABLES, name);
  }
  let at = 1;
  if (words[at] === 'unique') at++;
  if (words[at] !== 'index') return false;
  at++;
  if (!(words[at] === 'if' && words[at + 1] === 'not' && words[at + 2] === 'exists')) return false;
  at += 3;
  const index = words[at];
  const table = words[at + 2];
  if (words[at + 1] !== 'on' || table === 'audit' || table === 'audit_anchor' || table === 'audit_checkpoint') return false;
  return listedName(KNOWN_INDEXES, index) && listedName(KNOWN_TABLES, table);
}
// Named migrations. None of these target audit or audit_anchor. Triggers are named here, not accepted as free text.
export const MIGRATIONS = freezeMap({
  'invitations-tenant': 'ALTER TABLE invitations ADD COLUMN tenant TEXT',
  'refs-tenant': "ALTER TABLE refs ADD COLUMN tenant TEXT NOT NULL DEFAULT ''",
  'drop-refs-owner-local': 'DROP INDEX IF EXISTS refs_owner_local',
  'drop-manager-trust': 'DROP TABLE manager_trust',
  'rename-manager-trust': 'ALTER TABLE manager_trust_v2 RENAME TO manager_trust',
  'drop-staffing': 'DROP TABLE staffing',
  'rename-staffing': 'ALTER TABLE staffing_v2 RENAME TO staffing',
  'outreach-tenant': "ALTER TABLE outreach ADD COLUMN tenant TEXT NOT NULL DEFAULT ''",
  'outreach-directory-tenant': "ALTER TABLE outreach ADD COLUMN directory_tenant TEXT NOT NULL DEFAULT ''",
  'outreach-conversation': "ALTER TABLE outreach ADD COLUMN conversation_id TEXT NOT NULL DEFAULT ''",
  'outreach-idempotency': 'ALTER TABLE outreach ADD COLUMN idempotency_key TEXT',
  'drop-journey': 'DROP TABLE journey',
  'rename-journey': 'ALTER TABLE journey_v2 RENAME TO journey',
  'erasure-holds-tenant': 'ALTER TABLE erasure_holds ADD COLUMN tenant TEXT',
  'gap-tenant': "ALTER TABLE gap_requests ADD COLUMN tenant TEXT NOT NULL DEFAULT ''",
  'confirmation-tenant': "ALTER TABLE confirmation_requests ADD COLUMN tenant TEXT NOT NULL DEFAULT ''",
  'bids-tenant': "ALTER TABLE bids ADD COLUMN tenant TEXT NOT NULL DEFAULT ''",
  'bids-opportunity-ref': 'ALTER TABLE bids ADD COLUMN opportunity_ref TEXT', // ATL-122: { provider, id } of the CRM opportunity, nothing else
  'bids-crm-sent-digest': 'ALTER TABLE bids ADD COLUMN crm_sent_digest TEXT', // ATL-123 review: digest of the last CRM note the CRM accepted
  'bids-crm-sent-at': 'ALTER TABLE bids ADD COLUMN crm_sent_at TEXT', // ATL-123 review: when it was accepted
  'drop-profiles': 'DROP TABLE profiles',
  'rename-profiles': 'ALTER TABLE profiles_v2 RENAME TO profiles',
  'drop-profiles-v2': 'DROP TABLE profiles_v2',
  'scim-users-deactivated-at': 'ALTER TABLE scim_users ADD COLUMN deactivated_at TEXT', // ATL-125b follow-up 5 review: when active last flipped to false
  'directory-entra-oid': 'ALTER TABLE directory ADD COLUMN entra_oid TEXT', // review fix: the Entra oid a Graph row was fetched for; own-profile reads bind to it
  'drop-directory': 'DROP TABLE directory',
  'rename-directory': 'ALTER TABLE directory_v2 RENAME TO directory',
  'drop-directory-v2': 'DROP TABLE directory_v2',
  'drop-directory-imports': 'DROP TABLE directory_imports',
  'rename-directory-imports': 'ALTER TABLE directory_imports_v2 RENAME TO directory_imports',
  'drop-directory-imports-v2': 'DROP TABLE directory_imports_v2',
  'consent-no-update': "CREATE TRIGGER IF NOT EXISTS consent_receipts_no_update BEFORE UPDATE ON consent_receipts BEGIN SELECT RAISE(ABORT, 'consent receipts are append-only'); END",
  'consent-no-delete': "CREATE TRIGGER IF NOT EXISTS consent_receipts_no_delete BEFORE DELETE ON consent_receipts WHEN COALESCE((SELECT open FROM privacy_gate WHERE name = 'receipts'), 0) != 1 BEGIN SELECT RAISE(ABORT, 'consent receipts are append-only'); END",
  'consent-no-replace': "CREATE TRIGGER IF NOT EXISTS consent_receipts_no_replace BEFORE INSERT ON consent_receipts WHEN EXISTS (SELECT 1 FROM consent_receipts WHERE id = NEW.id) BEGIN SELECT RAISE(ABORT, 'consent receipts are append-only'); END",
  // Published Interaction Studio versions are immutable. The replace trigger closes INSERT OR REPLACE, whose implicit delete fires no delete trigger.
  'interaction-versions-no-update': "CREATE TRIGGER IF NOT EXISTS interaction_versions_no_update BEFORE UPDATE ON interaction_versions BEGIN SELECT RAISE(ABORT, 'interaction versions are append-only'); END",
  'interaction-versions-no-delete': "CREATE TRIGGER IF NOT EXISTS interaction_versions_no_delete BEFORE DELETE ON interaction_versions BEGIN SELECT RAISE(ABORT, 'interaction versions are append-only'); END",
  'interaction-versions-no-replace': "CREATE TRIGGER IF NOT EXISTS interaction_versions_no_replace BEFORE INSERT ON interaction_versions WHEN EXISTS (SELECT 1 FROM interaction_versions WHERE version = NEW.version) BEGIN SELECT RAISE(ABORT, 'interaction versions are append-only'); END",
});
const MIGRATION_KEYS = Object.freeze(Object.keys(MIGRATIONS));
const DUPLICATE = 0.9; // cosine similarity above which two references are flagged as the same or a related project
export const PRACTICES = { data_ai: 'Data & AI', web_app: 'Web & App Development', telecom: 'Telecom & Networks', sap_erp: 'SAP & ERP', cloud_infra: 'Cloud & Infrastructure', cybersecurity: 'Cybersecurity', transformation: 'Transformation & Strategy', engineering: 'Engineering & Industry' };

export const STATUSES = ['in_review', 'needs_work', 'changes_requested', 'awaiting_validation', 'published', 'admin_test', 'withdrawn'];
// Tony has not approved this sentence. It is one constant so the wording can change in one place.
export const PUBLICATION_CHANGE_REFUSED = 'That publication change is not allowed.';
// An erasure request holds a shared story for the DPO (subject-rights.js: withdrawn, erasure_pending_review), withdrawn from
// processing until the DPO decides (erasure-holds/:id/resolve): no new revision, rating or slides, no reinstate, no merge.
export const ERASURE_HOLD_REFUSED = 'This reference is held for the DPO after an erasure request.';
// ref_people is complete when the 'people' flag holds this value. '1' (before the swarm library fix) meant complete for live
// stories only: reindex dropped a merged-away story's rows. '2' means every stored story, merged-away ones included.
const PEOPLE_READY = '2';
const erasureHeld = row => !!row?.state?.erasure_pending_review;
// A write built from `before` (read before an await) is still about the same content: not merged or erased, same revision,
// and the same text and people. An erasure scrub changes the data or members in place without a new revision.
const sameStory = (before, now) => !!now && !now.merged_into && now.revision === before.revision && now.members === before.members
  && JSON.stringify(now.data) === JSON.stringify(before.data);
const REVIEW_DAYS = 180; // references are due for an update six months after their last change

// ATL-122: the optional link from the client to a CRM account. Lives inside `client`, so every path that masks or drops the client
// (forModel, anonymise, summary) drops it too. Absent or empty means unlinked and adds no key, so existing stories hash as before.
function clientRef(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  const ref = validCrmRef(raw);
  if (!ref) throw fail(400, 'The CRM account link is not valid.');
  return { ref };
}

// A browser may send jev.impact. That number is not stored. The record's impact is classify.impact(scores), the function the
// rater uses, over scores clamped to each dimension's own scale. Missing or unusable scores store null, including when the
// client sent a finite impact and no scores.
function clampedScores(scores) {
  if (!scores || typeof scores !== 'object' || Array.isArray(scores)) return null;
  const shaped = {};
  for (const key of Object.keys(DIMENSIONS)) {
    const score = obj(scores[key]).score;
    if (typeof score !== 'number' || !Number.isFinite(score)) return null;
    shaped[key] = { score: Math.min(DIMENSIONS[key].levels.length - 1, Math.max(0, score)) };
  }
  return shaped;
}
function impactFromScores(scores) {
  const shaped = clampedScores(scores);
  if (!shaped) return null;
  try { const value = scoreImpact(shaped); return Number.isFinite(value) ? value : null; } catch { return null; }
}
// Server-side bounds for everything a browser may send. Unknown fields are dropped.
export function cleanReference(raw) {
  raw = obj(raw);
  const d = obj(raw.details), r = raw.report ? obj(raw.report) : null, j = raw.jev ? obj(raw.jev) : null, v = obj(raw.validation);
  const answers = Array.isArray(raw.answers) ? raw.answers.slice(0, 6).map(a => para(a, 6000)) : [];
  while (answers.length < 6) answers.push('');
  const data = {
    title: str(raw.title, 140), stage: str(raw.stage, 60), sector: str(raw.sector, 100),
    consultant: { name: str(obj(raw.consultant).name, 100), role: str(obj(raw.consultant).role, 100) },
    client: { name: str(obj(raw.client).name, 120), location: str(obj(raw.client).location, 120), contact: str(obj(raw.client).contact, 120), ...clientRef(obj(raw.client).ref) },
    details: {
      projectId: str(d.projectId, 60), country: str(d.country, 60), start: str(d.start, 20), end: str(d.end, 20), duration: str(d.duration, 40),
      teamSize: Number.isInteger(d.teamSize) && d.teamSize > 0 && d.teamSize <= 10000 ? d.teamSize : null,
      teamRoles: list(d.teamRoles, 8, 60), technologies: list(d.technologies, 15, 60), deliverables: list(d.deliverables, 10, 160), serviceLines: list(d.serviceLines, 6, 60),
      consultants: (Array.isArray(d.consultants) ? d.consultants : []).slice(0, 20).map(c => ({ name: str(obj(c).name, 100), email: email(obj(c).email), role: str(obj(c).role, 100) })).filter(c => c.name || c.email),
      links: (Array.isArray(d.links) ? d.links : []).slice(0, 10).map(l => ({ label: str(obj(l).label, 100), url: https(obj(l).url) })).filter(l => l.url),
    },
    answers,
    report: r && str(r.headline, 120) ? { headline: str(r.headline, 120), summary: str(r.summary, 900),
      topics: Object.fromEntries(['context', 'contribution', 'approach', 'outcome', 'evidence', 'customer_relevance'].map(k => [k, str(obj(r.topics)[k], 900)])),
      highlights: list(r.highlights, 4, 200), gaps: list(r.gaps, 6, 200), follow_ups: list(r.follow_ups, 5, 200) } : null,
    jev: j && obj(j.primary).key ? { primary: { key: str(j.primary.key, 40), label: str(j.primary.label, 60) }, also: (Array.isArray(j.also) ? j.also : []).slice(0, 8).map(a => ({ key: str(obj(a).key, 40), label: str(obj(a).label, 60) })),
      impact: impactFromScores(j.scores), ...(clampedScores(j.scores) ? { scores: clampedScores(j.scores) } : {}) } : null,
    validation: { manager: { name: str(obj(v.manager).name, 100), email: email(obj(v.manager).email) }, managerStaff: v.managerStaff === true },
    sheet: raw.sheet && typeof raw.sheet === 'object' ? { oppId: str(obj(raw.sheet).oppId, 40), oppIdPending: obj(raw.sheet).oppIdPending === true, title: str(obj(raw.sheet).title, 140),
      exec: Object.fromEntries(['summary', 'teamSize', 'duration', 'price', 'contacts'].map(k => [k, para(obj(obj(raw.sheet).exec)[k], 1500)])),
      sections: Object.fromEntries(['industry', 'issue', 'scope', 'methodology', 'deliverables', 'tools', 'team', 'value'].map(k => [k, para(obj(obj(raw.sheet).sections)[k], 3000)])),
      file: { country: str(obj(obj(raw.sheet).file).country, 60), entity: ['HEMA', 'SOLLAN', 'ACT', 'CRO'].includes(obj(obj(raw.sheet).file).entity) ? obj(obj(raw.sheet).file).entity : '', entityCountry: str(obj(obj(raw.sheet).file).entityCountry, 60) },
      fileName: str(obj(raw.sheet).fileName, 240), confirmedAt: str(obj(raw.sheet).confirmedAt, 40) } : null,
    sources: (Array.isArray(raw.sources) ? raw.sources : []).slice(0, 20).map(s => ({ name: str(obj(s).name, 160), version: str(obj(s).version, 100), url: https(obj(s).url), excerpt: para(obj(s).excerpt, 1000) })).filter(s => s.name),
  };
  if (!data.title) throw Object.assign(new Error('A reference needs a title.'), { status: 400 });
  return data;
}

export async function hashOf(data) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}

// forModel no longer carries the consultant (WOW_ZERO_CONFIG §5.9). The people-facing views below are not model
// input, so they keep the record's consultant, own-client scrubbed exactly as forModel did before.
function withConsultant(m, data) {
  const own = clientScrub(data);
  return { ...m, consultant: { name: own(data.consultant?.name || ''), role: own(data.consultant?.role || '') } };
}

// Published view for people outside the record: client details removed and scrubbed from every text field.
// A one-word contact lead ("Dupont, CFO" -> "Dupont") is masked here under the contact rules (case-sensitive when short
// or a stoplist word, never a stoplist lead such as "Will"); clientScrub leaves it to recordText on model paths.
export function anonymise(data) {
  const lead = contactLead(data?.client?.contact), one = lead && !/\s/.test(lead) ? nameMatcher([lead], { contacts: true }) : null;
  const deep = v => typeof v === 'string' ? one(v, () => 'the client') : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
  const own = forModel({ ...data, sources: data.sources });
  const m = withConsultant(one ? deep(own) : own, data);
  m.details = { ...m.details, consultants: (data.details.consultants || []).map(c => ({ name: c.name, role: c.role })) };
  return m;
}

// What a reader without full access gets of a rating (docs/JEV_RATING.md §9.2): today's fields plus the engine; no
// per-dimension detail and no holds. A legacy object (no engine) is today's object, unchanged.
const QUALITY_PUBLIC = ['score', 'completeness', 'aiScore', 'status', 'clientValueClear', 'missing', 'issues', 'recommendations', 'summary', 'blockers', 'reviewedAt', 'model', 'readyScore', 'revision', 'engine'];
function publicQuality(q) {
  if (!q || !('engine' in q)) return q;
  return { ...Object.fromEntries(QUALITY_PUBLIC.filter(k => k in q).map(k => [k, q[k]])), jev: null, holds: [] };
}
// Numbers only (docs/JEV_RATING.md §7.5): never an id, title, client, hash, model name, text or key.
const defaultMetric = (name, values) => console.log(JSON.stringify({ atlas_metric: name, ...values }));
function reviewDeadline(budget, rater) {
  const name = budget === 'background' ? 'background' : 'interactive';
  const ms = Number(rater?.budgets?.[name]?.deadlineMs ?? BUDGETS[name].deadlineMs);
  return Number.isFinite(ms) && ms > 0 ? ms : BUDGETS[name].deadlineMs;
}
// The review agent uses the same deadline as the JEV budget for this call. complete() is not given a signal: a provider
// that ignores cancellation is abandoned here, and the review settles with "did not answer" instead of waiting.
function completeWithin(complete, ms) {
  return messages => new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(Object.assign(new Error('The review agent did not answer in time.'), { code: 'REVIEW_DEADLINE' })); } }, ms);
    Promise.resolve().then(() => complete(messages)).then(value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
      error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
  });
}
const waitAtMost = (p, ms) => new Promise(resolve => { const t = setTimeout(resolve, ms); p.then(() => { clearTimeout(t); resolve(); }, () => { clearTimeout(t); resolve(); }); });
// Without a key (fallback no_key) the audit text is today's, including when the review agent did not answer.
const auditDetail = q => `score ${q.score}, ${q.status}` + (q.engine === 'jev' ? ' · JEV' : q.escalatedFrom ? ' · review agent (second opinion)' : q.engine === 'rules' && q.fallbackReason !== 'no_key' ? ' · rules only' : '');

// Status is the publication reducer. Callers that already built the next state use this.
// A revision goes through publicationTransition({ type: 'revised' }) instead of writing the fields here.
const publicationLog = line => { try { console.warn(JSON.stringify(line)); } catch { /* logging never changes the status */ } };
export function deriveStatus(state) {
  const effect = publicationEffect(state);
  if (effect) publicationLog(effect);
  return publicationStatus(state);
}
// A rejected transition is logged and dropped. Callers must not read its state or status.
function malformedRow(id) {
  publicationLog({ atlas_metric: 'library', id: id ?? null, event: 'malformed_row' });
}
function readStoredStory(r) {
  let stored, data;
  try {
    stored = JSON.parse(r.state);
    data = JSON.parse(r.data);
  } catch {
    malformedRow(r.id);
    return null;
  }
  const viewed = readPublication(stored);
  // storedStatus is the column. CAS uses it. status may be the decoded value.
  return { ...r, data, state: viewed.state, status: viewed.status == null ? r.status : viewed.status, storedStatus: r.status };
}

export function acceptPublication(result, event) {
  if (!result || result.ok === false || result.rejection) {
    if (result?.rejection) publicationLog(result.rejection);
    return null;
  }
  const effect = publicationEffect(result.state, event);
  if (effect) publicationLog(effect);
  return result;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS refs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, local_id TEXT, title TEXT, status TEXT, revision INTEGER, content_hash TEXT,
    practice TEXT, industry TEXT, country TEXT, manager_email TEXT, members TEXT, quality_score INTEGER, created_at TEXT, updated_at TEXT, updated_by TEXT,
    next_review TEXT, merged_into TEXT, data TEXT, state TEXT, embedding TEXT, tenant TEXT NOT NULL DEFAULT '')`,
  'CREATE TABLE IF NOT EXISTS revisions (id TEXT, revision INTEGER, data TEXT, author TEXT, at TEXT, PRIMARY KEY (id, revision))',
  'CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, actor TEXT, action TEXT, at TEXT, detail TEXT)',
  `CREATE TABLE IF NOT EXISTS invitations (id TEXT PRIMARY KEY, email TEXT, project_id TEXT, title TEXT, reason TEXT, slot TEXT, reference_id TEXT,
    status TEXT, created_at TEXT, source TEXT, tenant TEXT)`,
  // ATL-23: one row per Idempotency-Key of an inbound call (src/inbound-keys.js). Hashes, a status and a time; never a body or a name.
  `CREATE TABLE IF NOT EXISTS inbound_keys (tenant TEXT NOT NULL, source TEXT NOT NULL, key TEXT NOT NULL, body_hash TEXT NOT NULL, status TEXT NOT NULL,
    response_status INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE (tenant, source, key))`,
  // ATL-105: periodic jobs run in small resumable batches from the Durable Object alarm (maintenance.js).
  'CREATE TABLE IF NOT EXISTS maintenance_jobs (name TEXT PRIMARY KEY, cursor TEXT NOT NULL DEFAULT \'\', next_at TEXT NOT NULL, last_ok TEXT, last_error TEXT NOT NULL DEFAULT \'\', runs INTEGER NOT NULL DEFAULT 0, scope TEXT NOT NULL DEFAULT \'\')',
];

function migrateManagerTrust(lib) {
  const exists = lib.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'manager_trust'")[0];
  const create = `CREATE TABLE manager_trust_v2 (
    owner TEXT NOT NULL, email TEXT NOT NULL, source TEXT, tenant TEXT NOT NULL DEFAULT '', at TEXT,
    PRIMARY KEY (owner, email, tenant))`;
  if (!exists) { lib.exec(create.replace('manager_trust_v2', 'manager_trust')); return; }
  const pk = lib.rows("SELECT name FROM pragma_table_info('manager_trust') WHERE pk > 0 ORDER BY pk").map(r => r.name);
  if (pk.join(',') === 'owner,email,tenant') return;
  const cols = lib.rows("SELECT name FROM pragma_table_info('manager_trust')").map(r => r.name);
  lib.exec(create);
  const tenantSql = cols.includes('tenant') ? "COALESCE(tenant, '')" : "''";
  return () => {
    lib.recorded(() => {
      lib.exec(`INSERT INTO manager_trust_v2 (owner, email, source, tenant, at)
        SELECT owner, email, source, ${tenantSql}, at FROM manager_trust`);
      lib.log('schema', 'atlas', 'schema copy', 'manager_trust');
    });
    Library.migrate(lib, 'drop-manager-trust');
    Library.migrate(lib, 'rename-manager-trust');
  };
}
function migrateStoryTenant(lib) {
  const cols = lib.rows("SELECT name FROM pragma_table_info('refs')").map(r => r.name);
  let copy = false;
  if (cols.length && !cols.includes('tenant')) {
    Library.migrate(lib, 'refs-tenant');
    copy = true;
  }
  const idx = lib.rows("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'refs_owner_local'")[0]?.sql || '';
  if (!idx.includes('tenant')) {
    Library.migrate(lib, 'drop-refs-owner-local');
    lib.exec('CREATE UNIQUE INDEX IF NOT EXISTS refs_owner_local ON refs(owner, local_id, tenant)');
  }
  if (!copy) return null;
  return () => {
    const pending = lib.rows("SELECT COUNT(*) AS n FROM refs WHERE COALESCE(json_extract(state, '$.tenant'), '') != ''")[0].n;
    if (!pending) return;
    lib.recorded(() => {
      lib.exec("UPDATE refs SET tenant = COALESCE(json_extract(state, '$.tenant'), '')");
      lib.log('schema', 'atlas', 'schema copy', 'refs tenant');
    });
  };
}
function defaultNow() {
  const out = clockIso();
  if (typeof out !== 'string') throw Object.assign(fail(500, 'The clock is not a finite time.'), { code: 'SQL_DOOR' });
  return out;
}
// ATL-103: facet and analytics counts. One shape for the cached SQL counts and for the rows added by hand.
function newAgg() {
  const m = {};
  for (const k of ['status', 'country', 'industry', 'practice', 'service', 'tech', 'consultant', 'client']) m[k] = new Map();
  return { visible: 0, published: 0, m, cov: new Map() };
}
function cloneAgg(a) {
  const m = {};
  for (const k of Object.keys(a.m)) m[k] = new Map(a.m[k]);
  return { visible: a.visible, published: a.published, m, cov: new Map(a.cov) };
}
function tally(agg, r) {
  agg.visible++;
  if (r.status === 'published') agg.published++;
  for (const [kind, value, n] of storyTags(r)) {
    if (kind === 'cov') agg.cov.set(value, (agg.cov.get(value) || 0) + n);
    else if (agg.m[kind]) agg.m[kind].set(value, (agg.m[kind].get(value) || 0) + n);
  }
}
function facetsOf(agg) {
  const obj = m => Object.fromEntries([...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  return { status: obj(agg.m.status), practice: obj(agg.m.practice), country: obj(agg.m.country), industry: obj(agg.m.industry), serviceLines: obj(agg.m.service), technologies: obj(agg.m.tech) };
}

// ATL-114: the verdict of the SQL text guard for one statement under one door, as data: { refuse, mutating, pre, post, receipt }.
// `refuse` is checked first. For a mutating statement `pre` is checked, then that a write is open, then `post`. Each refusal is
// { code, message }. Nothing here reads Library state apart from the arguments, so the verdict can be cached per statement.
const GUARD_CACHE_ENTRIES = 2000, GUARD_CACHE_MAX_SQL = 4096;
const DOOR_REFUSAL = Object.freeze({ code: 'SQL_DOOR', message: 'This statement is not allowed.' });
const MULTI_REFUSAL = Object.freeze({ code: 'SQL_MULTI', message: 'A SQL write must be one statement.' });
export function guardOf(sql, kind, reason, migration, sqlHandle) {
  const done = (refuse, rest = {}) => Object.freeze({ refuse, mutating: false, pre: null, post: null, receipt: false, ...rest });
  // Preparing a pragma assignment runs it. Classify the whole string first.
  // A named parameter is refused before the statement boundary, so a TCL suffix
  // that hides a second statement is SQL_DOOR rather than a later code.
  if (namedVariable(sql) || unclosedLexeme(sql) || explainThenMore(sql)) return done(DOOR_REFUSAL);
  if (refusePragma(sql, kind)) return done(DOOR_REFUSAL);
  if (kind === 'recorded' && recordedEarly(sql)) return done({ code: 'SQL_DOOR', message: 'A recorded write cannot change audit or consent receipts.' });
  // The boundary is the text SQLite prepared. The hand counter is not the authority.
  // Workerd's sql.exec does not return that tail, so a missing parser refuses a leftover semicolon.
  let tail = null;
  if (typeof sqlHandle?.statementTail === 'function') {
    try { tail = sqlHandle.statementTail(sql); }
    catch { tail = null; }
  }
  if (typeof tail !== 'string') tail = sqliteRemainder(sql);
  // A real prepare boundary is one statement. Without it, a semicolon that is
  // not one of the three consent triggers is not a proven statement, and a
  // statement is a read only when the explained text is itself a read.
  const fallback = typeof tail !== 'string';
  const listedTrigger = consentTrigger(sql);
  if (!fallback) {
    let extra = false;
    for (let i = 0; tail && i < tail.length; i++) if (tail[i] === ';') extra = true;
    if (!remainderIsNoise(tail) || (extra && bareSemicolon(sql) && !listedTrigger)) return done(MULTI_REFUSAL);
  } else if ((bareSemicolon(sql) || unparsedTail(sql)) && !listedTrigger) {
    return done(MULTI_REFUSAL);
  }
  if (splitStatements(sql).length !== 1 && !listedTrigger) return done(MULTI_REFUSAL);
  if (alwaysBlocked(sql)) return done(DOOR_REFUSAL);
  if (!(isMutatingStatement(sql) || hiddenWrite(sql) || (fallback && !provenRead(sql)))) return done(null);
  let pre = null, post = null;
  if (pragmaSetter(sql) && kind !== 'schema' && kind !== 'registered') pre = DOOR_REFUSAL;
  else if (isCreateTrigger(sql) && kind !== 'schema' && kind !== 'registered') pre = { code: 'SCHEMA_DML', message: 'A trigger is installed only by schema.' };
  if (kind === 'recorded' && recordedForbidden(sql)) post = { code: 'SQL_DOOR', message: 'A recorded write cannot change audit or consent receipts.' };
  else if (kind === 'schema' && !pragmaSetter(sql) && !schemaAllowed(sql)) post = { code: 'SCHEMA_DML', message: 'Schema accepts named CREATE TABLE and CREATE INDEX only.' };
  else if (kind === 'housekeeping' && !housekeepingAllowed(reason, sql)) post = { code: 'HOUSEKEEPING_SQL', message: 'That housekeeping statement is not allowed.' };
  else if (kind === 'registered' && sqlShape(sql) !== sqlShape(migration)) post = { code: 'SCHEMA_DML', message: 'That migration is not registered.' };
  return done(null, { mutating: true, pre, post, receipt: receiptInsert(sql) });
}

export class Library {
  // Door flags are private. A callback cannot read or replace them.
  // open, receiptOnly, and appended are copied into locals at the check, so a getter cannot flip the decision.
  // The driver is a private field. It is not stored in a WeakMap.
  #state = { open: 0, kind: '', reason: '', auditTx: 0, appended: false, receiptOnly: true, migration: '', chain: null, bad: null, snap: null, indexed: false, profiles: false };
  #sql;
  #meter = null; // ATL-113: { statements, rows } counted by exec for the sampled request metric; null when not observed
  // services: outbound adapters for feature modules ({ teams } in production; empty in tests and local runs).
  // rater: rating.storyRater(env) (null: no JEV); metric(name, values): numbers only (default: one console.log line).
  constructor(sql, { now = defaultNow, newId = () => crypto.randomUUID().replace(/-/g, ''), complete = null, embed = null, readyScore = READY_SCORE, model = '', services = {},
    rater = null, metric = defaultMetric, transactionSync = null, auditKey = '', dbId = '', vectors = null, vectorDimensions = 1024, vectorWake = null, outboxTargets = REGISTERED_TARGETS } = {}) {
    if (auditKey == null) throw Object.assign(fail(503, 'LOG_SALT is not set.'), { code: 'LOG_SALT' });
    this.#sql = sql;
    const atomic = typeof transactionSync === 'function' ? transactionSync : (typeof sql?.transactionSync === 'function' ? sql.transactionSync.bind(sql) : null);
    // One synchronous transaction for a business write and its audit line. A 409 or a 503 rolls both back.
    // An inner call joins the open transaction. There is no await inside it: a returned promise is a mistake.
    // Without a real transaction the property stays null, so a caller that cannot be atomic still refuses.
    // The door opens inside the transaction, so exec can write and a throw rolls the write back.
    // A nested call joins this transaction and cannot turn the checkpoint off.
    // The anchor moves for every recorded append while the chain is healthy, including a consent receipt.
    // It stays put only when the chain is already damaged and every write was a consent receipt.
    const recorded = (fn) => {
      if (typeof fn !== 'function') throw fail(500, 'A library write needs a function.');
      const state = this.#state;
      if (state.auditTx) return this.#enter(fn, 'recorded');
      if (typeof this._atomic !== 'function') throw fail(503, 'Atomic library writes need storage.transactionSync.');
      const run = () => {
        const sql = this.#sql;
        const ready = auditReady(sql);
        // ATL-101: one tail check before the body and one after it. beginAudit verifies the checkpoint row and any row
        // after it (none, normally) and, for a database with no checkpoint yet, builds it from one full walk. The
        // appends inside the body continue from that tip. The end check covers the rows the body appended, and the
        // checkpoint then moves to the new tail in this same transaction. The whole chain is verified nightly
        // (dailyChain). state.bad holds a failed begin check: log() then refuses with its reason.
        const first = ready ? beginAudit(sql, this.auditKey, this.dbId) : null;
        const healthy = ready && first.ok;
        state.chain = healthy && first.checked > 0 ? { tip: { seq: first.seq, hash: first.head } } : null;
        state.bad = ready && !healthy ? first : null;
        state.appended = false;
        state.receiptOnly = true;
        const result = this.#enter(fn, 'recorded');
        const appended = state.appended === true;
        const receiptOnly = state.receiptOnly === true;
        let now = null;
        const current = () => {
          if (now === null) {
            now = verifyTail(sql, this.auditKey, this.dbId, { strict: false });
            if (now.noCheckpoint) now = anchoredVerdict(sql, verifyChain(sql, this.auditKey, this.dbId)); // no keyed row to checkpoint
          }
          return now;
        };
        if (ready && receiptOnly !== true) {
          let verdict;
          try { verdict = current(); }
          catch { verdict = { ok: false }; }
          if (!verdict || verdict.ok !== true) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: 'CHAIN_DAMAGED' });
        }
        if (ready && !healthy && !receiptOnly) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: 'CHAIN_DAMAGED' });
        if (appended && healthy) {
          const verdict = current();
          if (!verdict.ok) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: verdict.reason });
          if (verdict.checkpoint) moveCheckpoint(sql, this.auditKey, this.dbId, verdict);
          else checkpointHead(sql, this.auditKey, this.dbId, verdict);
        }
        return result;
      };
      state.auditTx = 1;
      try { return this._atomic(run); }
      finally { state.auditTx = 0; state.chain = null; state.bad = null; }
    };
    // ATL-104: vectors is the Vectorize binding (env.VECTORS) or null; dimensions are those of EMBED_MODEL (bge-m3: 1024).
    this.outboxTargets = Object.freeze((Array.isArray(outboxTargets) ? outboxTargets : []).filter(t => t && /^[a-z][a-z0-9-]{0,31}$/.test(String(t.name))).map(t => ({ name: String(t.name), deliver: t.deliver }))); // ATL-20
    Object.assign(this, { vectors: vectors || null, vectorDimensions: Number(vectorDimensions) || 1024, vectorWake: typeof vectorWake === 'function' ? vectorWake : null });
    Object.assign(this, { newId, complete, embed, readyScore, model, services, rater, metric, _atomic: atomic, recorded, transactionSync: typeof atomic === 'function' ? recorded : null, auditKey, dbId: String(dbId ?? '') });
    Object.defineProperty(this, 'now', { value: now, writable: false, enumerable: true, configurable: false });
    this.aggCache = new Map(); // ATL-103: facet and analytics counts per tenant and scope, 5 minutes, cleared by every story write
    this.inflight = new Map(); // `${id}:${revision}` -> { gen, engine, first, all }: one rating per revision at a time
    let trustCopy = null;
    let storyCopy = null;
    this.schema(() => {
      for (const q of SCHEMA) this.exec(q);
      const refCols = this.rows("SELECT name FROM pragma_table_info('refs')").map(r => r.name);
      if (refCols.includes('tenant')) this.exec('CREATE UNIQUE INDEX IF NOT EXISTS refs_owner_local ON refs(owner, local_id, tenant)');
      trustCopy = migrateManagerTrust(this);
    });
    ensureChain(this.#sql, this.auditKey, this.transactionSync, this.dbId);
    const inv = this.rows("SELECT name FROM pragma_table_info('invitations')").map(r => r.name);
    if (inv.length && !inv.includes('tenant')) this.#registered('invitations-tenant');
    this.schema(() => {
      this.exec("CREATE UNIQUE INDEX IF NOT EXISTS invitations_open_scope ON invitations(email, reason, project_id, reference_id, tenant) WHERE status IN ('open', 'scheduled')");
    });
    this.schema(() => { storyCopy = migrateStoryTenant(this); });
    if (typeof trustCopy === 'function') trustCopy();
    if (typeof storyCopy === 'function') storyCopy();
    // After both table copies: a drop of the old table would take an earlier index with it.
    this.schema(() => {
      this.exec("CREATE INDEX IF NOT EXISTS refs_live_tenant ON refs(lower(COALESCE(tenant, '')), updated_at DESC) WHERE merged_into IS NULL");
      this.exec('CREATE INDEX IF NOT EXISTS manager_trust_owner_lc ON manager_trust(lower(owner), lower(email))');
      this.exec('CREATE INDEX IF NOT EXISTS refs_next_review ON refs(next_review, id) WHERE merged_into IS NULL'); // ATL-105: the stale scan
      this.exec('CREATE INDEX IF NOT EXISTS inbound_keys_created ON inbound_keys(created_at)'); // ATL-23: the retention sweep
      // ATL-103: every list branch is newest first on one of these, so a page reads a page, never the tenant.
      this.exec("CREATE INDEX IF NOT EXISTS refs_t_upd_id ON refs(lower(COALESCE(tenant, '')), updated_at DESC, id DESC) WHERE merged_into IS NULL");
      this.exec("CREATE INDEX IF NOT EXISTS refs_t_status_upd ON refs(lower(COALESCE(tenant, '')), status, updated_at DESC, id DESC) WHERE merged_into IS NULL");
      this.exec("CREATE INDEX IF NOT EXISTS refs_t_owner_upd ON refs(lower(COALESCE(tenant, '')), lower(owner), updated_at DESC, id DESC) WHERE merged_into IS NULL");
      this.exec("CREATE INDEX IF NOT EXISTS refs_t_pub_quality ON refs(lower(COALESCE(tenant, '')), status, COALESCE(quality_score, 0) DESC, updated_at DESC, id DESC) WHERE merged_into IS NULL");
      this.exec("CREATE INDEX IF NOT EXISTS manager_trust_email_lc ON manager_trust(lower(email), lower(COALESCE(tenant, '')), lower(owner))");
      this.exec('CREATE TABLE IF NOT EXISTS ref_tags (tenant TEXT NOT NULL, kind TEXT NOT NULL, pub INTEGER NOT NULL, value TEXT NOT NULL, id TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (tenant, kind, pub, value, id)) WITHOUT ROWID');
      this.exec('CREATE INDEX IF NOT EXISTS ref_tags_id ON ref_tags(id)');
      this.exec('CREATE TABLE IF NOT EXISTS ref_terms (term TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (term, id)) WITHOUT ROWID');
      this.exec('CREATE TABLE IF NOT EXISTS ref_index (id TEXT PRIMARY KEY, terms TEXT NOT NULL)');
      this.exec('CREATE TABLE IF NOT EXISTS ref_index_state (name TEXT PRIMARY KEY, value TEXT)');
      for (const q of vx.DDL) this.exec(q); // ATL-104
      for (const q of ob.DDL) this.exec(q); // ATL-20
      for (const q of tr.DDL) this.exec(q); // ATL-107
      for (const q of mg.DDL) this.exec(q); // ATL-108
      // ATL-106: derived, rebuilt from refs like the other ref_ tables. Erasure and the export read it; retention pages refs by updated_at.
      this.exec('CREATE TABLE IF NOT EXISTS ref_people (email TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (email, id)) WITHOUT ROWID');
      this.exec('CREATE INDEX IF NOT EXISTS ref_people_id ON ref_people(id)');
      this.exec('CREATE INDEX IF NOT EXISTS revisions_author ON revisions(author)');
      this.exec('CREATE INDEX IF NOT EXISTS invitations_email_lc ON invitations(lower(email))');
      this.exec('CREATE INDEX IF NOT EXISTS invitations_source_lc ON invitations(lower(source))');
      this.exec('CREATE INDEX IF NOT EXISTS invitations_created ON invitations(created_at)');
      this.exec("CREATE INDEX IF NOT EXISTS refs_t_upd_asc ON refs(lower(COALESCE(tenant, '')), updated_at, id)");
      for (const q of cn.DDL) this.exec(q); // ATL-114
    });
    // A new database has nothing to index. An older one is indexed in chunks (backfillIndex) and read the old way until then.
    if (!this.rows('SELECT 1 AS x FROM refs LIMIT 1')[0] && !this.rows("SELECT 1 AS x FROM ref_index_state WHERE name = 'complete'")[0]) this.housekeeping('ref-index', () => { this.exec(IDX.mark, 'complete', '1'); this.exec(IDX.mark, 'people', PEOPLE_READY); });
    if (!this.rows('SELECT 1 AS x FROM refs LIMIT 1')[0] && !this.rows("SELECT 1 AS x FROM ref_index_state WHERE name = 'names_complete'")[0]) this.housekeeping('ref-index', () => cn.markComplete(this)); // ATL-114
  }

  // A mutating statement needs one of the three doors. Reads do not. The one raw exec is below.
  // Callers outside Library use these three because the raw handle is private.
  // chainVerdict: privacy.js records a receipt only when the chain is healthy, and profile.js does the same for a directory import. auditLines uses it too.
  // rewriteAudit: subject-rights.js and retention.js pass a tombstone and the row numbers. A predicate is refused.
  // dailyChain: library-routes.js is the daily check.
  chainVerdict() {
    const sql = this.#sql, state = this.#state;
    // ATL-101: the checkpoint row and the rows after it. Inside a write the appended rows are that tail; outside one
    // there must be none. A database with no checkpoint yet gets the full walk, as before.
    const t = verifyTail(sql, this.auditKey, this.dbId, { strict: !state.auditTx });
    return t.noCheckpoint ? anchoredVerdict(sql, verifyChain(sql, this.auditKey, this.dbId)) : t;
  }
  rewriteAudit(pseudonym, seqs) {
    const rows = Array.isArray(seqs) ? seqs : null;
    const badRow = !rows || some(rows, (n) => !Number.isInteger(n) || n < 1) !== false;
    if (typeof pseudonym !== 'string' || isTombstoneActor(pseudonym) !== true || badRow) {
      throw Object.assign(fail(500, 'An audit erasure needs a tombstone and the row numbers.'), { code: 'AUDIT_ERASURE' });
    }
    const want = new Set(rows);
    return this.recorded(() => {
      const known = this.#state.chain ? verifyTail(this.#sql, this.auditKey, this.dbId, { strict: false }) : null;
      const result = rewriteRows(this.#sql, row => want.has(Number(row.seq)) ? { actor: pseudonym, detail: '' } : null, this.auditKey, this.dbId, known, [...want]);
      if (result.changed && !result.refused) this.log('audit', 'privacy', 'audit erasure', String(result.changed));
      return result;
    });
  }
  // The nightly full verification, in slices of `slice` rows (50,000), each its own transaction with a stored cursor, so a
  // restart resumes. Up to `maxSlices` run per call (ATL-105 moves this to alarms, one slice each). `witnesses` holds the
  // {n, head} of every slice that passed: the caller writes them to the security log, outside this database.
  dailyChain({ slice = 50000, maxSlices = 20 } = {}) {
    const witnesses = [];
    let r;
    for (let i = 0; i < maxSlices; i++) {
      const run = () => verifyNightly(this.#sql, this.auditKey, this.dbId, { slice });
      r = typeof this._atomic === 'function' ? this._atomic(run) : run();
      if (r.ok && r.checked > 0 && r.head) witnesses.push({ n: r.checked, head: r.head });
      if (r.done !== false) break;
    }
    return { ...r, witnesses };
  }
  chainStatus() {
    return checkpointStatus(this.#sql, this.auditKey, this.dbId);
  }
  // ATL-105: the one way out of a sticky damaged state. The flag clears and the audit line is written in one transaction, so a
  // refused line leaves the flag set. `reason` is the admin's text (kept in the audit line, never in the security log).
  acknowledgeChain(user, reason) {
    if (user?.role !== 'admin') throw fail(403, 'Only a verified admin can acknowledge chain damage.');
    const text = trim(String(reason ?? '')).slice(0, 200);
    if (!text) throw fail(400, 'A reason is required.');
    if (typeof this._atomic !== 'function') throw fail(503, 'Atomic library writes need storage.transactionSync.');
    return this._atomic(() => {
      const r = acknowledgeDamage(this.#sql, this.auditKey, this.dbId);
      if (!r.ok) throw Object.assign(fail(409, r.reason === 'ACK_NOT_VERIFIED' ? 'The chain has not verified clean since the damage. Wait for the next full pass.' : 'There is no chain damage to acknowledge.'), { code: r.reason });
      // The flag just cleared inside this transaction, so recorded() (which would open a second one) is not used: the same steps
      // run by hand. The tail check, one audit line, then the checkpoint moves to the new tail.
      const state = this.#state;
      state.auditTx = 1; state.bad = null; state.appended = false; state.receiptOnly = true;
      try {
        const begin = verifyTail(this.#sql, this.auditKey, this.dbId, { strict: true });
        if (!begin.ok) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: begin.reason || 'CHAIN_DAMAGED' });
        state.chain = begin.checked > 0 ? { tip: { seq: begin.seq, hash: begin.head } } : null;
        this.log('chain', user.email, 'chain acknowledged', text);
        const end = verifyTail(this.#sql, this.auditKey, this.dbId, { strict: false });
        if (!end.ok) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: end.reason || 'CHAIN_DAMAGED' });
        moveCheckpoint(this.#sql, this.auditKey, this.dbId, end);
      } finally { state.auditTx = 0; state.chain = null; state.bad = null; }
      return { acknowledged: true, was: r.was, seq: r.seq, head: r.head, reasonLength: text.length };
    });
  }
  #enter(fn, kind) {
    if (typeof fn !== 'function') throw fail(500, 'A library write needs a function.');
    const state = this.#state;
    const prevKind = state.kind;
    const prevOpen = state.open;
    if (kind) state.kind = kind;
    state.open = prevOpen + 1;
    try {
      const result = fn();
      if (result && typeof result.then === 'function') throw fail(500, 'A library write cannot await inside its audit transaction.');
      return result;
    } finally {
      state.open = prevOpen;
      state.kind = prevKind;
    }
  }
  static migrate(lib, name) {
    return lib.#registered(name);
  }
  #registered(name) {
    const statement = ownValue(MIGRATIONS, MIGRATION_KEYS, name);
    if (typeof statement !== 'string') throw Object.assign(fail(500, 'That migration is not registered.'), { code: 'SCHEMA_DML' });
    const apply = () => {
      const state = this.#state;
      const prev = state.migration;
      state.migration = statement;
      try { this.#enter(() => { this.exec(statement); }, 'registered'); }
      finally { state.migration = prev; }
    };
    // A caller that already opened recorded writes the one line for the whole rebuild.
    if (this.#state.auditTx) return apply();
    return this.recorded(() => {
      apply();
      this.log('schema', 'atlas', 'schema migration', name);
    });
  }
  // ATL-114: statements are mostly constant strings, so the verdict of the text guard is cached per (door, statement). It is a function of
  // those and of the SQL handle's statementTail only; a throw inside guardOf is never cached. Bounded: cleared when it is full.
  #guardCache = new Map(); #guardCount = 0;
  #guard(sql, kind, reason, migration) {
    if (sql.length > GUARD_CACHE_MAX_SQL) return guardOf(sql, kind, reason, migration, this.#sql);
    const door = kind === 'housekeeping' ? 'h\0' + reason : kind === 'registered' ? 'r\0' + migration : String(kind);
    let inner = this.#guardCache.get(door);
    const hit = inner?.get(sql);
    if (hit) return hit;
    const v = guardOf(sql, kind, reason, migration, this.#sql);
    if (this.#guardCount >= GUARD_CACHE_ENTRIES) { this.#guardCache.clear(); this.#guardCount = 0; inner = undefined; }
    if (!inner) this.#guardCache.set(door, inner = new Map());
    inner.set(sql, v); this.#guardCount++;
    return v;
  }
  // Test seam: the cached verdict, and the uncached one it must equal.
  guardVerdict(sql, kind, reason, migration) { return this.#guard(sql, kind, reason, migration); }
  guardCacheSize() { return this.#guardCount; }
  exec(statement, ...params) {
    if (typeof statement !== 'string') throw Object.assign(fail(500, 'A SQL write must be a string.'), { code: 'SQL_TEXT' });
    const sql = statement;
    const state = this.#state;
    const open = state.open;
    const kind = state.kind;
    const reason = state.reason;
    const migration = state.migration;
    // ATL-114: the verdict on the statement text is cached per distinct statement (see guardOf). Only "is a write open" is read live.
    const v = this.#guard(sql, kind, reason, migration);
    if (v.refuse) throw Object.assign(fail(500, v.refuse.message), { code: v.refuse.code });
    if (v.mutating) {
      if (v.pre) throw Object.assign(fail(500, v.pre.message), { code: v.pre.code });
      if (!open) throw Object.assign(fail(500, 'A SQL write must run inside recorded, housekeeping, or schema.'), { code: 'SQL_DOOR' });
      if (v.post) throw Object.assign(fail(500, v.post.message), { code: v.post.code });
      if (!v.receipt) state.receiptOnly = false;
    }
    const _sql = this.#sql;
    const consentFull = kind === 'housekeeping' && reason === 'consent-retention' && sqlShape(sql) === sqlShape(CONSENT_DELETE);
    const consentSlice = kind === 'housekeeping' && reason === 'consent-retention' && sqlShape(sql) === sqlShape(CONSENT_SLICE);
    const consentSweep = consentFull || consentSlice;
    if (consentSweep) {
      const verdict = this.chainVerdict();
      if (!verdict.ok) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: 'CHAIN_DAMAGED' });
      // The sweep's one audit line continues from the verified tip instead of walking the chain again (ATL-101).
      const tipSeq = verdict.seq ?? verdict.verifiedSeqs?.[verdict.checked - 1];
      if (!this.#state.chain && tipSeq != null && verdict.checked > 0) this.#state.chain = { tip: { seq: Number(tipSeq), hash: verdict.head } };
    }
    // The cutoff is always this clock minus the policy period. A slice takes only its cursor and its page size from the caller (1 to 5000).
    const page = Math.min(5000, Math.max(1, Math.trunc(Number(params[1])) || 1));
    const bound = consentSlice ? [String(params[0] ?? ''), page, consentCutoff(this.now())] : (consentFull ? [consentCutoff(this.now())] : params);
    const prior = consentFull ? Number(this.rows('SELECT COUNT(*) AS n FROM consent_receipts')[0].n) : 0;
    const result = _sql.exec(sql, ...bound);
    if (consentSweep) {
      const gone = consentSlice ? Number(this.rows('SELECT changes() AS n')[0].n) : prior - Number(this.rows('SELECT COUNT(*) AS n FROM consent_receipts')[0].n);
      this.log('privacy', 'atlas', 'consent retention', String(gone));
      let checkpoint = verifyTail(this.#sql, this.auditKey, this.dbId, { strict: false });
      if (checkpoint.ok) moveCheckpoint(this.#sql, this.auditKey, this.dbId, checkpoint);
      else if (checkpoint.noCheckpoint) checkpoint = checkpointHead(this.#sql, this.auditKey, this.dbId);
      if (!checkpoint.ok) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: checkpoint.reason || 'CHAIN_DAMAGED' });
    }
    const m = this.#meter;
    if (!m) return result;
    m.statements++; // ATL-113: the cursor is returned as is apart from counting the rows toArray hands back (rowsRead when the platform reports it)
    return { toArray: () => { const r = result.toArray(); m.rows += Number.isFinite(result.rowsRead) && result.rowsRead >= r.length ? result.rowsRead : r.length; return r; },
      one: () => result.one(), next: () => result.next(), [Symbol.iterator]: () => result[Symbol.iterator](), rowsRead: result.rowsRead, rowsWritten: result.rowsWritten };
  }
  observe(meter) { this.#meter = meter && typeof meter === 'object' ? meter : null; } // ATL-113
  schema(fn) {
    return this.#enter(fn, 'schema');
  }
  // The reason selects a fixed list of statements. A call already inside a door joins it.
  // Consent retention opens one transaction for the gate, the delete, and the audit line.
  // Other reasons do not start a transaction.
  housekeeping(reason, fn) {
    const name = trim(String(reason || '')) || '';
    if (!ownValue(HOUSEKEEPING, HOUSE_KEYS, name)) throw Object.assign(fail(500, 'That housekeeping reason is not allowed.'), { code: 'HOUSEKEEPING_SQL' });
    const state = this.#state;
    const prev = state.reason;
    state.reason = name;
    try {
      if (name === 'consent-retention' && !state.auditTx) {
        if (typeof this._atomic !== 'function') throw fail(503, 'Atomic library writes need storage.transactionSync.');
        state.auditTx = 1;
        try { return this._atomic(() => this.#enter(fn, 'housekeeping')); }
        finally { state.auditTx = 0; state.chain = null; }
      }
      return this.#enter(fn, 'housekeeping');
    } finally { state.reason = prev; }
  }

  rows(q, ...p) { return this.exec(q, ...p).toArray(); }
  row(id) {
    const r = this.rows('SELECT * FROM refs WHERE id = ?', String(id || ''))[0];
    return r ? readStoredStory(r) : null;
  }
  columnState(id) {
    const r = this.rows('SELECT state FROM refs WHERE id = ?', String(id || ''))[0];
    if (!r) return null;
    try { return JSON.parse(r.state); } catch { return null; }
  }
  log(id, actor, action, detail = '') {
    const state = this.#state;
    if (!state.auditTx) return this.recorded(() => this.log(id, actor, action, detail));
    if (this.auditKey == null) throw fail(503, 'LOG_SALT is not set.');
    // A begin check that failed is not walked again: the same refusal, with the reason it found (ATL-101).
    if (state.bad) throw Object.assign(fail(409, 'The audit chain is tampered.'), { code: state.bad.reason });
    appendAudit(this.#sql, { id, actor, action, at: this.now(), detail: String(detail).slice(0, 300) }, this.auditKey, this.dbId, state.chain?.tip ?? null);
    state.appended = true;
    if (String(action) !== 'consent receipt') state.receiptOnly = false;
  }
  // An invitation or card action may name a story. The audit id is that story only when the story's stored tenant
  // is the caller's tenant. A foreign id is not an audit target.
  auditId(refId, tenant) {
    const id = String(refId || '');
    if (!id) return 'library';
    const row = this.row(id);
    const stored = String(row?.tenant || row?.state?.tenant || '').toLowerCase();
    return row && stored === String(tenant || '').toLowerCase() ? id : 'library';
  }
  auditFor(user, refId, tenant) {
    const id = this.auditId(refId, tenant);
    if (id === 'library') return 'library';
    const row = this.row(id);
    return row && this.access(row, user) ? id : 'library';
  }
  visibleDuplicates(row, user) {
    const mine = String(row?.tenant || row?.state?.tenant || '').toLowerCase();
    const out = [];
    for (const d of row?.state?.duplicates || []) {
      const other = this.row(d?.id);
      if (!other || String(other.tenant || other.state?.tenant || '').toLowerCase() !== mine || !this.access(other, user)) continue;
      out.push({ id: other.id, title: other.data?.title || '', similarity: d.similarity, sameProjectId: !!d.sameProjectId });
    }
    return out;
  }
  // A read-only scan (list, ask, recommend, the daily stale scan) runs its per-story checks inside one snapshot.
  // The profile tables, the grant and staffing lookups are read once per distinct answer instead of once per story.
  // Nothing in a scan writes those tables, a nested scan starts its own snapshot, and the snapshot ends with the scan.
  scan(fn) {
    const state = this.#state, prev = state.snap;
    state.snap = { profiles: null, hasProfiles: null, hasStaffing: null, owners: new Map(), grants: new Map(), hits: new Map() };
    try { return fn(); }
    finally { state.snap = prev; }
  }
  ownerKeys(row) {
    const owner = profileFold(row?.owner);
    const keys = new Set(owner ? [owner] : []);
    const tenant = profileFold(row?.tenant || row?.state?.tenant);
    const snap = this.#state.snap;
    const memo = snap ? owner + '\n' + tenant : '';
    if (snap && snap.owners.has(memo)) return [...snap.owners.get(memo)];
    let hasProfiles = snap ? snap.hasProfiles : null;
    if (hasProfiles === null) {
      hasProfiles = !!this.rows("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'profiles'")[0];
      if (snap) snap.hasProfiles = hasProfiles;
    }
    if (hasProfiles) {
      // ATL-103: one indexed lookup by subject, never the whole profile table.
      for (const found of this.#profileMatches(owner, tenant)) {
        const mail = profileFold(found.email);
        if (mail) keys.add(mail);
      }
    }
    const out = [...keys];
    if (snap) snap.owners.set(memo, out);
    return [...out];
  }
  #profileMatches(owner, tenant, rows = null) {
    if (!owner) return [];
    this.#profilesReady();
    const found = rows || this.rows('SELECT rowid AS id, subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at FROM profiles WHERE lower(trim(subject)) = ?', owner);
    return profileSelection(this, owner, tenant, { bySubject: new Map([[owner, found]]), collapsedBySubject: new Map(), hasCollapsed: false }).matched;
  }
  // ATL-103: before the per-row access() of one batch of stories, read the profile aliases and the manager grants of
  // all their owners in a few statements and put them in the scan snapshot under the keys access() reads.
  #prefetch(batch, user) {
    const snap = this.#state.snap;
    if (!snap || !batch.length || ['admin', 'reviewer', 'presales'].includes(user.role)) return;
    const aliases = this.identityAliases(user);
    if (!aliases.length) return;
    const want = String(user.tenant || '').toLowerCase();
    const rows = batch.filter(r => r.tenant);
    if (snap.hasProfiles === null) snap.hasProfiles = !!this.rows("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'profiles'")[0];
    const need = [...new Set(rows.map(r => profileFold(r.owner)).filter(Boolean))];
    const bySubject = new Map();
    if (snap.hasProfiles && need.length) {
      this.#profilesReady();
      for (const o of need) bySubject.set(o, []);
      for (const found of readChunks(this, need, { fixed: 0, sql: c => `SELECT rowid AS id, subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at FROM profiles WHERE lower(trim(subject)) IN (${placeholders(c.length)})`, params: c => c })) bySubject.get(profileFold(found.subject))?.push(found);
    }
    const perRow = [];
    for (const r of rows) {
      const owner = profileFold(r.owner), tenant = profileFold(r.tenant);
      const memo = owner + '\n' + tenant;
      if (!snap.owners.has(memo)) {
        const keys = new Set(owner ? [owner] : []);
        if (snap.hasProfiles) for (const found of this.#profileMatches(owner, tenant, bySubject.get(owner) || [])) { const mail = profileFold(found.email); if (mail) keys.add(mail); }
        snap.owners.set(memo, [...keys]);
      }
      perRow.push(snap.owners.get(memo));
    }
    const owners = [...new Set(perRow.flat())];
    if (!owners.length) return;
    const grants = readChunks(this, owners, {
      fixed: aliases.length + 1,
      sql: chunk => `SELECT lower(owner) AS o, source FROM manager_trust WHERE lower(owner) IN (${placeholders(chunk.length)}) AND lower(email) IN (${placeholders(aliases.length)}) AND lower(COALESCE(tenant, '')) = ?`,
      params: chunk => [...chunk, ...aliases, want],
    });
    for (const keys of perRow) {
      const grantKey = keys.join('\u0001') + '\u0002' + aliases.join('\u0001') + '\u0002' + want;
      if (!snap.grants.has(grantKey)) snap.grants.set(grantKey, grants.filter(g => keys.includes(g.o)).map(g => ({ source: g.source })));
    }
  }
  reachableOwnerAddress(row) {
    const owner = String(row?.owner || '').trim().toLowerCase();
    if (email(owner)) return email(owner);
    for (const key of this.ownerKeys(row)) if (email(key)) return email(key);
    return '';
  }

  // Who may see what. 'full' includes confidential client details; 'public' is the anonymised published view.
  // Typed teammate emails do not grant full access. A trusted manager row does.
  access(row, user) {
    if (!row || row.merged_into || !sameTenant(row.state?.tenant, user.tenant, user.tenantEnforced === true)) return null;
    if (['admin', 'reviewer', 'presales'].includes(user.role)) return 'full';
    const e = user.email;
    if (e && row.owner === e) return 'full';
    if (e && Array.isArray(row.state?.sharedWith) && row.state.sharedWith.includes(e)) return 'full';
    if (this.canManagerApprove(row, user)) return 'full';
    return row.status === 'published' ? 'public' : null;
  }
  canEdit(row, user) { return !!user.email && sameTenant(row.state?.tenant, user.tenant, user.tenantEnforced === true) && (['admin', 'reviewer'].includes(user.role) || row.owner === user.email); }
  identityAliases(user = {}) {
    return [...new Set([user.email, user.mail].map(v => String(v || '').trim().toLowerCase()).filter(Boolean))];
  }
  canManagerApprove(row, user) {
    const aliases = this.identityAliases(user);
    const owner = String(row?.owner || '').toLowerCase();
    if (!aliases.length || !row || aliases.includes(owner)) return false;
    if (!sameTenant(row.state?.tenant, user.tenant, user.tenantEnforced === true)) return false;
    const want = String(user.tenant || '').toLowerCase();
    const owners = this.ownerKeys(row);
    if (!owners.length || owners.some(o => aliases.includes(o))) return false;
    const snap = this.#state.snap;
    const grantKey = snap ? owners.join('\u0001') + '\u0002' + aliases.join('\u0001') + '\u0002' + want : '';
    let grants = snap ? snap.grants.get(grantKey) : undefined;
    if (!grants) {
      grants = readChunks(this, owners, {
        fixed: aliases.length + 1,
        sql: chunk => `SELECT source FROM manager_trust WHERE lower(owner) IN (${placeholders(chunk.length)}) AND lower(email) IN (${placeholders(aliases.length)}) AND lower(COALESCE(tenant, '')) = ?`,
        params: chunk => [...chunk, ...aliases, want],
      });
      if (snap) snap.grants.set(grantKey, grants);
    }
    if (grants.some(g => g.source === 'directory')) return true;
    if (!grants.some(g => g.source === 'staffing')) return false;
    const project = String(row.data?.details?.projectId || '').trim().toLowerCase();
    if (!project) return false;
    let hasStaffing = snap ? snap.hasStaffing : null;
    if (hasStaffing === null) {
      hasStaffing = !!this.rows("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'staffing'")[0];
      if (snap) snap.hasStaffing = hasStaffing;
    }
    if (!hasStaffing) return false;
    const hitKey = snap ? project + '\u0002' + owners.join('\u0001') + '\u0002' + want : '';
    let hits = snap ? snap.hits.get(hitKey) : undefined;
    if (!hits) {
      hits = readChunks(this, owners, {
        fixed: 2,
        sql: chunk => `SELECT project_id, consultant_email, manager_email FROM staffing WHERE lower(project_id) = ? AND lower(consultant_email) IN (${placeholders(chunk.length)}) AND lower(COALESCE(tenant, '')) = ?`,
        params: chunk => [project, ...chunk, want],
      });
      if (snap) snap.hits.set(hitKey, hits);
    }
    const physical = new Map();
    for (const hit of hits) {
      const key = String(hit.project_id || '').toLowerCase() + '\n' + String(hit.consultant_email || '').toLowerCase();
      physical.set(key, (physical.get(key) || 0) + 1);
    }
    if (physical.size !== 1 || [...physical.values()][0] !== 1) return false;
    return hits.some(hit => aliases.includes(String(hit.manager_email || '').toLowerCase()));
  }
  canPresalesApprove(row, user) {
    if (!row || user.role !== 'presales' || !user.email || user.email === row.owner) return false;
    return sameTenant(row.state?.tenant, user.tenant, user.tenantEnforced === true);
  }

  summary(row, level, user) {
    const d = row.data, q = row.state.quality, v = row.state.validation || {};
    const item = { id: row.id, title: d.title, status: row.status, revision: row.revision, access: level, mine: row.owner === user.email,
      practice: d.jev?.primary?.label || '', industry: d.sector, country: d.details.country, serviceLines: d.details.serviceLines, technologies: d.details.technologies,
      headline: d.report?.headline || '', impact: d.jev?.impact ?? null, qualityScore: q?.score ?? null, qualityStatus: q?.status || '',
      updatedAt: row.updated_at, nextReview: row.next_review, owner: row.owner, client: level === 'full' ? d.client.name : '' };
    if (level === 'full') {
      item.managerDecision = v.managerDecision || 'pending';
      item.presalesDecision = v.presalesDecision || 'pending';
    }
    return item;
  }

  async revisionPlan(user, body) {
    if (!user.email) throw fail(401, 'Sign in first.');
    if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
    body = obj(body);
    const data = cleanReference(body.reference), localId = str(body.localId, 100), at = this.now();
    const storyTenant = String(user.tenant || '').trim().toLowerCase();
    const found = body.id ? { id: String(body.id) } : localId ? this.rows("SELECT id FROM refs WHERE owner = ? AND local_id = ? AND lower(COALESCE(tenant, '')) = ?", user.email, localId, storyTenant)[0] : null;
    const row = found ? this.row(found.id) : null;
    if (body.id && !row) throw fail(404, 'Reference not found.');
    if (row && !this.canEdit(row, user)) throw fail(403, 'You cannot edit this reference.');
    if (row && row.merged_into) throw fail(409, 'This reference was merged into another one.');
    // A re-sync that carries no scores (a library-seeded project in the browser) keeps the stored scores and the impact
    // computed from them. A browser-sent impact is never read: impact only ever comes from scores.
    const kept = row?.data?.jev;
    if (data.jev && !data.jev.scores && kept?.scores) data.jev = { ...data.jev, scores: kept.scores, impact: kept.impact ?? null };
    const hash = await hashOf(data);
    if (row && row.content_hash === hash) return { unchanged: true, summary: { ...this.summary(row, 'full', user), unchanged: true } };
    return { user, data, localId, hash, at, storyTenant, id: row ? row.id : this.newId(), existing: !!row };
  }

  // Synchronous. The status compare is the stored column, read again here so a merge can fold
  // the keeper in the same transaction as the story it retires.
  commitRevision(plan) {
    // Two saves of one localId can both plan a new story before either commits (each awaits its content hash). The later
    // one is the edit it would have been a moment later: it lands on the story the first one created, never on a 500.
    if (!plan.existing && plan.localId) {
      const twin = this.rows("SELECT id FROM refs WHERE owner = ? AND local_id = ? AND lower(COALESCE(tenant, '')) = ?", plan.user.email, plan.localId, plan.storyTenant)[0];
      if (twin) plan = { ...plan, id: twin.id, existing: true };
    }
    const row = plan.existing ? this.row(plan.id) : null;
    if (plan.existing && (!row || row.merged_into)) throw fail(409, 'This reference changed. Open it again.');
    // A plan built from a known revision (merge) is written only on that revision, never over a newer one.
    if (row && plan.base != null && row.revision !== plan.base) throw fail(409, 'This reference changed. Open it again.');
    if (row && row.content_hash === plan.hash) return { unchanged: true, id: row.id };
    if (row && erasureHeld(row)) throw fail(409, ERASURE_HOLD_REFUSED);
    const id = row ? row.id : plan.id, revision = row ? row.revision + 1 : 1;
    const data = plan.data, members = ',' + data.details.consultants.map(c => c.email).filter(Boolean).join(',') + ',';
    // An empty tenant is left empty. Enforcement hides that row until an operator backfill
    // supplies the tenant from a verified source. This function does not invent one.
    const keptTenant = row ? String(row.tenant || row.state?.tenant || '') : plan.storyTenant;
    const revised = acceptPublication(publicationTransition(row ? row.state : {}, { type: 'revised', id, tenant: keptTenant, managerStaffIgnored: !!data.validation.managerStaff }), { id, event: 'revised' });
    if (!revised) throw fail(409, PUBLICATION_CHANGE_REFUSED);
    const state = revised.state, status = revised.status, next = new Date(Date.parse(plan.at) + REVIEW_DAYS * 864e5).toISOString();
    // No local id (the lookup was skipped) is a new story each time: stored as NULL, which UNIQUE(owner, local_id, tenant) never matches. '' would
    // collide with the owner's previous id-less story and fail as a constraint error (grief swarm seed 84795222).
    return this.recorded(() => {
      if (row) this.writeStatus(`UPDATE refs SET title=?, status=?, revision=?, content_hash=?, practice=?, industry=?, country=?, manager_email=?, members=?, quality_score=NULL,
        updated_at=?, updated_by=?, next_review=?, data=?, state=?, embedding=NULL WHERE id=? AND revision=? AND status=?`,
        data.title, status, revision, plan.hash, data.jev?.primary?.key || '', data.sector, data.details.country, data.validation.manager.email, members, plan.at, plan.user.email, next, JSON.stringify(data), JSON.stringify(state), id, row.revision, row.storedStatus);
      else this.writeStatus(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, created_at, updated_at, updated_by, next_review, data, state, tenant)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM refs WHERE id = ?)`,
        id, plan.user.email, plan.localId || null, data.title, status, revision, plan.hash, data.jev?.primary?.key || '', data.sector, data.details.country, data.validation.manager.email, members, plan.at, plan.at, plan.user.email, next, JSON.stringify(data), JSON.stringify(state), keptTenant, id);
      this.exec('INSERT INTO revisions (id, revision, data, author, at) VALUES (?, ?, ?, ?, ?)', id, revision, JSON.stringify(data), plan.user.email, plan.at);
      const linkNote = JSON.stringify(row?.data?.client?.ref || null) === JSON.stringify(data.client.ref || null) ? '' : data.client.ref ? '; CRM account linked (' + data.client.ref.provider + ')' : '; CRM account link removed';
      this.log(id, plan.user.email, row ? 'revised' : 'created', 'revision ' + revision + linkNote + (row ? (state.withdrawn ? '; stays withdrawn until a reviewer reinstates' : '; manager and pre-sales approval reopened') : ''));
      this.reindex(id);
      this.touchVector(id);
      ob.sync(this, id); // ATL-20: an edit resets the approvals, so what a target holds of the old revision is withdrawn
      return { id, unchanged: false };
    });
  }

  async upsert(user, body) {
    const plan = await this.revisionPlan(user, body);
    if (plan.unchanged) return plan.summary;
    const written = this.commitRevision(plan);
    if (written.unchanged) return { ...this.summary(this.row(written.id), 'full', user), unchanged: true };
    return this.summary(this.row(written.id), 'full', user);
  }

  demandTenant(user) {
    if (user?.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
  }

  // Rows written before chain-start were not signed. They stay visible and are marked unverified.
  chainStartSeq() {
    try {
      const row = this.rows(`SELECT seq FROM audit WHERE action = 'chain-start' AND "commit" IS NOT NULL ORDER BY seq LIMIT 1`)[0];
      return row ? Number(row.seq) : null;
    } catch { return null; }
  }
  auditLines(id) {
    // pragma_table_info: Durable Object SQLite reads an unknown "commit" as a string literal instead of an error.
    // It returns no row when the column or table is missing, so an error (a lock) propagates instead of reading as unkeyed.
    const keyed = this.rows("SELECT name FROM pragma_table_info('audit') WHERE name = 'commit'").length > 0;
    const start = keyed ? this.chainStartSeq() : null;
    const query = keyed
      ? 'SELECT seq, actor, action, at, detail, "commit" FROM audit WHERE id = ? ORDER BY seq DESC LIMIT 100'
      : 'SELECT seq, actor, action, at, detail FROM audit WHERE id = ? ORDER BY seq DESC LIMIT 100';
    const verdict = keyed ? this.chainVerdict() : null;
    // ATL-101: no walk. A checkpointed verdict knows verified_through (the last full nightly pass) and the checkpoint row,
    // which every write just verified. Lines above verified_through and before the checkpoint row are `pending`: signed
    // when written, not yet covered by a full pass. A verdict from a full walk (no checkpoint yet) lists every seq.
    const verified = verdict?.ok && verdict.verifiedSeqs ? new Set(verdict.verifiedSeqs) : null;
    const through = verdict?.ok && verdict.checkpoint ? Number(verdict.checkpoint.verified_through) : -1;
    const at = verdict?.ok && verdict.checkpoint ? Number(verdict.checkpoint.seq) : Infinity;
    return this.rows(query, id).map(a => {
      const line = { actor: a.actor, action: a.action, at: a.at, detail: a.action === 'possible duplicate' ? '' : a.detail };
      if (!keyed) return { ...line, unverified: true };
      if (start != null && Number(a.seq) < start) return { ...line, legacy: true, unverified: true };
      if (!verdict?.ok || !a.commit) return { ...line, unverified: true };
      if (verified) return verified.has(Number(a.seq)) ? line : { ...line, unverified: true };
      return Number(a.seq) <= through || Number(a.seq) >= at ? line : { ...line, pending: true };
    });
  }

  get(user, id) {
    this.demandTenant(user);
    const row = this.row(id), level = this.access(row, user);
    if (!level) throw fail(404, 'Reference not found.');
    const full = level === 'full', lane = this.validationLane(row, user);
    return { ...this.summary(row, level, user), data: full ? row.data : anonymise(row.data),
      state: { quality: full ? row.state.quality : publicQuality(row.state.quality), validation: full ? row.state.validation : { status: row.state.validation?.status }, withdrawn: !!row.state.withdrawn, duplicates: this.visibleDuplicates(row, user) },
      revisions: full ? this.rows('SELECT revision, author, at FROM revisions WHERE id = ? ORDER BY revision DESC', row.id) : [],
      audit: full ? this.auditLines(row.id) : [],
      permissions: { edit: this.canEdit(row, user), validate: !!lane, validateLane: lane, withdraw: this.canEdit(row, user), review: this.canEdit(row, user), reinstate: ['admin', 'reviewer'].includes(user.role), merge: ['admin', 'reviewer'].includes(user.role) },
      rating: { running: this.inflight.has(row.id + ':' + row.revision) }, ...(full ? { jevAllowed: this.jevAllowed(row) } : {}) };
  }

  // A story with no verified tenant does not read the blank-tenant profile. Consent for that story is false.
  consentTenant(row) {
    const tenant = profileFold(row?.state?.tenant ?? row?.tenant);
    return TENANT_ID.test(tenant) ? tenant : undefined;
  }
  // JEV may rate this story: a key, the OWNER's stored consent (whoever triggers the rating), and no rejected key.
  jevAllowed(row) { return !!this.rater?.available() && this.rater.blocked() !== 'auth' && storedConsent(this, row.owner, 'jevRating', this.consentTenant(row)); }
  engineFor(row) {
    // Without a key, a story with no text still goes to the review agent, exactly as before JEV (docs/JEV_RATING.md §0).
    if (!(row.data.answers || []).some(a => String(a ?? '').trim())) return this.rater?.available() ? 'rules' : 'review-agent';
    return this.rater?.available() && storedConsent(this, row.owner, 'jevRating', this.consentTenant(row)) ? 'jev' : 'review-agent';
  }

  revision(user, id, n) {
    const row = this.row(id);
    if (this.access(row, user) !== 'full') throw fail(404, 'Reference not found.');
    const r = this.rows('SELECT revision, data, author, at FROM revisions WHERE id = ? AND revision = ?', row.id, Number(n))[0];
    if (!r) throw fail(404, 'Revision not found.');
    return { ...r, data: JSON.parse(r.data) };
  }

  // ---- ATL-104: Vectorize candidates (src/vectors.js, handoff/decisions/ATL-104-vectorize.md) ----
  // Vectorize proposes story ids. Every id is read again from SQLite, must be in the reader's tenant, and must pass access().
  outboxDrain(options = {}) { return ob.drain(this, options); } // ATL-20
  outboxSync(id, options = {}) { return ob.sync(this, id, options); } // ATL-20: the erasure paths (subject-rights.js)
  outboxStatus(user) { return ob.status(this, user); }
  outboxReplay(user, id) { return ob.replay(this, user, id); }
  touchVector(id, op = 'upsert') { return vx.touch(this, id, op); }
  vectorDrain(options = {}) { return vx.drain(this, options); }
  vectorBackfill(limit) { return vx.backfillSlice(this, limit); }
  vectorSlice(options = {}) { return vx.slice(this, options); }
  vectorStatus() { return vx.status(this); }
  vectorRun(options = {}) { return vx.run(this, options); }
  // After a committed write: one drain at a time, handed to the host (ctx.waitUntil in the Durable Object) so the response never waits for Vectorize.
  wakeVectors() {
    if (!this.vectors || typeof this.vectorWake !== 'function' || this.#draining) return;
    this.#draining = true;
    try { this.vectorWake(vx.run(this).catch(() => {}).finally(() => { this.#draining = false; })); }
    catch { this.#draining = false; }
  }
  #draining = false;
  // The one cheap guard for every read that may use Vectorize: a verified tenant, a finished backfill, and no story whose tenant column is
  // still blank (access() judges those on the tenant in the story state, which only a scan reads).
  #vectorTenant(tenantText, enforced = true) {
    const tenant = String(tenantText || '').toLowerCase();
    if (!this.vectors || enforced !== true || !TENANT_ID.test(tenant) || !vx.tenantReady(this, tenant)) return null;
    if (this.#blankTenantRows()) return null;
    return tenant;
  }
  #blankTenantRows() {
    return !!this.rows("SELECT 1 AS x FROM refs INDEXED BY refs_t_upd_id WHERE lower(COALESCE(tenant, '')) = '' AND merged_into IS NULL LIMIT 1")[0];
  }
  // Ids of the stories this tenant wrote in the last two minutes: Vectorize may not return them yet.
  #recentIds(tenant) {
    const cutoff = new Date(Date.parse(this.now()) - vx.RECENT_MS).toISOString();
    return this.rows("SELECT id FROM refs INDEXED BY refs_t_upd_id WHERE lower(COALESCE(tenant, '')) = ? AND merged_into IS NULL AND updated_at >= ? ORDER BY updated_at DESC, id DESC LIMIT ?", tenant, cutoff, vx.RECENT_CAP).map(r => r.id);
  }
  // [[row, level]] for the reader, as visibleRows returns them, from candidate ids. null: use the scan.
  async vectorPool(user, qv, { publishedOnly = false, topK = vx.TOP_K } = {}) {
    const tenant = Array.isArray(qv) && qv.length === this.vectorDimensions ? this.#vectorTenant(user?.tenant, user?.tenantEnforced) : null;
    if (!tenant) return null;
    const found = await vx.candidateIds(this, tenant, qv, { topK, publishedOnly });
    if (!found) return null;
    const ids = [...new Set([...found.ids, ...this.#recentIds(tenant)])];
    const rows = this.scan(() => {
      const stored = this.rows("SELECT * FROM refs WHERE merged_into IS NULL AND lower(COALESCE(tenant, '')) = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC, id DESC", tenant, JSON.stringify(ids));
      return stored.map(readStoredStory).filter(Boolean).map(r => [r, this.access(r, user)]).filter(([, level]) => level);
    });
    return { rows, candidates: found.count, full: found.full };
  }
  // The newest `n` published stories the reader may see (insights). Paged by the (updated_at, id) index, so it reads about n rows
  // however large the library is. `scan: true` is the old whole-library read and the test oracle.
  recentPublished(user, n, { scan = false } = {}) {
    const tenant = scan ? null : this.#pagedTenant(user);
    if (!tenant) return this.visibleRows(user).filter(([r]) => r.status === 'published').slice(0, n);
    return this.scan(() => {
      const out = [];
      let after = null;
      for (let guard = 0; out.length < n && guard < 50; guard++) {
        const page = after
          ? this.rows("SELECT * FROM refs INDEXED BY refs_t_status_upd WHERE lower(COALESCE(tenant, '')) = ? AND status = 'published' AND merged_into IS NULL AND (updated_at, id) < (?, ?) ORDER BY updated_at DESC, id DESC LIMIT 100", tenant, after[0], after[1])
          : this.rows("SELECT * FROM refs INDEXED BY refs_t_status_upd WHERE lower(COALESCE(tenant, '')) = ? AND status = 'published' AND merged_into IS NULL ORDER BY updated_at DESC, id DESC LIMIT 100", tenant);
        for (const r of page.map(readStoredStory).filter(Boolean)) {
          const level = this.access(r, user);
          if (level && r.status === 'published') out.push([r, level]);
        }
        if (page.length < 100) break;
        after = [page[page.length - 1].updated_at, page[page.length - 1].id];
      }
      return out.slice(0, n);
    });
  }
  // A verified tenant and no blank-tenant story: the paged read is then exactly the scan's set. (No Vectorize needed.)
  #pagedTenant(user) {
    const tenant = String(user?.tenant || '').toLowerCase();
    return user?.tenantEnforced === true && TENANT_ID.test(tenant) && !this.#blankTenantRows() ? tenant : null;
  }

  visibleRows(user) {
    return this.scan(() => {
      // access() refuses every row of another tenant, for every role, before it looks at anything else. A verified
      // tenant id is ASCII hex, so SQLite lower() and the JavaScript fold agree and the index can do that cut.
      // A blank column is still read, because access() judges it on the tenant in the story state. Any other
      // caller (the tenantless sandbox, whose tenant may be any text) reads every row as before.
      const tenant = String(user?.tenant || '').toLowerCase();
      const scoped = user?.tenantEnforced === true && TENANT_ID.test(tenant);
      const stored = scoped
        ? this.rows("SELECT * FROM refs WHERE merged_into IS NULL AND lower(COALESCE(tenant, '')) IN (?, '') ORDER BY updated_at DESC", tenant)
        : this.rows("SELECT * FROM refs WHERE merged_into IS NULL ORDER BY updated_at DESC");
      const all = stored.map(readStoredStory).filter(Boolean);
      return all.map(r => [r, this.access(r, user)]).filter(([, level]) => level);
    });
  }

  // ---- ATL-103: derived index (search terms, tag counts) ----
  // Written inside the story's own write (recorded) or, for the backfill, inside the 'ref-index' housekeeping door.
  reindex(id) {
    const run = () => {
      const prior = this.rows('SELECT terms FROM ref_index WHERE id = ?', id)[0];
      if (prior) this.exec(IDX.delTerms, id, prior.terms);
      this.exec(IDX.delTags, id);
      this.exec(IDX.delPeople, id);
      const row = this.row(id);
      // ref_people covers every stored story, a merged-away one too: erasure finds the stories that name a person here, and a
      // story merged away still holds its people until an erasure scrubs them. Search terms and tags cover live stories only.
      const people = row ? JSON.stringify(storyPeople(row)) : '[]';
      if (people !== '[]') this.exec(IDX.addPeople, id, people);
      if (!row || row.merged_into) { if (prior) this.exec(IDX.del, id); }
      else {
        const terms = JSON.stringify(storyTerms(row.data, withConsultant(forModel(row.data), row.data)));
        if (terms !== '[]') this.exec(IDX.addTerms, id, terms);
        this.exec(IDX.put, id, terms);
        this.exec(IDX.addTags, String(row.tenant || '').toLowerCase(), id, JSON.stringify(storyTags(row)));
      }
      cn.record(this, id); // ATL-114
      this.aggCache.clear();
    };
    return this.#state.open ? run() : this.housekeeping('ref-index', run);
  }
  // Rebuilds the whole index from refs. Tests and the bench call it after seeding rows with raw SQL.
  reindexAll() {
    this.housekeeping('ref-index', () => { this.exec(IDX.mark, 'complete', '0'); this.exec(IDX.mark, 'cursor', ''); this.exec(IDX.mark, 'people', '0'); });
    this.#state.indexed = false;
    while (!this.backfillIndex(500).complete);
    return true;
  }
  // One resumable chunk of the backfill. 'cursor' is the last story id done; 'complete' switches reads to the index.
  backfillIndex(limit = 200) {
    const state = this.#state;
    const flags = Object.fromEntries(this.rows("SELECT name, value FROM ref_index_state WHERE name IN ('complete', 'cursor')").map(r => [r.name, r.value]));
    if (flags.complete === '1') { state.indexed = true; return { done: 0, complete: true }; }
    const ids = this.rows('SELECT id FROM refs WHERE id > ? ORDER BY id LIMIT ?', flags.cursor || '', limit).map(r => r.id);
    const work = () => { for (const id of ids) this.reindex(id); };
    if (typeof this._atomic === 'function' && !state.auditTx) this._atomic(() => this.housekeeping('ref-index', work)); else this.housekeeping('ref-index', work);
    const complete = ids.length < limit;
    this.housekeeping('ref-index', () => {
      this.exec(IDX.mark, 'cursor', complete ? '' : ids[ids.length - 1]);
      if (complete) { this.exec(IDX.mark, 'complete', '1'); this.exec(IDX.mark, 'people', PEOPLE_READY); } // every story went through reindex, which writes ref_people
    });
    if (complete) state.indexed = true;
    return { done: ids.length, complete };
  }
  // ATL-106: a database indexed before ref_people existed has 'complete' = 1 and no 'people' flag. This fills ref_people in resumable
  // chunks (the maintenance job 'ref-people'); until the flag is '1' erasure reads the stories the old way.
  // A database whose flag is '1' was indexed while reindex still dropped the rows of a merged-away story, so the index can miss
  // a story that names the person: it is not trusted until the job has run again over every story (PEOPLE_READY).
  peopleReady() { return this.rows("SELECT value FROM ref_index_state WHERE name = 'people'")[0]?.value === PEOPLE_READY; }
  backfillPeople(limit = 200) {
    if (this.peopleReady()) return { done: 0, complete: true };
    const after = this.rows("SELECT value FROM ref_index_state WHERE name = 'people_cursor'")[0]?.value || '';
    const ids = this.rows('SELECT id FROM refs WHERE id > ? ORDER BY id LIMIT ?', after, limit).map(r => r.id);
    const work = () => { for (const id of ids) this.reindex(id); };
    if (typeof this._atomic === 'function' && !this.#state.auditTx) this._atomic(() => this.housekeeping('ref-index', work)); else this.housekeeping('ref-index', work);
    const complete = ids.length < limit;
    this.housekeeping('ref-index', () => {
      this.exec(IDX.mark, 'people_cursor', complete ? '' : ids[ids.length - 1]);
      if (complete) this.exec(IDX.mark, 'people', PEOPLE_READY);
    });
    return { done: ids.length, complete };
  }
  // ATL-114: one resumable chunk of the client-name backfill, the same shape as backfillIndex. Live writes keep the table current,
  // so a chunk only has to catch up the stories that were written before the table existed.
  backfillNames(limit = cn.BACKFILL_DEFAULT) {
    const work = () => this.housekeeping('ref-index', () => cn.backfillChunk(this, limit));
    return typeof this._atomic === 'function' && !this.#state.auditTx ? this._atomic(work) : work();
  }
  #indexReady() {
    const state = this.#state;
    if (state.indexed) return true;
    const done = this.rows("SELECT value FROM ref_index_state WHERE name = 'complete'")[0]?.value === '1';
    if (done) { state.indexed = true; return true; }
    this.backfillIndex(200); // a pilot database finishes here; a large one finishes over a few reads, read the old way meanwhile
    return state.indexed === true;
  }
  // The tenant a paged read may use: only a verified tenant on an indexed database. Everything else reads the old way.
  #fastTenant(user) {
    const tenant = String(user?.tenant || '').toLowerCase();
    return user?.tenantEnforced === true && TENANT_ID.test(tenant) && this.#indexReady() ? tenant : null;
  }

  // ---- ATL-103: paged reads ----
  // Each branch is a superset of what the person may see; access() below still decides every row it returns.
  #branches(user, tenant, base, { extras = false } = {}) {
    // The extras read stories the cached counts lack: published ones are in the counts already, so they are not read.
    const push = extras ? { cond: base.cond + " AND r.status != 'published'", params: base.params } : base;
    const priv = ['admin', 'reviewer', 'presales'].includes(user.role);
    const T = "lower(COALESCE(r.tenant, '')) = ?";
    const mine = (index, where, params) => ({ from: `refs r INDEXED BY ${index}`, where: `${T} AND ${where}${push.cond}`, params: [tenant, ...params, ...push.params] });
    const specs = [];
    const all = () => specs.push(mine('refs_t_upd_id', '1 = 1', []));
    if (priv) { if (!extras) all(); }
    else {
      if (!extras) specs.push(mine('refs_t_status_upd', "r.status = 'published'", []));
      if (user.email) specs.push(mine('refs_t_owner_upd', 'lower(r.owner) = lower(?)', [user.email]));
      const aliases = this.identityAliases(user);
      if (aliases.length) {
        const al = placeholders(aliases.length);
        const grants = `SELECT lower(owner) FROM manager_trust WHERE lower(email) IN (${al}) AND lower(COALESCE(tenant, '')) = ?`;
        // SQL lower() folds ASCII only and access() folds all of Unicode, so a non-ASCII name on either side of a grant
        // (the trust owner, or the subject of a profile that names the manager's alias) is read the safe way:
        // the whole tenant, with access() deciding every row.
        const profiles = this.#profilesReady();
        const odd = !aliases.every(isAscii)
          || this.rows(`SELECT 1 AS x FROM manager_trust WHERE lower(email) IN (${al}) AND lower(COALESCE(tenant, '')) = ? AND owner GLOB '*[^ -~]*' LIMIT 1`, ...aliases, tenant)[0]
          || (profiles && this.rows(`SELECT 1 AS x FROM profiles WHERE lower(trim(email)) IN (${grants}) AND lower(trim(tenant)) = ? AND subject GLOB '*[^ -~]*' LIMIT 1`, ...aliases, tenant, tenant)[0]);
        if (odd) specs.push(mine('refs_t_upd_id', '1 = 1', [])); // a non-ASCII identity: read the tenant and let access() decide
        else {
          const owners = profiles ? `${grants} UNION SELECT lower(trim(subject)) FROM profiles WHERE lower(trim(email)) IN (${grants}) AND lower(trim(tenant)) = ?` : grants;
          const params = profiles ? [...aliases, tenant, ...aliases, tenant, tenant] : [...aliases, tenant];
          specs.push(mine('refs_t_owner_upd', `lower(r.owner) IN (${owners})`, params));
        }
      }
      if (user.email) specs.push({ from: 'ref_tags t CROSS JOIN refs r ON r.id = t.id', where: `t.tenant = ? AND t.kind = 'shared' AND t.pub = 0 AND t.value = ? AND ${T}${push.cond}`, params: [tenant, user.email, tenant, ...push.params] });
    }
    specs.push({ from: 'ref_tags t CROSS JOIN refs r ON r.id = t.id', where: "t.tenant IN (?, '') AND t.kind = 'legacy' AND t.pub = 0 AND t.value = '1'", params: [tenant] });
    specs.push({ from: 'refs r INDEXED BY refs_t_upd_id', where: "lower(COALESCE(r.tenant, '')) = ''", params: [] });
    return specs;
  }
  // The profile table can appear after the library opens. Its email index is created once, on first use.
  #profilesReady() {
    const state = this.#state;
    if (state.profiles) return true;
    if (!this.rows("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'profiles'")[0]) return false;
    this.schema(() => {
      this.exec('CREATE INDEX IF NOT EXISTS profiles_email_lc ON profiles(lower(trim(email)))');
      this.exec('CREATE INDEX IF NOT EXISTS profiles_subject_lc ON profiles(lower(trim(subject)))');
    });
    state.profiles = true;
    return true;
  }
  // The same, for a caller outside this class (scim.js invitationSuppressor) whose profile lookups must match these index expressions.
  profilesReady() { return this.#profilesReady(); }
  // Pushdown: only conditions that cannot drop a row the old filters would keep (status and practice are columns the
  // write path keeps equal to the decoded values, the rest are ASCII-safe or skipped). The old predicates still run.
  #push(f, user, tokens) {
    const conds = [], params = [];
    if (f.status) { conds.push('r.status = ?'); params.push(String(f.status)); }
    if (f.practice) { conds.push('r.practice = ?'); params.push(String(f.practice)); }
    for (const [key, col] of [['country', 'country'], ['industry', 'industry']]) {
      if (f[key] && isAscii(f[key])) { conds.push(`lower(r.${col}) = ?`); params.push(String(f[key]).toLowerCase()); }
    }
    if (f.mine) { conds.push('r.owner = ?'); params.push(user.email ?? null); }
    for (const token of tokens.slice(0, 5)) {
      const [low, high] = prefixRange(token);
      conds.push('r.id IN (SELECT id FROM ref_terms WHERE term >= ? AND term < ?)');
      params.push(low, high);
    }
    return { cond: conds.length ? ' AND ' + conds.join(' AND ') : '', params };
  }
  // The old per-row filter, unchanged.
  #matches(r, level, f, user, q) {
    const has = (arr, v) => !v || (arr || []).some(x => x.toLowerCase() === String(v).toLowerCase());
    return (!f.status || r.status === f.status) && (!f.practice || r.practice === f.practice)
      && (!f.country || (r.country || '').toLowerCase() === String(f.country).toLowerCase()) && (!f.industry || (r.industry || '').toLowerCase() === String(f.industry).toLowerCase())
      && has(r.data.details.serviceLines, f.service) && has(r.data.details.technologies, f.tech) && (!f.mine || r.owner === user.email)
      && (!q || JSON.stringify(withConsultant(forModel(r.data), r.data)).toLowerCase().includes(q) || (level === 'full' && [r.data.client.name, r.data.client.location, r.data.client.contact].join(' ').toLowerCase().includes(q)));
  }

  // One page, newest first, by keyset cursor. total is exact only when everything fit in this first page.
  list(user, f = {}) {
    this.demandTenant(user);
    const limit = pageSize(f.limit), cursor = decodeCursor(f.cursor);
    const q = str(f.q, 200).toLowerCase();
    const tenant = this.#fastTenant(user);
    return this.scan(() => {
      let source;
      if (tenant) {
        const push = this.#push(f, user, q ? words(q) : []);
        source = (function* (lib) {
          const read = (text, params) => { const batch = lib.rows(text, ...params); lib.#prefetch(batch, user); return batch; };
          for (const raw of mergeStreams(read, lib.#branches(user, tenant, push), cursor, limit + 1)) {
            const r = readStoredStory(raw);
            if (r) yield [r, lib.access(r, user)];
          }
        })(this);
      } else {
        const key = r => r.updated_at + '\u0000' + r.id;
        const sorted = this.visibleRows(user).sort((a, b) => (key(a[0]) < key(b[0]) ? 1 : -1));
        source = sorted.filter(([r]) => !cursor || r.updated_at < cursor.u || (r.updated_at === cursor.u && r.id < cursor.id))[Symbol.iterator]();
      }
      const out = [];
      let more = false;
      for (const [r, level] of source) {
        if (!level || !this.#matches(r, level, f, user, q)) continue;
        if (out.length === limit) { more = true; break; }
        out.push([r, level]);
      }
      const last = out[out.length - 1];
      const result = { items: out.map(([r, l]) => this.summary(r, l, user)), total: !cursor && !more ? out.length : null, nextCursor: more && last ? encodeCursor(last[0].updated_at, last[0].id) : null };
      if (!cursor) result.facets = facetsOf(tenant ? this.#base(user, tenant, false).agg : this.#scanAgg(user).agg);
      return result;
    });
  }

  // Counts for facets and analytics: the tag table for the tenant (all stories for a reviewer, published for everyone
  // else), cached 5 minutes, cleared by every story write. A person's own other stories are added by #extras.
  #base(user, tenant, full) {
    const priv = ['admin', 'reviewer', 'presales'].includes(user.role);
    const scope = priv ? 'a' : 'p', key = tenant + '|' + scope + '|' + (full ? 1 : 0);
    const now = Date.parse(this.now());
    const hit = this.aggCache.get(key);
    if (hit && now - hit.at < FACET_TTL_MS && now >= hit.at) return hit;
    const kinds = full ? ['status', 'country', 'industry', 'practice', 'service', 'tech', 'consultant', 'client', 'cov'] : ['status', 'country', 'industry', 'practice', 'service', 'tech'];
    const agg = newAgg();
    for (const r of this.rows(`SELECT kind, value, SUM(n) AS n FROM ref_tags WHERE tenant = ? AND kind IN (${placeholders(kinds.length)})${priv ? '' : ' AND pub = 1'} GROUP BY kind, value`, tenant, ...kinds)) {
      const n = Number(r.n);
      if (r.kind === 'cov') agg.cov.set(r.value, n); else agg.m[r.kind].set(r.value, n);
      if (r.kind === 'status') { agg.visible += n; if (r.value === 'published') agg.published += n; }
    }
    const entry = { at: now, agg, strong: [], needs: [] };
    if (full) {
      const live = "r.merged_into IS NULL AND lower(COALESCE(r.tenant, '')) = ?";
      entry.strong = this.rows(`SELECT r.id, COALESCE(r.quality_score, 0) AS q, r.updated_at FROM refs r INDEXED BY refs_t_pub_quality WHERE ${live} AND r.status = 'published' ORDER BY COALESCE(r.quality_score, 0) DESC, r.updated_at DESC, r.id DESC LIMIT 5`, tenant);
      const stamp = this.now();
      const stale = "r.next_review IS NOT NULL AND r.next_review != '' AND r.next_review < ?";
      const lists = priv
        ? [...['needs_work', 'changes_requested', 'in_review'].map(s => this.rows(`SELECT r.id, r.updated_at FROM refs r INDEXED BY refs_t_status_upd WHERE ${live} AND r.status = ? ORDER BY r.updated_at DESC, r.id DESC LIMIT 20`, tenant, s)),
          this.rows(`SELECT r.id, r.updated_at FROM refs r INDEXED BY refs_t_upd_id WHERE ${live} AND ${stale} ORDER BY r.updated_at DESC, r.id DESC LIMIT 20`, tenant, stamp)]
        : [this.rows(`SELECT r.id, r.updated_at FROM refs r INDEXED BY refs_t_status_upd WHERE ${live} AND r.status = 'published' AND ${stale} ORDER BY r.updated_at DESC, r.id DESC LIMIT 20`, tenant, stamp)];
      entry.needs = lists.flat();
    }
    this.aggCache.set(key, entry);
    return entry;
  }
  // Stories a person sees that the cached counts do not hold: their own and shared and managed drafts, and stories
  // whose tenant column is still blank. Capped; a reviewer has only the blank ones.
  #extras(user, tenant) {
    const priv = ['admin', 'reviewer', 'presales'].includes(user.role);
    const rows = [];
    for (const raw of mergeStreams((text, params) => this.rows(text, ...params), this.#branches(user, tenant, { cond: '', params: [] }, { extras: true }), null, 100)) {
      if (rows.length >= 2000) break;
      const r = readStoredStory(raw);
      if (!r || !this.access(r, user)) continue;
      if (String(r.tenant || '').toLowerCase() === tenant && (priv || r.status === 'published')) continue; // already in the cached counts
      rows.push(r);
    }
    return rows;
  }
  #scanAgg(user) {
    const agg = newAgg();
    for (const [r] of this.visibleRows(user)) tally(agg, r);
    return { agg };
  }

  analytics(user) {
    this.demandTenant(user);
    const tenant = this.#fastTenant(user);
    if (!tenant) return this.analyticsScan(user);
    return this.scan(() => {
      const base = this.#base(user, tenant, true), now = this.now();
      const agg = cloneAgg(base.agg), extra = this.#extras(user, tenant);
      for (const r of extra) tally(agg, r);
      const named = m => [...m].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const admin = ['admin', 'reviewer'].includes(user.role);
      const countries = [...agg.m.country.keys()];
      const coverage = Object.values(PRACTICES).map(p => ({ practice: p, countries: Object.fromEntries(countries.map(c => [c, agg.cov.get(p + '\u001f' + c) || 0])) }));
      const gaps = []; for (const row of coverage) for (const [c, n] of Object.entries(row.countries)) if (!n) gaps.push(`${row.practice} in ${c}`);
      const show = id => { const r = this.row(id), level = r && this.access(r, user); return level ? [r, level] : null; };
      const strong = new Map(base.strong.map(s => [s.id, { id: s.id, q: s.q, u: s.updated_at }]));
      for (const r of extra) if (r.status === 'published') strong.set(r.id, { id: r.id, q: r.quality_score || 0, u: r.updated_at, row: r });
      const strongest = [...strong.values()].sort((a, b) => b.q - a.q || (a.u < b.u ? 1 : a.u > b.u ? -1 : 0) || (a.id < b.id ? 1 : -1)).slice(0, 5).map(s => s.row ? [s.row, this.access(s.row, user)] : show(s.id)).filter(Boolean);
      const need = new Map(base.needs.map(s => [s.id, { id: s.id, u: s.updated_at }]));
      for (const r of extra) if (['needs_work', 'changes_requested', 'in_review'].includes(r.status) || (r.next_review && r.next_review < now)) need.set(r.id, { id: r.id, u: r.updated_at, row: r });
      const needsEnrichment = [...need.values()].sort((a, b) => (a.u < b.u ? 1 : a.u > b.u ? -1 : 0) || (a.id < b.id ? 1 : -1)).slice(0, 20).map(s => s.row ? [s.row, this.access(s.row, user)] : show(s.id)).filter(Boolean);
      const inviteTenant = String(user.tenant || '').toLowerCase();
      const openInvites = this.rows("SELECT project_id, title, email, reason FROM invitations WHERE status IN ('open','scheduled') AND (reference_id IS NULL OR reference_id = '') AND lower(COALESCE(tenant, '')) = ?", inviteTenant)
        .filter(i => ['admin', 'reviewer'].includes(user.role) || i.email === user.email);
      return {
        totals: { visible: agg.visible, published: agg.published, byStatus: named(agg.m.status) },
        byCountry: named(agg.m.country), byServiceLine: named(agg.m.service), byPractice: named(agg.m.practice),
        byIndustry: named(agg.m.industry), byTechnology: named(agg.m.tech), byConsultant: named(agg.m.consultant),
        byClient: admin ? named(agg.m.client) : [],
        coverage, coverageGaps: gaps.slice(0, 40), strongest: strongest.map(([r, l]) => this.summary(r, l, user)),
        needsEnrichment: needsEnrichment.map(([r, l]) => ({ ...this.summary(r, l, user), stale: !!(r.next_review && r.next_review < now) })),
        activityWithoutReference: openInvites.slice(0, 20).map(i => ({ projectId: i.project_id, title: i.title, reason: i.reason })),
      };
    });
  }

  canValidate(row, user) { return !!this.validationLane(row, user); }
  // The lane this person may decide on the current revision, or ''. Independent review: whoever wrote the current revision
  // (a reviewer or an admin can edit any story of the tenant) does not approve it on either lane.
  validationLane(row, user) {
    const lane = this.canManagerApprove(row, user) ? 'manager' : this.canPresalesApprove(row, user) ? 'presales' : '';
    return lane && !this.authoredCurrent(row, user) ? lane : '';
  }
  authoredCurrent(row, user) {
    const author = this.rows('SELECT author FROM revisions WHERE id = ? AND revision = ?', String(row?.id || ''), Number(row?.revision))[0]?.author;
    return !!author && this.identityAliases(user).includes(String(author).trim().toLowerCase());
  }
  bindTrust(actor, spec = {}) {
    if (!actor || !['system', 'admin'].includes(actor.role)) throw fail(403, 'Only a verified admin or a directory import can bind a manager.');
    const source = spec.source === 'staffing' ? 'staffing' : spec.source === 'directory' ? 'directory' : '';
    const owner = str(spec.owner, 200), who = String(spec.email || '').trim().toLowerCase();
    const tenant = String(spec.tenant || '').trim().toLowerCase();
    const enforced = actor.tenantEnforced === true || spec.tenantEnforced === true;
    if (!source || !owner || !who || who === owner.toLowerCase()) throw fail(400, 'A trusted manager binding needs a directory or staffing source and two different people.');
    if (!tenant) {
      if (spec.sandbox !== true || enforced) throw fail(403, 'A tenantless manager binding is refused.');
    } else if (enforced && (!TENANT_ID.test(tenant) || String(actor.tenant || '').toLowerCase() !== tenant)) {
      throw fail(403, 'A verified tenant is required to bind a manager.');
    }
    this.recorded(() => {
      this.exec(`INSERT INTO manager_trust (owner, email, source, tenant, at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(owner, email, tenant) DO UPDATE SET
          source = CASE WHEN manager_trust.source = 'directory' AND excluded.source = 'staffing' THEN manager_trust.source ELSE excluded.source END,
          at = excluded.at`,
        owner, who, source, tenant, this.now());
      this.log('library', actor.email || actor.role, 'manager trust', `${source}`);
    });
    return { owner, email: who, source };
  }

  // The status write matches the revision and status just read. A concurrent change matches no row.
  writeStatus(query, ...params) {
    this.exec(query, ...params);
    const changed = Number(this.rows('SELECT changes() AS n')[0]?.n || 0);
    if (changed !== 1) throw fail(409, 'This reference changed. Open it again.');
  }

  setState(row, state, actor, action, detail) {
    const status = deriveStatus(state);
    this.recorded(() => {
      this.writeStatus('UPDATE refs SET state = ?, status = ?, quality_score = ? WHERE id = ? AND revision = ? AND status = ?',
        JSON.stringify(state), status, state.quality?.score ?? null, row.id, row.revision, row.storedStatus);
      this.reindex(row.id);
      this.touchVector(row.id);
      ob.sync(this, row.id, { was: row.storedStatus === 'published' }); // ATL-20: in this transaction, so a rolled-back change leaves no row
      this.log(row.id, actor, action, detail);
    });
    return status;
  }

  // Rates the current revision (docs/JEV_RATING.md §5.5, §6.4-§6.6, §7.3). The engine resolves in this order: rules when
  // the story has no text; jev with a key and the owner's consent; otherwise the review agent (today's path). One rating
  // per revision at a time: a call with the same engine joins the one in flight; a different engine starts a new
  // generation, and only the newest generation of the current revision is ever stored. An interactive call returns once
  // the primary rating is stored; a second opinion and the index continue in waitUntil (awaited inline without it).
  async review(user, id, { budget = 'interactive', waitUntil = null } = {}) {
    const row = this.row(id);
    if (!row || !this.access(row, user)) throw fail(404, 'Reference not found.');
    if (user.email !== 'atlas' && !this.canEdit(row, user)) throw fail(403, 'You cannot review this reference.');
    if (erasureHeld(row)) throw fail(409, ERASURE_HOLD_REFUSED);
    if (!this.complete && !this.rater?.available()) throw fail(503, 'The review agent is not available.');
    const engine = this.engineFor(row), key = row.id + ':' + row.revision, cur = this.inflight.get(key);
    if (cur && cur.engine === engine) {
      // The 2 s cap exists because the JEV-configured dialog polls (rating.running). Without a key the dialog is today's
      // and does not poll, so the person waits for the rating in flight, as they waited for their own review before JEV.
      const capped = budget === 'interactive' && this.rater?.available();
      await (capped ? waitAtMost(cur.first, this.rater?.budgets?.interactive?.deadlineMs ?? BUDGETS.interactive.deadlineMs) : cur.first);
      return this.get(user, id);
    }
    const gen = this.nextGen(row.id);
    let markFirst; const entry = { gen, engine, first: new Promise(r => { markFirst = r; }) };
    // `running` ends when the rating (and any second opinion) is stored, not when the index finishes.
    const release = () => { if (this.inflight.get(key) === entry) this.inflight.delete(key); };
    this.inflight.set(key, entry);
    entry.all = this.runRating(row, { engine, gen, budget, waitUntil, markFirst, release, actor: user.email })
      .finally(() => { release(); markFirst(); });
    entry.all.catch(() => {}); // awaited below or by waitUntil; never an unhandled rejection
    await entry.first;
    if (budget === 'interactive' && waitUntil) waitUntil(entry.all); else await entry.all;
    return this.get(user, id);
  }

  // refs.state.ratingGen: incremented and written back at once (a synchronous read-modify-write in the Durable Object).
  nextGen(id) {
    const stored = this.columnState(id) || {}, gen = (Number(stored.ratingGen) || 0) + 1;
    this.recorded(() => {
      this.exec('UPDATE refs SET state = ? WHERE id = ?', JSON.stringify({ ...stored, ratingGen: gen }), id);
      this.log(id, 'atlas', 'rating generation', String(gen));
    });
    return gen;
  }

  // Stores a rating only for the same revision and a generation that nothing newer superseded. A valid JEV answer is
  // kept for reuse (lastJev) even when its rating is dropped.
  storeRating(row, gen, quality, actor, lastJev = null) {
    const fresh = this.row(row.id);
    // A hold or a scrub that landed while the rating ran wins: nothing about the pre-erasure text is stored or re-queued.
    if (!fresh || fresh.merged_into || erasureHeld(fresh)) return false;
    if (fresh.revision === row.revision && JSON.stringify(fresh.data) !== JSON.stringify(row.data)) return false;
    if (fresh.revision !== row.revision || (Number(fresh.state.ratingGen) || 0) > gen) {
      if (lastJev) this.recorded(() => {
        this.exec('UPDATE refs SET state = ? WHERE id = ?', JSON.stringify({ ...(this.columnState(fresh.id) || {}), lastJev }), fresh.id);
        this.log(fresh.id, actor, 'rating kept', 'generation superseded');
      });
      return false;
    }
    const reviewed = acceptPublication(publicationTransition(fresh.state, { type: 'reviewed', id: fresh.id, quality, lastJev }), { id: fresh.id, event: 'reviewed' });
    if (!reviewed) return false;
    this.setState(fresh, reviewed.state, actor, 'reviewed', auditDetail(quality));
    return true;
  }

  emitRating(q, { fallback = q.fallbackReason, attempts = 0, hedged = 0, http = 0, asked = 0, escalated = 0, strict = 0, inputTokens = 0 } = {}) {
    const C = METRIC_CODES, n = x => (Number.isFinite(x) ? x : 0);
    const values = { engine: C.engine[q.engine] ?? 0, fallback: C.fallback[fallback || 'none'] ?? 0, status: C.status[q.status] ?? 0, ms: n(q.ms), attempts: n(attempts), hedged: n(hedged),
      http: n(http), cached: q.cached ? 1 : 0, asked: n(asked), holds: (q.holds || []).length, escalated: escalated ? 1 : 0, strict: strict ? 1 : 0,
      language: C.language[q.jev?.language?.code] ?? 0, input_tokens: n(inputTokens) };
    try { this.metric('story_rating', values); } catch { /* a metric never breaks a rating */ }
  }

  async runRating(row, { engine, gen, budget, waitUntil, markFirst, release, actor }) {
    const inline = !(budget === 'interactive' && waitUntil);
    const finish = async (stored, second = null) => {
      const idx = stored ? this.index(row.id).catch(() => {}) : null;
      if (!second) release(); // before markFirst: the caller's response must not say "running" for a finished rating
      markFirst();
      if (idx) { if (inline) await idx; else waitUntil(idx); }
      if (second) { try { await second; } finally { release(); } }
    };
    if (engine === 'rules') {
      const q = agentQuality({ ...noStoryQuality(row.data, { readyScore: this.readyScore, now: this.now }), revision: row.revision }, { engine: 'rules', fallbackReason: 'no_story', gen });
      const stored = this.storeRating(row, gen, q, actor);
      this.emitRating(q);
      return finish(stored);
    }
    let fallback = engine === 'jev' ? null : this.rater?.available() ? 'no_consent' : 'no_key', meta = {};
    if (engine === 'jev') {
      let done = null;
      // Any JEV failure falls back to the review agent. An unexpected error is recorded as `rejected` (metric 7): the
      // person still gets a rating, and the metric shows JEV did not answer.
      try { done = await this.jevRating(row, { gen, budget }); }
      catch (e) { fallback = e instanceof RatingError ? e.code : 'rejected'; meta = e instanceof RatingError ? e.meta : {}; }
      if (done) {
        const stored = this.storeRating(row, gen, done.quality, actor, done.lastJev);
        this.emitRating(done.quality, { ...done.meta, escalated: done.escalate, strict: done.quality.jev.strict });
        return finish(stored, stored && done.escalate && this.complete ? this.secondOpinion(row, gen, done, reviewDeadline(budget, this.rater)) : null);
      }
    }
    const deadlineMs = reviewDeadline(budget, this.rater), complete = typeof this.complete === 'function' ? completeWithin(this.complete, deadlineMs) : (async () => { throw new Error('no review agent'); });
    const t0 = Date.now(), q0 = await reviewReference(row.data, complete,
      { view: d => recordView(this, d), readyScore: this.readyScore, now: this.now, model: this.model });
    const q = agentQuality({ ...q0, revision: row.revision }, { fallbackReason: fallback, gen, ms: Date.now() - t0 });
    const stored = this.storeRating(row, gen, q, actor);
    this.emitRating(q, meta);
    return finish(stored);
  }

  // The JEV engine: rules first, the masked state, the body; the last answer is reused when the body is unchanged.
  async jevRating(row, { gen, budget }) {
    const t0 = Date.now();
    if (this.rater.blocked() === 'auth') throw new RatingError('auth'); // skipped until the key changes; never reused
    const input = ratingInput(this, row.data, { owner: row.owner, tenant: row.state?.tenant ?? row.tenant, ...(this.ratingView ? { view: this.ratingView } : {}) });
    const plan = questionPlan(row.data, input.figure), asked = plan.asked;
    const bodyText = JSON.stringify(requestBody(input.state, asked)), bodyHash = await sha256Hex(bodyText);
    const last = this.row(row.id)?.state?.lastJev;
    let answers, meta, lastJev = null, cached = false;
    if (last && last.bodyHash === bodyHash && last.rubric === RUBRIC_VERSION && last.answers) {
      answers = last.answers; cached = true; meta = { attempts: 0, hedged: 0, http: 0, inputTokens: 0 };
    } else {
      let r;
      try { r = await this.rater.rate(bodyText, JSON.stringify(input.state.reference), { asked, terms: input.terms, budget }); }
      catch (e) { throw e instanceof RatingError ? new RatingError(e.code, { ...e.meta, asked: asked.length }) : e; }
      answers = r.answers; meta = { attempts: r.attempts, hedged: r.hedged, http: r.http, inputTokens: r.inputTokens ?? 0 };
      lastJev = { bodyHash, rubric: RUBRIC_VERSION, model: MODEL, answers, inputTokens: r.inputTokens ?? 0 };
    }
    const strict = row.state.validation?.status === 'admin_bypass' && !row.state.test;
    const opts = { asked, ruled: plan.ruled, readyScore: this.readyScore, strict, ms: Date.now() - t0, cached, model: answers.model, now: this.now, revision: row.revision, gen };
    const { quality, escalate } = compose(row.data, answers, { ...opts, second: this.complete ? 'running' : 'unanswered' });
    return { quality, escalate, lastJev, meta: { ...meta, asked: asked.length }, unanswered: escalate ? compose(row.data, answers, { ...opts, second: 'unanswered' }).quality : null };
  }

  // §5.5 escalation: today's review agent decides, in the same generation. If it does not answer, the JEV rating stays
  // needs_work and says a reviewer should check the unsure parts.
  async secondOpinion(row, gen, done, deadlineMs = reviewDeadline('interactive', this.rater)) {
    const t0 = Date.now(), q0 = await reviewReference(row.data, completeWithin(this.complete, deadlineMs), { view: d => recordView(this, d), readyScore: this.readyScore, now: this.now, model: this.model });
    const strict = done.quality.jev.strict;
    if (q0.aiScore !== null) {
      const q = agentQuality({ ...q0, revision: row.revision }, { engine: 'review-agent', escalatedFrom: 'jev', fallbackReason: 'escalated', jev: done.quality.jev, holds: [], gen, ms: Date.now() - t0 });
      this.storeRating(row, gen, q, 'atlas');
      this.emitRating(q, { strict });
    } else {
      this.storeRating(row, gen, done.unanswered, 'atlas');
      this.emitRating({ ...done.unanswered, engine: 'rules', ms: Date.now() - t0 }, { fallback: 'escalated', strict });
    }
  }

  // Semantic index + duplicate detection (same project ID, or very similar anonymised content). Reciprocal flags.
  async index(id) {
    const row = this.row(id); if (!row) return;
    const vec = this.embed ? await this.embed(searchText(recordView(this, row.data))) : null;
    const storyTenant = String(row.tenant || row.state?.tenant || '').toLowerCase();
    // ATL-104: with a finished Vectorize backfill the duplicate check reads the 20 nearest stories, the stories written in the last
    // two minutes and the stories with the same project id (by index), never the whole tenant. Otherwise it scans, as before.
    const near = vec && this.#vectorTenant(storyTenant) ? await vx.candidateIds(this, storyTenant, vec, { topK: vx.NEIGHBOURS }) : null;
    const done = this.recorded(() => {
    // The awaits above let other writes in. If the story was erased, merged or revised meanwhile, this pass describes content
    // that is gone: nothing of it is written (the next rating indexes the new revision).
    const current = this.row(id);
    // A DPO hold changes neither the revision nor the data, and took the story out of Vectorize: it wins too.
    if (!current || current.merged_into || erasureHeld(current) || current.revision !== row.revision || JSON.stringify(current.data) !== JSON.stringify(row.data)) return;
    const pidKey =String(row.data?.details?.projectId || '').toLowerCase();
    const others = near
      ? this.rows("SELECT id, title, data, state, embedding, tenant FROM refs WHERE merged_into IS NULL AND id != ? AND lower(COALESCE(tenant, '')) = ? AND id IN (SELECT value FROM json_each(?))", id, storyTenant,
        JSON.stringify([...new Set([...near.ids, ...this.#recentIds(storyTenant), ...(pidKey ? this.rows("SELECT id FROM refs INDEXED BY refs_t_project WHERE lower(COALESCE(tenant, '')) = ? AND lower(json_extract(data, '$.details.projectId')) = ? AND merged_into IS NULL AND json_extract(data, '$.details.projectId') != ''", storyTenant, pidKey).map(r => r.id) : [])])]))
      : this.rows("SELECT id, title, data, state, embedding, tenant FROM refs WHERE merged_into IS NULL AND id != ? AND lower(COALESCE(tenant, '')) = ?", id, storyTenant);
    // Same guard as visibleRows: one bad row is logged and skipped, and nothing is written until every row has been parsed.
    const parsed = [];
    for (const o of others) {
      try {
        const data = JSON.parse(o.data);
        const state = JSON.parse(o.state);
        const embedding = o.embedding ? JSON.parse(o.embedding) : null;
        // JSON.parse('null') does not throw. A null state is unreadable, same as an unknown version: log the id and write nothing for that row.
        if (!data || typeof data !== 'object' || Array.isArray(data) || !state || typeof state !== 'object' || Array.isArray(state)) {
          malformedRow(o.id);
          continue;
        }
        parsed.push({ id: o.id, data, state, embedding });
      } catch {
        malformedRow(o.id);
      }
    }
    const mine = [], pid = String(row.data?.details?.projectId || '').toLowerCase(), writes = [];
    for (const o of parsed) {
      const od = o.data, sim = vec && o.embedding ? cosine(vec, o.embedding) : lexical(searchText(forModel(row.data)), searchText(forModel(od)));
      const sameId = !!(pid && String(od?.details?.projectId || '').toLowerCase() === pid);
      if (sameId || sim >= DUPLICATE) {
        const hit = { id: o.id, similarity: Math.round(sim * 100) / 100, sameProjectId: !!sameId };
        mine.push(hit);
        const list = (o.state.duplicates || []).filter(x => x.id !== id);
        list.push({ id, similarity: hit.similarity, sameProjectId: hit.sameProjectId });
        writes.push({ id: o.id, state: { ...o.state, duplicates: list.slice(0, 10) } });
      }
    }
    if (vec) { this.exec('UPDATE refs SET embedding = ? WHERE id = ?', JSON.stringify(vec), id); this.touchVector(id); }
    for (const write of writes) this.exec('UPDATE refs SET state = ? WHERE id = ?', JSON.stringify(write.state), write.id);
    mine.sort((a, b) => (b.sameProjectId - a.sameProjectId) || (b.similarity - a.similarity)); // strongest signal first
    const fresh = this.columnState(id) || {};
    this.exec('UPDATE refs SET state = ? WHERE id = ?', JSON.stringify({ ...fresh, duplicates: mine.slice(0, 10) }), id);
    if (mine.length) this.log(id, 'atlas', 'possible duplicate', String(mine.length));
    });
    this.wakeVectors(); // committed: push this story's vector
    return done;
  }

  // Natural-language recommendation: understand the context, retrieve by meaning, then rerank with reasons.
  async recommend(user, body = {}) {
    const query = str(obj(body).query, 1200), limit = Math.max(1, Math.min(10, Number(obj(body).limit) || 5));
    if (query.length < 8) throw fail(400, 'Describe the client or the meeting in a sentence.');
    if (!this.complete) throw fail(503, 'Recommendations are not available.');
    // The query is typed text: every model call gets its pseudonymised form, and what comes back to the caller is
    // un-masked with its map, so they read their own words (no trace of which names ATLAS knows).
    const q = pseudonymise(this, query), mine = forAuthor(this, q.map, { authorText: q.text });
    const target = parseTarget(await this.complete([{ role: 'system', content: TARGET_POLICY }, { role: 'user', content: q.text }]).catch(() => ''), q.text);
    const want = [target.searchText, target.industry, target.likelyChallenges.join('. '), target.capabilities.join(', ')].join('\n');
    // ATL-104: with a finished Vectorize backfill the candidates are the 100 nearest stories plus the ones written in the last two
    // minutes, each re-read from SQLite and passed through access(). Without it (or if Vectorize fails) every visible row is scanned.
    let qv = this.vectors && this.embed ? await this.embed(want).catch(() => null) : null;
    const near = qv ? await this.vectorPool(user, qv) : null;
    const pool = (near ? near.rows : this.visibleRows(user)).filter(reusable);
    if (!pool.length) return { target: mine(target), results: [], method: 'none', note: 'No references are available to you yet.' };
    if (!near) qv = qv ?? (this.embed ? await this.embed(want).catch(() => null) : null);
    const wins = winSignals(this, user); // bounded win-history boost (F7): order only, never model relevance, this tenant only
    // The industry's first word matches a sector only as its own word. Air does not boost repair or airline.
    const industryWord = target.industry ? target.industry.toLowerCase().split(/\s+/)[0] : '';
    const industryWordHit = industryWord ? new RegExp('(?<![\\p{L}\\p{N}])' + industryWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}])', 'u') : null;
    const scored = pool.map(([r, level]) => {
      const m = forModel(r.data), sem = qv && r.embedding ? cosine(qv, JSON.parse(r.embedding)) : null, lex = lexical(want, searchText(m));
      const boost = (industryWordHit && industryWordHit.test((r.data.sector || '').toLowerCase()) ? 0.05 : 0) + (wins.get(r.id)?.boost || 0);
      return { r, level, score: (sem ?? lex) + boost, similarity: sem ?? lex };
    }).sort((a, b) => b.score - a.score).slice(0, 12);
    const cards = scored.map(s => candidateCard(s.r.id, recordView(this, s.r.data)));
    const ranked = parseRerankStrict(await this.complete([{ role: 'system', content: RERANK_POLICY },
      { role: 'user', content: JSON.stringify({ context: { query: q.text, ...target }, candidates: cards }) }]).catch(() => ''), cards.map(c => c.id));
    // Unranked either way, but say which: the model did not answer (null) or nothing reached 30 ([]).
    const caveat = ranked ? 'Matched by similarity only; no candidate reached the relevance threshold of 30.' : 'Matched by similarity only; the ranking model did not answer.';
    const byId = new Map(scored.map(s => [s.r.id, s]));
    const results = (ranked?.length ? ranked : scored.slice(0, limit).map(s => ({ id: s.r.id, relevance: null, why: '', transferable: [], caveat })))
      .slice(0, limit).map(x => { const s = byId.get(x.id); return { ...this.summary(s.r, s.level, user), ...x, why: mine(x.why), transferable: mine(x.transferable), caveat: mine(x.caveat), similarity: Math.round(s.similarity * 100) / 100 }; });
    this.log('library', user.email, 'recommendation', `${results.length} results`);
    // Honest about a short list: Vectorize proposes at most 100 stories and access() removes what the reader may not see. No padding.
    const short = near && results.length < limit ? { note: `Only ${results.length} of the ${near.candidates} most similar references are visible to you; no others were added.` } : {};
    return { target: mine(target), results, method: (qv ? 'semantic' : 'lexical') + (ranked?.length ? ' + model ranking' : ''), label: 'Relevance and reasons are interpretation; open each reference for the facts.', ...short };
  }

  // Consolidation: one stronger reference; every consultant keeps access and their own contribution.
  async merge(user, body = {}) {
    this.demandTenant(user);
    if (!['admin', 'reviewer'].includes(user.role)) throw fail(403, 'Only a reviewer can merge references.');
    const keep = this.row(obj(body).keep), gone = this.row(obj(body).merge);
    if (!keep || !gone || keep.id === gone.id || keep.merged_into || gone.merged_into) throw fail(400, 'Choose two different active references.');
    if (!this.access(keep, user) || !this.access(gone, user)) throw fail(404, 'Reference not found.');
    if (erasureHeld(keep) || erasureHeld(gone)) throw fail(409, ERASURE_HOLD_REFUSED);
    const k = structuredClone(keep.data), g = gone.data;
    const people = [...k.details.consultants];
    for (const c of [{ name: g.consultant.name, email: gone.owner, role: g.consultant.role }, ...g.details.consultants])
      if ((c.name || c.email) && !people.some(p => (c.email && p.email === c.email) || (!c.email && p.name === c.name))) people.push(c);
    k.details.consultants = people.slice(0, 20);
    for (const key of ['technologies', 'deliverables', 'serviceLines', 'teamRoles']) k.details[key] = [...new Set([...k.details[key], ...g.details[key]])].slice(0, 15);
    k.details.links = [...k.details.links, ...g.details.links.filter(l => !k.details.links.some(x => x.url === l.url))].slice(0, 10);
    k.sources = [...k.sources, ...g.sources].slice(0, 20);
    // No name or email in the text: answers reach models through forModel and recordView (WOW_ZERO_CONFIG §5.9); who
    // contributed stays in details.consultants and members.
    // Same text is one contribution. A shorter line that merely sits inside the kept answer is still attributed.
    const keptContribution = str(k.answers[1], 6000), retiredContribution = str(g.answers[1], 6000);
    if (retiredContribution && retiredContribution !== keptContribution) k.answers[1] = ((k.answers[1] || '') + '\n\nContribution by another consultant: ' + g.answers[1]).trim().slice(0, 6000);
    for (const i of [0, 2, 3, 4, 5]) if (!k.answers[i] && g.answers[i]) k.answers[i] = g.answers[i];
    const moved = acceptPublication(publicationTransition(gone.state, { type: 'merged', id: gone.id }), { id: gone.id, event: 'merged' });
    if (!moved) throw fail(409, PUBLICATION_CHANGE_REFUSED);
    const plan = await this.revisionPlan({ ...user }, { id: keep.id, reference: k });
    if (typeof this.transactionSync !== 'function') throw fail(503, 'Atomic reference changes need storage.transactionSync.');
    this.recorded(() => {
      // The await above lets an erasure in: a DPO hold, or a scrub in place (same revision number). Both are seen here, in
      // the transaction, so the merge never writes the pre-erasure text, people or grants back.
      const keepNow = this.row(keep.id), goneNow = this.row(gone.id);
      if (erasureHeld(keepNow) || erasureHeld(goneNow)) throw fail(409, ERASURE_HOLD_REFUSED);
      if (!sameStory(keep, keepNow) || !sameStory(gone, goneNow)) throw fail(409, 'This reference changed. Open it again.');
      this.writeStatus('UPDATE refs SET merged_into = ?, status = ?, state = ? WHERE id = ? AND revision = ? AND status = ? AND merged_into IS NULL',
        keep.id, moved.status, JSON.stringify(moved.state), gone.id, gone.revision, gone.storedStatus);
      const keptState = this.columnState(keep.id) || {};
      const sharedWith = [...new Set([...(keptState.sharedWith || []), gone.owner].filter(Boolean))];
      this.exec('UPDATE refs SET state = ?, members = ? WHERE id = ?', JSON.stringify({ ...keptState, sharedWith }), (keepNow.members || ',') + sharedWith.join(',') + ',', keep.id);
      ob.sync(this, gone.id); // ATL-20: the retired story leaves its targets
      this.reindex(gone.id);
      this.reindex(keep.id);
      this.touchVector(gone.id, 'delete');
      this.touchVector(keep.id);
      this.log(gone.id, user.email, 'merged into', keep.id);
      if (!plan.unchanged) this.commitRevision({ ...plan, base: keep.revision }); // the merged text was built from this revision
      this.log(keep.id, user.email, 'consolidated', `merged ${gone.data.title} (${gone.id})`);
    });
    return this.summary(this.row(keep.id), 'full', user);
  }

  // Client-context slide content; the client name is added by code only for people allowed to see it.
  async slides(user, id, body = {}) {
    const row = this.row(id), level = this.access(row, user);
    if (!level) throw fail(404, 'Reference not found.');
    if (row.status !== 'published' && level !== 'full') throw fail(403, 'Only published references can be turned into slides.');
    if (erasureHeld(row)) throw fail(409, ERASURE_HOLD_REFUSED);
    if (!this.complete) throw fail(503, 'Slide generation is not available.');
    // The context is typed text: pseudonymised for the model, the slide text un-masked for the caller; the audit row
    // keeps only its length (it may name the prospect).
    const m = recordView(this, row.data), context = str(obj(body).context, 800), c = pseudonymise(this, context);
    const source = JSON.stringify(m);
    const out = parseSlides(await this.complete([{ role: 'system', content: SLIDES_POLICY }, { role: 'user', content: JSON.stringify({ context: c.text || 'A general client presentation.', reference: m }) }]).catch(() => ''), source + ' ' + c.text);
    if (!out) throw fail(502, 'The slide writer did not produce usable text. Try again.');
    // The slide model's await lets an erasure in: slides of a story held or scrubbed meanwhile are not returned.
    const current = this.row(row.id);
    if (erasureHeld(current)) throw fail(409, ERASURE_HOLD_REFUSED);
    if (!sameStory(row, current)) throw fail(409, 'This reference changed. Open it again.');
    const d = row.data.details;
    this.log(id, user.email, 'slides generated', `context ${context.length} characters`);
    return { ...forAuthor(this, c.map, { authorText: c.text })(out), reference: { id, title: row.data.title, status: row.status, revision: row.revision }, facts: { industry: row.data.sector, country: d.country, timeline: d.start || d.end ? `${d.start || '?'} – ${d.end || 'ongoing'}` : d.duration, team: d.teamSize ? `${d.teamSize} people` : '', technologies: d.technologies.slice(0, 6) },
      client: obj(body).includeClient && level === 'full' ? row.data.client.name : '', warning: row.status !== 'published' ? 'Draft reference: not validated for client use.'
        // An admin publish is published without both reviewer approvals: the slide must not call it validated.
        : row.state?.validation?.status === 'validated' ? '' : 'Admin-published reference: not validated by both reviewers.' };
  }

  analyticsScan(user) {
    this.demandTenant(user);
    const rows = this.visibleRows(user).map(([r, l]) => [r, l]), now = this.now();
    const count = (key, pick) => { const out = {}; for (const [r] of rows) for (const v of [].concat(pick(r)).filter(Boolean)) out[v] = (out[v] || 0) + 1; return Object.entries(out).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n })); };
    const pub = rows.filter(([r]) => r.status === 'published');
    const countries = [...new Set(rows.map(([r]) => r.data.details.country).filter(Boolean))];
    const coverage = Object.values(PRACTICES).map(p => ({ practice: p, countries: Object.fromEntries(countries.map(c => [c, pub.filter(([r]) => r.data.jev?.primary?.label === p && r.data.details.country === c).length])) }));
    const gaps = []; for (const row of coverage) for (const [c, n] of Object.entries(row.countries)) if (!n) gaps.push(`${row.practice} in ${c}`);
    const inviteTenant = String(user.tenant || '').toLowerCase();
    const openInvites = this.rows("SELECT project_id, title, email, reason FROM invitations WHERE status IN ('open','scheduled') AND (reference_id IS NULL OR reference_id = '') AND lower(COALESCE(tenant, '')) = ?", inviteTenant)
      .filter(i => ['admin', 'reviewer'].includes(user.role) || i.email === user.email);
    return {
      totals: { visible: rows.length, published: pub.length, byStatus: count('status', r => r.status) },
      byCountry: count('country', r => r.data.details.country), byServiceLine: count('service', r => r.data.details.serviceLines), byPractice: count('practice', r => r.data.jev?.primary?.label),
      byIndustry: count('industry', r => r.data.sector), byTechnology: count('tech', r => r.data.details.technologies), byConsultant: count('people', r => [r.data.consultant.name, ...r.data.details.consultants.map(c => c.name)]),
      byClient: ['admin', 'reviewer'].includes(user.role) ? count('client', r => r.data.client.name) : [],
      coverage, coverageGaps: gaps.slice(0, 40), strongest: pub.sort((a, b) => (b[0].quality_score || 0) - (a[0].quality_score || 0)).slice(0, 5).map(([r, l]) => this.summary(r, l, user)),
      needsEnrichment: rows.filter(([r]) => ['needs_work', 'changes_requested', 'in_review'].includes(r.status) || (r.next_review && r.next_review < now)).slice(0, 20).map(([r, l]) => ({ ...this.summary(r, l, user), stale: !!(r.next_review && r.next_review < now) })),
      activityWithoutReference: openInvites.slice(0, 20).map(i => ({ projectId: i.project_id, title: i.title, reason: i.reason })),
    };
  }

  async insights(user) {
    if (!['admin', 'reviewer'].includes(user.role)) throw fail(403, 'Commercial insights are for reviewers.');
    if (!this.complete) throw fail(503, 'Insights are not available.');
    const pub = this.recentPublished(user, 60); // ATL-104: paged by index; the scan is the oracle
    if (pub.length < 3) return { repeatedNeeds: [], emergingExpertise: [], offeringIdeas: [], gaps: [], label: 'interpretation', note: 'At least three published references are needed.' };
    const cards = pub.map(([r]) => candidateCard(r.id, recordView(this, r.data)));
    const out = parseInsights(await this.complete([{ role: 'system', content: INSIGHTS_POLICY }, { role: 'user', content: JSON.stringify({ references: cards }) }], 4000).catch(() => ''), cards.map(c => c.id));
    if (!out) throw fail(502, 'The insights model did not answer. Try again.');
    this.log('library', user.email, 'insights', `${pub.length} references`);
    return { ...out, titles: Object.fromEntries(pub.map(([r]) => [r.id, r.data.title])), basedOn: pub.length };
  }

  // ---- Interview invitations: lifecycle triggers and six-month updates. Nothing is ever sent automatically. ----
  invite(actor, body = {}, caller) {
    const b = obj(body), to = email(b.email);
    if (!to) throw fail(400, 'A consultant email is required.');
    const user = caller && typeof caller === 'object' ? caller : null;
    if (user?.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
    const tenant = user ? String(user.tenant || '').toLowerCase() : String(b.tenant || '').toLowerCase();
    if (b.tenant !== undefined && String(b.tenant).toLowerCase() !== tenant) throw fail(403, 'An invitation cannot choose a different tenant.');
    const reason = ['project_end', 'milestone', 'six_month_update', 'periodic_review', 'manual'].includes(b.reason) ? b.reason : 'manual';
    const refId = str(b.referenceId, 40), pid = str(b.projectId, 60);
    if (refId && user && !this.access(this.row(refId), user)) throw fail(404, 'Reference not found.');
    if (refId && !user && this.auditId(refId, tenant) !== refId) throw fail(404, 'Reference not found.');
    const dupe = this.rows("SELECT id FROM invitations WHERE lower(email) = ? AND reason = ? AND status IN ('open','scheduled') AND lower(project_id) = lower(?) AND reference_id = ? AND lower(COALESCE(tenant, '')) = ?", to, reason, pid, refId, tenant)[0];
    if (dupe) return this.rows('SELECT * FROM invitations WHERE id = ?', dupe.id)[0];
    const id = this.newId(), slot = slotStamp(b.slot) ? String(b.slot).slice(0, 25) : '';
    // 200 is the address ceiling in email() (util.js). A shorter cut stores a prefix erase cannot match.
    // A signed-in caller is always the sender. Only system callers (outreach, the six-month scan) name a source, so a
    // reviewer cannot put an invitation into someone else's data export.
    const source = str((user ? '' : b.source) || actor, 255);
    if (source.length > 254) throw fail(400, 'The invitation source is too long.');
    return this.recorded(() => {
      this.exec('INSERT INTO invitations (id, email, project_id, title, reason, slot, reference_id, status, created_at, source, tenant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, to, pid, str(b.title, 140), reason, slot, refId, slot ? 'scheduled' : 'open', this.now(), source, tenant);
      this.log(this.auditId(refId, tenant), actor, 'interview invitation', `${reason} for ${to}`);
      return this.rows('SELECT * FROM invitations WHERE id = ?', id)[0];
    });
  }
  invitations(user) {
    if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
    const tenant = String(user.tenant || '').toLowerCase();
    if (['admin', 'reviewer'].includes(user.role) && user.all) {
      const rows = this.rows("SELECT * FROM invitations WHERE lower(COALESCE(tenant, '')) = ? ORDER BY created_at DESC LIMIT 200", tenant);
      return rows.map(row => this.invitationView(user, row));
    }
    const aliases = [...new Set([user.email, user.mail].map(v => String(v || '').trim().toLowerCase()).filter(Boolean))];
    if (!aliases.length) return [];
    // sql-bound-fixed: 3
    const marks = aliases.map(() => '?').join(', ');
    return this.rows(`SELECT * FROM invitations WHERE lower(email) IN (${marks}) AND status IN ('open','scheduled') AND lower(COALESCE(tenant, '')) = ? ORDER BY created_at DESC`, ...aliases, tenant)
      .map(row => this.invitationView(user, row));
  }
  invitationView(user, row) {
    const refId = String(row?.reference_id || '');
    const base = { id: row.id, status: row.status, reason: row.reason, slot: row.slot || '', created_at: row.created_at, tenant: row.tenant || '' };
    if (!refId) return { ...base, title: row.title || '', project_id: row.project_id || '' };
    const linked = this.row(refId);
    const linkedTenant = String(linked?.tenant || linked?.state?.tenant || '').toLowerCase();
    if (!linked || !this.access(linked, user) || linkedTenant !== String(row.tenant || '').toLowerCase()) return base;
    return { ...base, title: row.title || '', project_id: row.project_id || '', reference_id: refId };
  }
  updateInvitation(user, id, body = {}) {
    const inv = this.rows('SELECT * FROM invitations WHERE id = ?', String(id))[0];
    const aliases = this.identityAliases(user);
    if (!inv || (!aliases.includes(String(inv.email || '').toLowerCase()) && !['admin', 'reviewer'].includes(user.role))) throw fail(404, 'Invitation not found.');
    // Present tenants are compared even when enforcement is off. Two blanks stay the local sandbox.
    if (!sameTenant(inv.tenant, user.tenant, user.tenantEnforced === true)) throw fail(404, 'Invitation not found.');
    const action = obj(body).action;
    if (!['schedule', 'dismiss', 'done'].includes(action)) throw fail(400, 'Unknown action.');
    const step = noteInvitation(invitationTransition({ id: inv.id, status: inv.status }, { type: action }));
    if (!step.ok) throw fail(409, INVITATION_REFUSAL);
    const held = () => this.rows('SELECT status FROM invitations WHERE id = ?', inv.id)[0]?.status;
    const refuse = () => { noteInvitation({ rejection: { id: inv.id, phase: inv.status, event: action } }); throw fail(409, INVITATION_REFUSAL); };
    const nextRef = str(obj(body).referenceId, 40);
    const existingRef = String(inv.reference_id || '');
    const openRef = refId => {
      if (!refId) return false;
      const linked = this.row(refId);
      const linkedTenant = String(linked?.tenant || linked?.state?.tenant || '').toLowerCase();
      return !!(linked && this.access(linked, user) && linkedTenant === String(inv.tenant || '').toLowerCase());
    };
    if (action === 'done') {
      if (!nextRef && !existingRef) throw fail(400, 'A reference is required.');
      if (existingRef && !openRef(existingRef)) throw fail(404, 'Reference not found.');
      if (nextRef && !openRef(nextRef)) throw fail(404, 'Reference not found.');
    }
    const keptRef = action === 'done' && nextRef ? nextRef : existingRef;
    const storyOpen = openRef(keptRef);
    if (keptRef && !storyOpen) {
      if (action !== 'dismiss') throw fail(404, 'Reference not found.');
      return this.recorded(() => {
        this.exec(`UPDATE invitations SET status = 'dismissed' WHERE id = ? AND ${OPEN_INVITATION_SQL}`, inv.id);
        if (held() !== 'dismissed') refuse();
        this.log('library', user.email, 'invitation dismiss', inv.reason);
        return this.invitationView(user, this.rows('SELECT * FROM invitations WHERE id = ?', inv.id)[0]);
      });
    }
    const auditOn = storyOpen ? this.auditFor(user, keptRef, inv.tenant) : 'library';
    if (action === 'schedule') { const slot = String(obj(body).slot || ''); if (!slotStamp(slot)) throw fail(400, 'Pick a date and time.'); }
    return this.recorded(() => {
      if (action === 'schedule') this.exec(`UPDATE invitations SET slot = ?, status = 'scheduled' WHERE id = ? AND ${OPEN_INVITATION_SQL}`, String(obj(body).slot || '').slice(0, 25), inv.id);
      else if (action === 'dismiss') this.exec(`UPDATE invitations SET status = 'dismissed' WHERE id = ? AND ${OPEN_INVITATION_SQL}`, inv.id);
      else if (action === 'done') this.exec(`UPDATE invitations SET status = 'done', reference_id = ? WHERE id = ? AND ${OPEN_INVITATION_SQL}`, nextRef || inv.reference_id, inv.id);
      else throw fail(400, 'Unknown action.');
      const expectStatus = action === 'schedule' ? 'scheduled' : action === 'dismiss' ? 'dismissed' : 'done';
      if (held() !== expectStatus) refuse();
      this.log(auditOn, user.email, 'invitation ' + action, inv.reason);
      return this.invitationView(user, this.rows('SELECT * FROM invitations WHERE id = ?', inv.id)[0]);
    });
  }
  // ATL-105: one slice of the scan. `after` is the last { next_review, id } done (null at the start); `units` bounds the work (a row read
  // costs 1, an audited invitation 10). { invited, examined, last, done }. scanStale() below is every slice in a loop.
  // `skip(address)` (ATL-125b follow-up, optional): true means do not invite that address (a SCIM-deprovisioned person); counted as `suppressed`.
  scanStaleSlice(user = {}, { after = null, units = 2000, skip = null } = {}) {
    const limit = Math.max(1, Math.trunc(units));
    const [nr, id] = after ? [String(after.next_review ?? ''), String(after.id ?? '')] : ['', ''];
    const batch = this.rows('SELECT id, owner, title, data, state, status, next_review FROM refs WHERE merged_into IS NULL AND next_review < ? AND (next_review, id) > (?, ?) ORDER BY next_review, id LIMIT ?', this.now(), nr, id, limit);
    const tenant = user.tenantEnforced === true ? String(user.tenant || '').toLowerCase() : '';
    let invited = 0, spent = 0, last = after, examined = 0, suppressed = 0;
    this.scan(() => {
      for (const raw of batch) {
        if (spent >= limit) break; // the budget is spent: the rest comes in the next slice
        spent++; examined++; last = { next_review: raw.next_review, id: raw.id };
        const r = readStoredStory(raw);
        if (!r || r.status === 'withdrawn' || !sameTenant(r.state?.tenant, user.tenant, user.tenantEnforced === true)) continue;
        const recordTenant = String(r.state?.tenant || '');
        let projectId = '';
        try { projectId = r.data.details.projectId; }
        catch { malformedRow(r.id); continue; }
        const to = this.reachableOwnerAddress({ owner: r.owner, tenant: recordTenant, state: { tenant: recordTenant } });
        if (!to) continue;
        if (skip && skip(to)) { suppressed++; continue; }
        this.invite('atlas', { email: to, reason: 'six_month_update', referenceId: r.id, projectId, title: r.title, source: 'six-month scan', tenant });
        invited++; spent += 9;
      }
    });
    return { invited, examined, last, done: examined === batch.length && batch.length < limit, ...(suppressed ? { suppressed } : {}) };
  }
  // Daily: every reference not updated for six months gets one open update invitation for its owner.
  // The status compare is the decoded publication status. CAS still compares the stored column.
  scanStale(user = {}) {
    let after = null, invited = 0;
    for (;;) {
      const r = this.scanStaleSlice(user, { after, units: 2000 });
      invited += r.invited;
      if (r.done) return invited;
      after = r.last;
    }
  }

  // ---- Corporate export / import. Verified admins only, tenant-scoped, audited. No story text in the audit line. ----
  exportAll(user) {
    if (user.role !== 'admin') throw fail(403, 'Export is for a verified admin.');
    if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
    const references = this.rows('SELECT id, owner, status, revision, updated_at, data, state FROM refs WHERE merged_into IS NULL')
      .filter(r => {
        let recordTenant = '';
        try { recordTenant = JSON.parse(r.state || '{}').tenant || ''; }
        catch { malformedRow(r.id); return false; }
        return sameTenant(recordTenant, user.tenant, user.tenantEnforced === true);
      })
      .map(readStoredStory)
      .filter(Boolean)
      .map(viewed => ({ id: viewed.id, owner: viewed.owner, status: viewed.status, revision: viewed.revision, updatedAt: viewed.updated_at, quality: viewed.state.quality?.score ?? null, reference: viewed.data }));
    this.log('library', user.email, 'admin export', `${references.length} references`);
    return { schema: 'atlas.reference.v1', exportedAt: this.now(), references };
  }
  async importAll(user, body = {}) {
    if (user.role !== 'admin') throw fail(403, 'Import is for a verified admin.');
    if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
    const all = Array.isArray(obj(body).references) ? obj(body).references : [];
    const items = all.slice(0, 500), out = { created: 0, unchanged: 0, rejected: [] };
    // Rows past 500 are not imported, and are counted as rejected so the totals add up to what was sent.
    for (const [i, it] of items.entries()) {
      try { const r = await this.upsert(user, { localId: 'import:' + str(obj(it).externalId || obj(it).id || String(i), 80), reference: obj(it).reference || it }); r.unchanged ? out.unchanged++ : out.created++; }
      catch (e) { out.rejected.push({ index: i, error: e.message }); }
    }
    for (let i = items.length; i < all.length; i++) out.rejected.push({ index: i, error: 'Import is limited to 500 rows per request.' });
    this.log('library', user.email, 'import', JSON.stringify({ created: out.created, unchanged: out.unchanged, rejected: out.rejected.length }));
    return out;
  }

  validate(user, id, body = {}) {
    this.demandTenant(user);
    const row = this.row(id);
    if (!row || !this.access(row, user)) throw fail(404, 'Reference not found.');
    const lane = body.lane === 'manager' ? 'manager' : body.lane === 'presales' ? 'presales' : '';
    if (!lane) throw fail(400, 'Choose a lane: manager or presales.');
    if (lane === 'manager' && !this.canManagerApprove(row, user)) throw fail(403, 'Only the trusted manager from directory or staffing can approve this lane.');
    if (lane === 'presales' && !this.canPresalesApprove(row, user)) throw fail(403, 'Only a verified bid/pre-sales reviewer can approve this lane.');
    if (this.authoredCurrent(row, user)) throw fail(403, 'You wrote this revision. Another person decides it.');
    const decision = body.decision === 'request_changes' ? 'changes_requested' : body.decision === 'validate' ? 'approved' : '';
    if (!decision) throw fail(400, 'Choose validate or request_changes.');
    const note = str(body.note, 500);
    if (decision === 'changes_requested' && !note) throw fail(400, 'Say what should change.');
    const decided = acceptPublication(publicationTransition(row.state, { type: 'decided', id: row.id, lane, decision, by: user.email, at: this.now(), note }), { id: row.id, event: 'decided' });
    if (!decided) throw fail(409, PUBLICATION_CHANGE_REFUSED);
    if (decided.unchanged) return this.get(user, id);
    this.setState(row, decided.state, user.email, lane + ' ' + decision, lane);
    return this.get(user, id);
  }

  async adminPublish(user, id, body = {}) {
    if (user.role !== 'admin') throw fail(403, 'Only a verified admin can publish without the two approvals.');
    this.demandTenant(user);
    const row = this.row(id);
    if (!row || !this.access(row, user)) throw fail(404, 'Reference not found.');
    const test = body.test === true;
    const published = acceptPublication(publicationTransition(row.state, { type: 'admin_published', id: row.id, test, by: user.email, at: this.now() }), { id: row.id, event: 'admin_published' });
    if (!published) throw fail(409, PUBLICATION_CHANGE_REFUSED);
    this.setState(row, published.state, user.email, 'admin-publish-bypass', test ? 'test' : 'publish');
    await recordUsage(this, user, { kind: 'admin_publish', feature: 'library', outcome: test ? 'test' : 'publish', tokenStatus: 'missing' });
    return this.get(user, id);
  }

  withdraw(user, id, body = {}) {
    const row = this.row(id);
    if (!row || !this.access(row, user)) throw fail(404, 'Reference not found.');
    if (!this.canEdit(row, user)) throw fail(403, 'You cannot withdraw this reference.');
    const withdrawn = acceptPublication(publicationTransition(row.state, { type: 'withdrawn', id: row.id }), { id: row.id, event: 'withdrawn' });
    if (!withdrawn) throw fail(409, PUBLICATION_CHANGE_REFUSED);
    this.setState(row, withdrawn.state, user.email, 'withdrawn', str(body.note, 300));
    return this.get(user, id);
  }

  reinstate(user, id) {
    this.demandTenant(user);
    const row = this.row(id);
    if (!row || !sameTenant(row.tenant || row.state?.tenant, user.tenant, user.tenantEnforced === true)) throw fail(404, 'Reference not found.');
    if (!['admin', 'reviewer'].includes(user.role)) throw fail(403, 'Only a reviewer can reinstate a reference.');
    if (erasureHeld(row)) throw fail(409, ERASURE_HOLD_REFUSED);
    const reinstated = acceptPublication(publicationTransition(row.state, { type: 'reinstated', id: row.id, mergedInto: row.merged_into || '' }), { id: row.id, event: 'reinstated' });
    if (!reinstated) throw fail(409, row.merged_into ? 'This reference was merged into another one.' : PUBLICATION_CHANGE_REFUSED);
    this.setState(row, reinstated.state, user.email, 'reinstated', '');
    return this.get(user, id);
  }
}
