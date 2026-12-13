// Admin metrics, journey and privacy routes. Every handler checks the server role again.
import { fail, str } from './util.js';
import { sameTenant, TENANT_ID } from './authz.js';
import { ensure as ensureVoiceRuns, eraseVoiceRunsFor, purgeVoiceRuns } from './voice-runs.js';
import { queryMetrics, recordUsage, purgeTelemetry, ensureTelemetry, personaKey, personaKeySync } from './telemetry.js';
import { toCsv } from './csvsafe.js';
import { journeyView, saveJourney, mapDraft, ensureJourney, journeyMatches, journeyTenant, journeyExport, omittedRow, JOURNEY_COUNT_SQL, JOURNEY_DELETE_SQL } from './journey.js';
import { deleteOwnedProfile, ensure as ensureProfile, profileSelection } from './profile.js';
import { placeholders, readChunks, writeChunks, withTransaction } from './sql-bound.js';
import { readPublication } from './publication.js';
import { studioRoutes } from './studio.js';
import { scimRecordFor, eraseScimRecordFor } from './scim.js';

function metricQuery(url, bucket = 'day') {
  const q = url?.searchParams || new URLSearchParams();
  return { from: q.get('from') || '', to: q.get('to') || '', bucket: q.get('bucket') || bucket, afterAt: q.get('afterAt') || '', afterId: q.get('afterId') || '' };
}
function dsarStores() {
  return {
    coveredLocal: ['journey for this subject and tenant', 'profile for this subject and tenant', 'telemetry for this persona and tenant', 'manager trust for this subject and tenant', 'this subject\'s directory row for this tenant', 'invitations addressed to this subject in this tenant, and the sender field on invitations this subject sent in this tenant', 'the names on this subject\'s SCIM provisioning record in this tenant (the objectId, flags and times stay as the lockout tombstone)'],
    retained: [
      { store: 'legacy-blank-tenant-rows', action: 'quarantined', note: 'Blank ownership stays blank. It was not assigned a tenant and was not deleted by this request. A privacy export names it legacy_unscoped and does not include its content. An operator resolves it by a reviewed migration that assigns the tenant.' },
      { store: 'hindsight-bank', action: 'not-contacted', note: 'The vendor bank was not called. A subject-only bank is not read when a verified tenant is present, and it was not deleted.' },
      { store: 'interview-object', action: 'not-deleted', note: 'The Interview object was not opened and was not erased.' },
      { store: 'vendor-logs', action: 'not-asserted' },
      { store: 'directory-and-audit', action: 'retained', note: 'Directory keys and invitation counts for this subject and tenant are listed in outcomes. Audit rows are not deleted. This response does not report another person\'s row.' },
    ],
    complete: false,
  };
}
const tableReady = (lib, name) => lib.rows("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).length > 0;
const erasureToken = () => 'erased:' + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');
function tokenOf(ctx) {
  const given = String(ctx?.token || '');
  return /^erased:[0-9a-f]{12}$/.test(given) ? given : erasureToken();
}
function subjectAliases(user) {
  return [...new Set([user?.email, user?.mail].map(v => String(v || '').trim().toLowerCase()).filter(Boolean))];
}
// Journey and telemetry are the same for both callers. Trust and directory take an explicit mode:
// 'tenant' is the privacy-delete contract from main, 'subject' is the subject-erasure contract.
export function eraseJourneyFor(lib, user) {
  if (!tableReady(lib, 'journey')) ensureJourney(lib);
  const tenant = String(user.tenant || '').trim().toLowerCase();
  const n = lib.rows(JOURNEY_COUNT_SQL, user.email, tenant)[0].n;
  if (n) lib.exec(JOURNEY_DELETE_SQL, user.email, tenant);
  return n;
}
export function eraseTelemetryFor(lib, user) {
  if (!tableReady(lib, 'telemetry')) ensureTelemetry(lib);
  const tenant = String(user.tenant || '').trim().toLowerCase();
  const persona = personaKeySync(user);
  const n = lib.rows("SELECT COUNT(*) AS n FROM telemetry WHERE persona = ? AND lower(COALESCE(tenant, '')) = ?", persona, tenant)[0].n;
  if (n) lib.exec("DELETE FROM telemetry WHERE persona = ? AND lower(COALESCE(tenant, '')) = ?", persona, tenant);
  eraseVoiceRunsFor(lib, user); // the persona's voice run summaries go with it
  return n;
}
function requireMode(ctx) {
  const mode = ctx?.mode;
  if (mode !== 'tenant' && mode !== 'subject') throw new Error('This erasure requires mode "tenant" or "subject".');
  return mode;
}
export function eraseManagerTrustFor(lib, user, ctx = {}) {
  if (!tableReady(lib, 'manager_trust')) return 0;
  const mode = requireMode(ctx);
  const tenant = String(user.tenant || '').trim().toLowerCase();
  const aliases = subjectAliases(user);
  if (!aliases.length) return 0;
  const marks = placeholders(aliases.length);
  if (mode === 'tenant') {
    const n = lib.rows(`SELECT COUNT(*) AS n FROM manager_trust WHERE lower(COALESCE(tenant, '')) = ? AND (lower(owner) IN (${marks}) OR lower(email) IN (${marks}))`, tenant, ...aliases, ...aliases)[0].n;
    if (n) lib.exec(`DELETE FROM manager_trust WHERE lower(COALESCE(tenant, '')) = ? AND (lower(owner) IN (${marks}) OR lower(email) IN (${marks}))`, tenant, ...aliases, ...aliases);
    return n;
  }
  const token = tokenOf(ctx);
  const managers = lib.rows(`SELECT owner, email FROM manager_trust WHERE lower(COALESCE(tenant, '')) = ? AND lower(email) IN (${marks}) AND lower(owner) NOT IN (${marks})`, tenant, ...aliases, ...aliases);
  let n = 0;
  for (const row of managers) {
    const clash = lib.rows("SELECT 1 AS x FROM manager_trust WHERE owner = ? AND email = ? AND lower(COALESCE(tenant, '')) = ?", row.owner, token, tenant);
    if (clash.length) lib.exec("DELETE FROM manager_trust WHERE owner = ? AND email = ? AND lower(COALESCE(tenant, '')) = ?", row.owner, row.email, tenant);
    else lib.exec("UPDATE manager_trust SET email = ? WHERE owner = ? AND email = ? AND lower(COALESCE(tenant, '')) = ?", token, row.owner, row.email, tenant);
    n++;
  }
  const own = lib.rows(`SELECT COUNT(*) AS n FROM manager_trust WHERE lower(COALESCE(tenant, '')) = ? AND lower(owner) IN (${marks})`, tenant, ...aliases)[0].n;
  if (own) lib.exec(`DELETE FROM manager_trust WHERE lower(COALESCE(tenant, '')) = ? AND lower(owner) IN (${marks})`, tenant, ...aliases);
  return n + own;
}
function directoryKeys(user) {
  const mail = String(user.mail || '').toLowerCase();
  const oid = /^[0-9a-f-]{36}:([0-9a-f-]{36})$/.exec(String(user.email || '').toLowerCase())?.[1] || '';
  return [...new Set([mail, oid ? 'oid:' + oid : ''].filter(Boolean))];
}
function deleteDirectoryKeys(lib, tenant, keys) {
  if (!keys.length) return 0;
  const marks = placeholders(keys.length);
  const n = lib.rows(`SELECT COUNT(*) AS n FROM directory WHERE lower(COALESCE(tenant, '')) = ? AND lower(key) IN (${marks})`, tenant, ...keys)[0].n;
  if (n) lib.exec(`DELETE FROM directory WHERE lower(COALESCE(tenant, '')) = ? AND lower(key) IN (${marks})`, tenant, ...keys);
  return n;
}
// Received: invitations.email is this subject (invite writes the consultant address there).
// Sent: invitations.source is a full alias. str(alias, 60) is that whole alias only when the alias
// is no longer than 60 characters. A longer actor's 60-character prefix is shared and is not matched.
// A row whose recipient is also the subject is deleted, not scrubbed. Each sent row gets its own token.
// The tenant compare trims the same ends as journeyTenant (JavaScript trim), then lowercases.
// SQLite trim() with one argument removes only U+0020, so a tab or other JavaScript space
// around the same tenant id would stay. The character set is bound, not interpolated.
// Counts are changes() after the write.
const JS_TRIM_CHARS = String.fromCharCode(
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
);
export function eraseSubjectInvitations(lib, user, tenant) {
  if (!tableReady(lib, 'invitations')) return { removed: 0, scrubbed: 0 };
  const aliases = subjectAliases(user);
  if (!aliases.length) return { removed: 0, scrubbed: 0 };
  const prefixes = [...new Set(aliases.filter(alias => alias.length <= 60).map(alias => str(alias, 60).toLowerCase()).filter(Boolean))];
  const scope = "lower(trim(COALESCE(tenant, ''), ?)) = ?";
  const aliasMarks = placeholders(aliases.length);
  const sourceMatch = prefixes.length
    ? `(lower(source) IN (${aliasMarks}) OR lower(source) IN (${placeholders(prefixes.length)}))`
    : `lower(source) IN (${aliasMarks})`;
  lib.exec(`DELETE FROM invitations WHERE ${scope} AND lower(email) IN (${aliasMarks})`, JS_TRIM_CHARS, tenant, ...aliases);
  const removed = Number(lib.rows('SELECT changes() AS n')[0]?.n || 0);
  const sentSql = `${scope} AND ${sourceMatch} AND lower(email) NOT IN (${aliasMarks})`;
  const sentArgs = prefixes.length ? [JS_TRIM_CHARS, tenant, ...aliases, ...prefixes, ...aliases] : [JS_TRIM_CHARS, tenant, ...aliases, ...aliases];
  const sent = lib.rows(`SELECT id FROM invitations WHERE ${sentSql}`, ...sentArgs);
  let scrubbed = 0;
  for (const row of sent) {
    lib.exec(`UPDATE invitations SET source = ? WHERE id = ? AND ${sentSql}`, tokenOf({}), row.id, ...sentArgs);
    scrubbed += Number(lib.rows('SELECT changes() AS n')[0]?.n || 0);
  }
  return { removed, scrubbed };
}
function eraseInvitations(lib, user, tenant) {
  return eraseSubjectInvitations(lib, user, tenant);
}
function outcomeDetail(outcome) {
  const line = outcome.store + ' ' + outcome.removed;
  if (!Object.hasOwn(outcome, 'scrubbed')) return line;
  return line + ' scrubbed ' + (Number(outcome.scrubbed) || 0);
}
export function eraseDirectoryFor(lib, user, ctx = {}) {
  if (!tableReady(lib, 'directory')) return 0;
  const mode = requireMode(ctx);
  const tenant = String(user.tenant || '').trim().toLowerCase();
  const keys = directoryKeys(user);
  if (mode === 'tenant') return deleteDirectoryKeys(lib, tenant, keys);
  const aliases = subjectAliases(user);
  let n = 0;
  if (aliases.length) {
    const marks = placeholders(aliases.length);
    const exclude = keys.length ? ` AND lower(key) NOT IN (${placeholders(keys.length)})` : '';
    const refs = lib.rows(`SELECT COUNT(*) AS n FROM directory WHERE lower(COALESCE(tenant, '')) = ? AND lower(COALESCE(manager_email, '')) IN (${marks})${exclude}`, tenant, ...aliases, ...keys)[0].n;
    if (refs) {
      lib.exec(`UPDATE directory SET manager_email = ? WHERE lower(COALESCE(tenant, '')) = ? AND lower(COALESCE(manager_email, '')) IN (${marks})${exclude}`, tokenOf(ctx), tenant, ...aliases, ...keys);
      n += refs;
    }
  }
  return n + deleteDirectoryKeys(lib, tenant, keys);
}
export function deny(user) {
  if (user.role !== 'admin') throw fail(403, 'The admin dashboard is only for a verified admin.');
  if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
}

export async function adminRoutes(ctx) {
  const { method, parts, user, lib, env = {}, url } = ctx;
  deny(user);
  const action = parts[1] || '';
  if (method === 'GET' && action === 'metrics') {
    const q = url?.searchParams || new URLSearchParams();
    return { body: queryMetrics(lib, user, env, metricQuery(url, q.get('bucket') || 'day')) };
  }
  if (method === 'GET' && action === 'export') {
    const metrics = queryMetrics(lib, user, env, metricQuery(url, 'day'));
    const rows = metrics.series.map(p => ({ bucket: p.bucket, events: p.events, errors: p.errors, actualTokens: p.actualTokens ?? '', missingTokenEvents: p.missingTokens }));
    lib.log('library', user.email, 'admin metrics export', `${rows.length} buckets`);
    await recordUsage(lib, user, { kind: 'export', feature: 'admin', outcome: 'metrics', tokenStatus: 'missing' });
    return { body: { filename: 'atlas-admin-metrics.csv', csv: toCsv(['bucket', 'events', 'errors', 'actualTokens', 'missingTokenEvents'], rows), metrics } };
  }
  if (action === 'studio') return studioRoutes(ctx, parts.slice(2), 'admin');
  if (method === 'POST' && action === 'publish') {
    const id = String(ctx.body?.id || parts[2] || '');
    return { body: await lib.adminPublish(user, id, ctx.body || {}) };
  }
  throw fail(404, 'Not found.');
}

export async function journeyRoutes(ctx) {
  const { method, user, lib, parts } = ctx;
  if (!user.email || user.role === 'external') throw fail(403, 'Sign in to use the journey.');
  if (method === 'GET' && !parts[1]) return { body: journeyView(lib, user) };
  if (method === 'GET' && parts[1] === 'map-draft') return { body: mapDraft(journeyView(lib, user)) };
  if (method === 'POST' && !parts[1]) return { body: await saveJourney(lib, user, ctx.body) };
  throw fail(404, 'Not found.');
}

// Empty text is an empty object. Anything that is not an object is unreadable.
function jsonObject(raw) {
  try {
    const value = JSON.parse(raw || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value;
  } catch { return null; }
}

// A readable story keeps the tenant stored in its state. An unreadable one can only be scoped by the row's tenant column.
function exportStories(rows, user) {
  const stories = [];
  const omitted = [];
  const enforced = user.tenantEnforced === true;
  for (const row of rows) {
    const stored = jsonObject(row.state);
    if (!stored) {
      if (sameTenant(row.tenant, user.tenant, enforced)) omitted.push(omittedRow(row.id, 'story'));
      continue;
    }
    if (!sameTenant(stored.tenant || '', user.tenant, enforced)) continue;
    const viewed = readPublication(stored);
    stories.push({ id: row.id, title: row.title, status: viewed.status == null ? row.status : viewed.status, updatedAt: row.updated_at });
  }
  omitted.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { stories, omitted };
}

// The same profile migration and the same profileSelection the read, write and erasure use. A missing table or
// no folded match is absence. A blank-tenant row for this subject is named and not returned. An unreadable edits
// or consents value is an omission; the other part is returned. Further folded matches are named and not merged.
function exportProfile(lib, email, tenant) {
  ensureProfile(lib);
  let selected;
  try { selected = profileSelection(lib, email, tenant); }
  catch (error) {
    if (String(error && error.message).includes('no such table')) return { profile: null, omitted: [] };
    throw error;
  }
  const omitted = [];
  for (const row of selected.unscoped) omitted.push(omittedRow(row.id, 'profile', 'legacy_unscoped'));
  for (const row of selected.collapsed) omitted.push(omittedRow(row.id, 'profile', row.reason || 'duplicate'));
  if (!selected.matched.length) return { profile: null, omitted };
  const row = selected.matched[0];
  const profile = {};
  const edits = jsonObject(row.edits);
  const consents = jsonObject(row.consents);
  if (edits) profile.edits = edits;
  else omitted.push(omittedRow('edits', 'profile'));
  if (consents) profile.consents = consents;
  else omitted.push(omittedRow('consents', 'profile'));
  profile.updatedAt = row.updated_at;
  for (const extra of selected.matched.slice(1)) omitted.push(omittedRow(extra.id, 'profile', 'duplicate'));
  return { profile, omitted };
}

// The tenant is one parameter and the alias list is bound twice. Chunks of aliases stay
// at or under 100. The row deletes share one transaction, and they join a transaction
// the caller already opened.
export function eraseManagerTrust(lib, tenant, aliases) {
  if (!aliases.length) return 0;
  const ids = [...new Set(readChunks(lib, aliases, {
    fixed: 1,
    copies: 2,
    sql: chunk => `SELECT rowid AS id FROM manager_trust WHERE lower(COALESCE(tenant, '')) = ? AND (lower(owner) IN (${placeholders(chunk.length)}) OR lower(email) IN (${placeholders(chunk.length)}))`,
    params: chunk => [tenant, ...chunk, ...chunk],
  }).map(row => row.id))];
  writeChunks(lib, [{
    values: ids,
    sql: chunk => `DELETE FROM manager_trust WHERE rowid IN (${placeholders(chunk.length)})`,
    params: chunk => chunk,
  }]);
  return ids.length;
}

// The purges keep 7 to 3650 days. A blank, zero, or non-numeric setting is 180.
// The disclosure names that same period (cursor #153).
export function telemetryRetainDays(value) {
  return Math.min(3650, Math.max(7, Number(value) || 180));
}

export async function privacyRoutes(ctx) {
  const { method, user, lib, env = {}, parts } = ctx;
  if (!user.email) throw fail(401, 'Sign in first.');
  if (method === 'GET' && parts[1] === 'disclosure') {
    return { body: {
      consent: { interview: 'interview-v2', spokenAsk: 'spoken-ask-v1', memory: 'memory-v1' },
      recording: 'The microphone starts only after the purpose consent for this session. Stop ends capture. Revoke deletes the local consent flag for spoken Ask.',
      textOnly: 'Project notes, the journey and the reference can be typed. Voice is optional.',
      retention: {
        appTelemetryDays: telemetryRetainDays(env.ATLAS_TELEMETRY_DAYS),
        profileUnseenDays: 395,
        directoryPullCacheDays: 30,
        vendorDeletion: 'not-asserted',
      },
      processors: [
        { name: 'This ATLAS deployment', processes: 'Account, stories, journey, pseudonymous metrics' },
        { name: 'Voice provider configured on the server', processes: 'Audio and transcript only after interview consent. Which provider is running is an operator setting.', usage: 'unknown-until-runtime' },
        { name: 'Optional memory service', processes: 'Retained only when HINDSIGHT_OPT_IN=1 and a key is set. The public Hindsight host is refused unless HINDSIGHT_ALLOW_CLOUD=1.' },
      ],
      lawfulBasis: 'UNRESOLVED — this screen is not a GDPR certification or a DPO decision.',
      biometrics: 'ATLAS does not build a voiceprint or identify you by voice.',
    } };
  }
  if (method === 'GET' && parts[1] === 'export') {
    if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
    const tenant = String(user.tenant || '').toLowerCase();
    const { journey, omitted: journeyOmitted } = journeyExport(journeyMatches(lib, user.email, journeyTenant(user)));
    const { stories, omitted: storyOmitted } = exportStories(lib.rows('SELECT id, title, status, updated_at, state, tenant FROM refs WHERE owner = ? ORDER BY id', user.email), user);
    const { profile, omitted: profileOmitted } = exportProfile(lib, user.email, tenant);
    const omittedRows = [...journeyOmitted.rows, ...storyOmitted, ...profileOmitted];
    const omitted = { count: omittedRows.length, rows: omittedRows };
    lib.log('library', user.email, 'dsar export', `${stories.length} stories`);
    return { body: { subject: user.email, tenant: user.tenant || '', journey, omitted, profile, stories, scim: scimRecordFor(lib, user, tenant),
      stores: dsarStores(), note: 'This export lists the local rows for this subject and tenant. It is not a vendor-log extract and it does not mean every store was erased.' } };
  }
  if (method === 'POST' && parts[1] === 'delete') {
    const tenant = journeyTenant(user);
    if (!TENANT_ID.test(tenant)) throw fail(403, 'A verified tenant is required.');
    const persona = await personaKey(user);
    if (typeof lib.transactionSync !== 'function') throw fail(500, 'Privacy delete cannot be made atomic on this store, so nothing was deleted.');
    ensureJourney(lib);
    ensureTelemetry(lib);
    ensureVoiceRuns(lib);
    ensureProfile(lib);
    const aliases = [...new Set([user.email, user.mail].map(v => String(v || '').trim().toLowerCase()).filter(Boolean))];
    const count = (sql, ...params) => lib.rows(sql, ...params)[0].n;
    let outcomes;
    try {
      outcomes = withTransaction(lib, () => {
        const journey = eraseJourneyFor(lib, user);
        const telemetry = count("SELECT COUNT(*) AS n FROM telemetry WHERE persona = ? AND lower(COALESCE(tenant, '')) = ?", persona, tenant);
        if (telemetry) lib.exec("DELETE FROM telemetry WHERE persona = ? AND lower(COALESCE(tenant, '')) = ?", persona, tenant);
        const voiceRuns = eraseVoiceRunsFor(lib, user);
        const profile = deleteOwnedProfile(lib, user);
        const trust = eraseManagerTrust(lib, tenant, aliases);
        const mail = String(user.mail || '').toLowerCase();
        const oid = /^[0-9a-f-]{36}:([0-9a-f-]{36})$/.exec(String(user.email || '').toLowerCase())?.[1] || '';
        const keys = [...new Set([mail, oid ? 'oid:' + oid : ''].filter(Boolean))];
        let directory = 0;
        if (keys.length) {
          // sql-bound-fixed: 3
          const marks = keys.map(() => '?').join(', ');
          directory = count(`SELECT COUNT(*) AS n FROM directory WHERE lower(COALESCE(tenant, '')) = ? AND lower(key) IN (${marks})`, tenant, ...keys);
          if (directory) lib.exec(`DELETE FROM directory WHERE lower(COALESCE(tenant, '')) = ? AND lower(key) IN (${marks})`, tenant, ...keys);
        }
        const invitations = eraseInvitations(lib, user, tenant);
        const scim = eraseScimRecordFor(lib, user, { tenant });
        const outcomes = [
          { store: 'journey', removed: journey, error: null },
          { store: 'telemetry', removed: telemetry, error: null },
          { store: 'voice-runs', removed: voiceRuns, error: null },
          { store: 'profile', removed: profile, error: null },
          { store: 'manager-trust', removed: trust, error: null },
          { store: 'directory', removed: directory, error: null },
          { store: 'invitations', removed: invitations.removed, scrubbed: invitations.scrubbed, error: null },
          { store: 'scim', removed: 0, scrubbed: scim, error: null }, // ATL-125b follow-up: names erased, the tombstone stays
        ];
        lib.log('library', user.email, 'privacy delete', outcomes.map(outcomeDetail).join(', '));
        return outcomes;
      });
    } catch (error) {
      if (error.status) throw error;
      throw fail(500, 'The deletion did not finish. Nothing was removed.');
    }
    return { body: { outcomes, ...dsarStores(), complete: false, vendorDeletion: 'not-asserted', note: 'Each store reports only what this request removed for this subject and tenant. A failure returns an error and removes nothing. Other tenants, other people, and blank-tenant rows are not counted. Stories, staffing, and audit history are not deleted. Quarantine is not deletion. Vendor deletion is not-asserted. This is not a GDPR certification.' } };  }
  if (method === 'POST' && user.role === 'admin' && parts[1] === 'purge-telemetry') {
    if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
    const days = telemetryRetainDays(env.ATLAS_TELEMETRY_DAYS);
    return { body: { ...purgeTelemetry(lib, days, user), voiceRuns: purgeVoiceRuns(lib, days, user).purged } };
  }
  throw fail(404, 'Not found.');
}
