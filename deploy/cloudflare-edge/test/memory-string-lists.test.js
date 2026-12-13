// A model or client sometimes sends one string where the interview stores a list. The project
// document keeps that string as one value. It must not throw and must not spread into letters.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hindsight, projectDocument, retainItems } from '../src/memory.js';
import { memoryRoutes } from '../src/memory-routes.js';

const P = { localId: 'p-123', title: 'Claims triage alias', stage: 'Pilot', sector: 'Insurance', consultant: { role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', technologies: ['Python'], deliverables: [] }, answers: ['Context here.', 'I built the model.', '', 'Triage fell from 40 to 12 minutes.', '', ''],
  report: { headline: 'Claims triage rebuilt', summary: 'The consultant rebuilt triage.', gaps: ['No named source'], follow_ups: ['Who owns the dashboard?'] }, conversation: 'Synthetic.' };

test('project document: a string where a list belongs stays one value', () => {
  const bad = { ...P, details: { ...P.details, technologies: 'Python', deliverables: 'A dashboard' },
    answers: ['', 12, 'I rebuilt the queue.'],
    report: { ...P.report, gaps: 'No named source', follow_ups: 'Who owns the dashboard?' } };
  const d = projectDocument(bad);
  assert.match(d, /technologies: Python/);
  assert.match(d, /deliverables: A dashboard/);
  assert.doesNotMatch(d, /P, y, t/);
  assert.match(d, /Approach: I rebuilt the queue\./);
  assert.doesNotMatch(d, /Context: I rebuilt the queue/);
  assert.match(d, /Still missing or unverified: No named source/);
  assert.match(d, /Open follow-up questions: Who owns the dashboard\?/);
  assert.equal(retainItems(bad, '2026-09-27T10:00:00.000Z')[0].document_id, 'project-p-123');
});

test('project document: a string answers value and a non-object report do not throw', () => {
  const prose = projectDocument({ ...P, answers: 'I rebuilt the queue.', report: 'not a report object' });
  assert.match(prose, /Context: I rebuilt the queue\./);
  assert.doesNotMatch(prose, /ATLAS report headline/);
});

test('project document: real lists are unchanged', () => {
  const d = projectDocument({ ...P, details: { ...P.details, technologies: ['Python', 'SQL'], deliverables: ['A', 'B'] } });
  assert.match(d, /technologies: Python, SQL/);
  assert.match(d, /deliverables: A; B/);
  assert.match(d, /Still missing or unverified: No named source\./);
});

test('memory route: remember with string lists stores the project instead of failing', async () => {
  const ENV = { HINDSIGHT_URL: 'https://hs.example/', HINDSIGHT_API_KEY: 'hs-key', HINDSIGHT_OPT_IN: '1', CSRF_SECRET: 'csrf', ATLAS_TENANT_ISOLATION: 'local-synthetic' };
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return new Response('{}', { status: 200 }); };
  const m = new Map(), storage = { get: async k => m.get(k), put: async (k, v) => m.set(k, v) };
  const body = { ...P, details: { ...P.details, technologies: 'Python', deliverables: 'A dashboard' }, report: { ...P.report, gaps: 'No named source' } };
  const res = await memoryRoutes(new Request('https://atlas.test/api/memory/remember', { method: 'POST', headers: { 'x-atlas-bank': 'atlas-x', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), { storage, hs: hindsight(ENV, fetcher), env: ENV, fetcher });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).stored, true);
  const kept = calls.find(c => c.url.endsWith('/memories'));
  assert.match(kept.body.items[0].content, /technologies: Python/);
  assert.doesNotMatch(kept.body.items[0].content, /P, y/);
});
