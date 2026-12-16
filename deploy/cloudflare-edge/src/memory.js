// Private per-person memory with Hindsight (hindsight.vectorize.io). One bank per verified identity, derived on the
// server (never chosen by the browser). After an interview the project's state is retained as one document per
// project (upserted, so nothing piles up); before an interview the relevant memories are recalled for the talker.
// Memory is self-reported continuity, never evidence. Confidential client details are scrubbed before retention.
// API contract checked against @vectorize-io/hindsight-client 0.10.1: /v1/default/banks/{bank_id}/..., Bearer key.
import { TENANT_ID, tenantEnforced } from './authz.js';
import { scoringConfigured, scoringTarget } from './scoring-backend.js';
import { egress } from './egress.js';
import { maskOwnClient } from './name-match.js';
import { contactLead } from './review.js';

// Hindsight (docs.hindsight.vectorize.io/api-integration). There is no default server: memory stays off until HINDSIGHT_OPT_IN=1, a key and
// HINDSIGHT_URL are set, and the public Hindsight Cloud host also needs HINDSIGHT_ALLOW_CLOUD=1 (memoryConfigured below).
export const RETAIN_MISSION = 'Extract durable facts about this consultant and their project work: their role and expertise, how they like interviews to be run, and for each project its context, their personal contribution, approach, outcomes, what evidence exists or is still missing, and open follow-up questions. Everything is self-reported and unverified: keep it labelled that way. Never extract client company names, people\'s names or confidential identifiers.';
export const REFLECT_MISSION = 'You help ATLAS, a project interviewer, continue conversations with one consultant: what was already covered, what is still open, and how they prefer to be interviewed. Never present memories as verified facts.';

const enc = new TextEncoder();
async function hmacHex(secret, value) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(value)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
// Unenforced sandbox: subject-only bank, the historical key. Enforced: tenant plus subject.
// A missing tenant does not fall back to the subject-only bank. That bank is not read and is not deleted.
// HINDSIGHT_BANK_SECRET if set, else a labelled derivation of CSRF_SECRET.
export async function bankId(env, sub, tenant = '') {
  const secret = env.HINDSIGHT_BANK_SECRET || ('atlas-hindsight:' + env.CSRF_SECRET);
  const tid = String(tenant || '').trim().toLowerCase();
  if (tenantEnforced(env)) {
    if (!TENANT_ID.test(tid)) {
      throw Object.assign(new Error('A verified tenant is required before a memory bank is derived.'), { status: 403 });
    }
    return 'atlas-' + (await hmacHex(secret, `hindsight-bank:${tid}:${sub}`)).slice(0, 40);
  }
  return 'atlas-' + (await hmacHex(secret, 'hindsight-bank:' + sub)).slice(0, 40);
}

// A limit counts UTF-16 code units. Ending on the first half of a character would
// store a lone surrogate, so that character is left out.
function bound(text, n) {
  if (text.length <= n) return text;
  let end = n;
  const unit = text.charCodeAt(end - 1);
  if (unit >= 0xD800 && unit <= 0xDBFF) end -= 1;
  return text.slice(0, end);
}
const str = (v, n) => typeof v === 'string' ? bound(v.replace(/\s+/g, ' ').trim(), n) : '';
// One string where the interview stores a list stays one item. join or map on it would throw, and spreading it would keep each letter.
const textList = (v, n) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map(x => str(x, n)).filter(Boolean);
const safeId = v => String(v || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);

// Replace the record's own client name, location and contact as whole words. A name of 3 or more characters,
// including a stoplist word, is masked in every case. A name of 2 characters is only the stored spelling and the
// upper-case spelling. A one-word stoplist contact is not a mask.
export function scrub(text, client = {}) {
  if (typeof text !== 'string') return text;
  return maskOwnClient(client, contactLead(client?.contact))(text);
}

// The project document retained after an interview: the consultant's words and ATLAS's report, labelled self-reported.
export function projectDocument(p) {
  const d = p.details || {}, r = p.report, labels = ['Context', 'Personal contribution', 'Approach', 'Outcome', 'Evidence', 'Relevance for other clients'];
  const lines = [`Project "${str(p.title, 140)}" (${str(p.stage, 40) || 'stage not stated'}${p.sector ? ', ' + str(p.sector, 80) : ''}). Self-reported by the consultant in ATLAS interviews; not verified.`];
  if (p.consultant?.role) lines.push('Consultant role: ' + str(p.consultant.role, 100) + '.');
  const technologies = textList(d.technologies, 300), deliverables = textList(d.deliverables, 300);
  const facts = [d.projectId && 'project ID ' + d.projectId, d.country, d.start || d.end ? `${d.start || '?'} to ${d.end || 'ongoing'}` : d.duration, d.teamSize && `team of ${d.teamSize}`,
    technologies.length && 'technologies: ' + technologies.join(', '), deliverables.length && 'deliverables: ' + deliverables.join('; ')].filter(Boolean);
  if (facts.length) lines.push('Details: ' + facts.map(x => str(String(x), 300)).join('; ') + '.');
  const answers = Array.isArray(p.answers) ? p.answers : typeof p.answers === 'string' ? [p.answers] : [];
  answers.forEach((a, i) => { const text = str(a, 1500); if (text) lines.push(`${labels[i]}: ${text}`); });
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    lines.push('ATLAS report headline: ' + str(r.headline, 160) + '. Summary: ' + str(r.summary, 900));
    const gaps = textList(r.gaps, 200), follow = textList(r.follow_ups, 200);
    if (gaps.length) lines.push('Still missing or unverified: ' + gaps.join('; ') + '.');
    if (follow.length) lines.push('Open follow-up questions: ' + follow.join('; ') + '.');
  }
  return bound(scrub(lines.join('\n'), p.client), 12000);
}

export function recallQuery(project) {
  return project?.id && project.id !== 'new'
    ? `Earlier conversations with this consultant about the project "${str(project.title, 140)}": what was already covered, open questions, evidence still missing, and how they like to be interviewed.`
    : 'This consultant\'s previous projects, what they already told ATLAS, and how they like to be interviewed.';
}

export function memoryConfigured(env = {}) {
  if (env.HINDSIGHT_OPT_IN !== '1' || !env.HINDSIGHT_API_KEY) return false;
  const base = String(env.HINDSIGHT_URL || '').replace(/\/+$/, '');
  if (!base) return false;
  if (/hindsight\.vectorize\.io/i.test(base) && env.HINDSIGHT_ALLOW_CLOUD !== '1') return false;
  return true;
}
export function hindsight(env, fetcher) {
  if (!memoryConfigured(env)) return null;
  const base = String(env.HINDSIGHT_URL).replace(/\/+$/, ''), key = env.HINDSIGHT_API_KEY || '';
  const call = async (op, method, path, body, timeoutMs) => {
    const r = await egress('hindsight', op, base + path, { method, redirect: 'manual',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) },
    { env, fetch: fetcher, timeoutMs });
    if (!r.ok) throw Object.assign(new Error('Hindsight HTTP ' + r.status), { status: r.status });
    return r.status === 204 ? {} : r.json().catch(() => ({}));
  };
  const bank = b => '/v1/default/banks/' + encodeURIComponent(b);
  const ready = new Set();
  return {
    async ensureBank(b) {
      if (ready.has(b)) return;
      await call('ensure-bank', 'PUT', bank(b), { retain_mission: RETAIN_MISSION, reflect_mission: REFLECT_MISSION, enable_observations: true });
      ready.add(b);
    },
    async retain(b, items) {
      await this.ensureBank(b);
      return call('retain', 'POST', bank(b) + '/memories', { items, async: true });
    },
    async recall(b, query, { tags, maxTokens = 700, timeoutMs = 3000 } = {}) {
      const res = await call('recall', 'POST', bank(b) + '/memories/recall', { query, budget: 'low', max_tokens: maxTokens, ...(tags ? { tags, tags_match: 'any' } : {}) }, timeoutMs);
      return (Array.isArray(res.results) ? res.results : []).map(x => ({ text: str(x?.text, 400), tags: Array.isArray(x?.tags) ? x.tags : [], when: str(x?.mentioned_at || '', 40), documentId: str(x?.document_id || '', 80) })).filter(x => x.text);
    },
    documents: b => call('documents', 'GET', bank(b) + '/documents'),
    forgetDocument: (b, id) => call('forget-document', 'DELETE', bank(b) + '/documents/' + encodeURIComponent(id)),
    forgetAll: b => call('forget-all', 'DELETE', bank(b)).finally(() => ready.delete(b)),
    stats: b => call('stats', 'GET', bank(b) + '/stats'),
  };
}

// Items for one interview: the project document (upserted by id) plus a dated conversation note.
export function retainItems(payload, now = new Date().toISOString()) {
  const localId = safeId(payload.localId);
  if (!localId) throw Object.assign(new Error('A project id is required.'), { status: 400 });
  const tags = ['atlas', 'project:' + localId];
  const items = [{ content: projectDocument(payload), context: 'ATLAS project interview state (self-reported, not evidence)', document_id: 'project-' + localId, timestamp: now, tags, update_mode: 'replace' }];
  const said = str(payload.conversation, 6000);
  if (said) items.push({ content: scrub(said, payload.client), context: 'What the consultant said in an ATLAS interview on ' + now.slice(0, 10), document_id: 'conversation-' + localId + '-' + now.replace(/\D/g, '').slice(0, 17), timestamp: now, tags });
  return items;
}

// The talker's private-memory note (bounded; labelled continuity, not evidence).
export function memoryNote(memories) {
  if (!memories.length) return '';
  return 'PRIVATE MEMORY (what this consultant told you in earlier conversations; self-reported, not evidence):\n' + memories.slice(0, 8).map(m => '- ' + m.text).join('\n').slice(0, 1800);
}

// JEV check: keep other-project or general memories only when they help this interview (TypeSafe Noul; optional).
export async function jevRelevant(env, memories, project, fetcher) {
  const current = 'project:' + safeId(project?.id);
  const own = memories.filter(m => m.tags.includes(current)), other = memories.filter(m => !m.tags.includes(current));
  if (!scoringConfigured(env) || !other.length) return { memories, checked: 0 };
  const target = scoringTarget(env, { model: 'jev-latest' });
  const questions = Object.fromEntries(other.map((m, i) => ['m' + i, { type: 'noul',
    instructions: `Would \`memories[${i}]\` help an interviewer talking with this consultant about the project in \`project\`, either as a preference about how they like to be interviewed or as information about this same project, rather than about a different project?` }]));
  const r = await egress('typesafe', 'jev-memory', target.url, { method: 'POST', redirect: 'manual',
    headers: target.headers,
    body: JSON.stringify({ model: target.model, state: { project: { title: str(project?.title, 140), stage: str(project?.stage, 40), sector: str(project?.sector, 80) }, memories: other.map(m => m.text) }, questions }) },
  { env, fetch: fetcher });
  if (!r.ok) throw new Error('JEV HTTP ' + r.status);
  const a = (await r.json())?.answers || {};
  const keep = other.filter((_, i) => typeof a['m' + i]?.noul === 'number' && a['m' + i].noul >= 0.5);
  return { memories: [...own, ...keep], checked: other.length };
}
