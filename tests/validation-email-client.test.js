'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine.js');

test('the N+1 draft does not repeat a recorded client name', () => {
  const project = E.project({
    title: 'Zebracorp queue',
    consultant: 'Alex',
    role: 'Zebracorp lead',
    sector: 'Zebracorp desks',
    stage: 'Pilot',
  });
  project.client = { name: 'Zebracorp', location: 'Lyon', contact: 'CIO' };
  project.validation = E.cleanValidation({ manager: { name: 'Sam', email: 'sam@example.com' } });
  project.report = E.cleanReport({
    headline: 'Zebracorp triage in Lyon',
    summary: 'The CIO at zebracorp asked for a shorter queue.',
    highlights: ['ZEBRACORP adopted it'],
    gaps: ['Ask the CIO again'],
  });
  const draft = E.validationEmail(project, 'https://atlas.example/library/abc');
  const text = draft.subject + '\n' + draft.body;
  assert.equal(draft.to, 'sam@example.com');
  assert.equal(text.includes('Zebracorp'), false);
  assert.equal(text.includes('zebracorp'), false);
  assert.equal(text.includes('ZEBRACORP'), false);
  assert.equal(text.includes('Lyon'), false);
  assert.equal(text.includes('CIO'), false);
  assert.equal(text.includes('Sam'), true);
  assert.match(text, /not included in this email/);
});

test('the N+1 draft uses the same client scrub as the stored report', () => {
  const report = E.cleanReport({
    headline: 'Zebra.Corp triage',
    summary: 'Noted in Lyon.',
    highlights: ['zebra.corp adopted it'],
    gaps: ['ZebraXCorp is a different token'],
  });
  const scrubbed = E.scrubReport(report, { name: 'Zebra.Corp', location: 'Lyon', contact: 'Head of Claims' });
  assert.equal(scrubbed.headline, 'the client triage');
  assert.equal(scrubbed.gaps[0], 'ZebraXCorp is a different token');
  const project = E.project({ title: 'Queue', consultant: 'Alex' });
  project.client = { name: 'Zebra.Corp', location: 'Lyon', contact: 'Head of Claims' };
  project.validation = E.cleanValidation({ manager: { name: 'Sam', email: 'sam@example.com' } });
  project.report = report;
  const text = E.validationEmail(project).subject + '\n' + E.validationEmail(project).body;
  assert.equal(text.includes('Zebra.Corp'), false);
  assert.equal(text.includes('zebra.corp'), false);
  assert.equal(text.includes('Lyon'), false);
  assert.equal(text.includes('ZebraXCorp is a different token'), true);
});

function draftFor(client, report, link = 'https://atlas.example/go/library/3fa9edf0c1') {
  const project = E.project({ title: 'Queue', consultant: 'Alex' });
  project.client = client;
  project.validation = E.cleanValidation({ manager: { name: 'Sam', email: 'sam@example.com' } });
  project.report = E.cleanReport(report);
  const d = E.validationEmail(project, link);
  return d.subject + '\n' + d.body;
}

test('the validation link is never rewritten, whatever the client is called', () => {
  for (const name of ['EDF', 'Atlas', 'Example']) {
    const text = draftFor({ name, location: '', contact: '' }, { headline: 'Queue', summary: 'Done.' });
    assert.equal(text.includes('https://atlas.example/go/library/3fa9edf0c1'), true, name);
  }
});

test('the client name is hidden across accents, apostrophes, spaces, Unicode forms and the contact lead', () => {
  const cases = [
    [{ name: 'Société Générale' }, 'Societe Generale approved; société générale too', ['Societe Generale', 'société générale']],
    [{ name: 'Société Générale' }, 'Société Générale approved', ['Société']],
    [{ name: "L'Oréal" }, 'L’Oréal and LʼOreal approved', ['Oréal', 'Oreal']],
    [{ name: 'Air Canada' }, 'Air Canada approved', ['Canada']],
    [{ name: 'Zebracorp', contact: 'Jean Dupont, CFO' }, 'Jean Dupont approved', ['Dupont']],
    [{ name: 'EY' }, 'EY approved, as they said', ['EY approved']],
  ];
  for (const [client, summary, gone] of cases) {
    const text = draftFor({ location: '', contact: '', ...client }, { headline: 'Queue', summary });
    for (const g of gone) assert.equal(text.includes(g), false, client.name + ': ' + g);
  }
  assert.equal(draftFor({ name: 'EY', location: '', contact: '' }, { headline: 'Queue', summary: 'as they said' }).includes('they said'), true);
});

test('a client name is replaced only as a whole word, never inside another word', () => {
  const text = draftFor({ name: 'Axa', location: '', contact: '' }, { headline: 'Taxation desk', summary: 'Axa signed.' });
  assert.equal(text.includes('Taxation desk'), true);
  assert.equal(text.includes('Axa'), false);
  const r = E.scrubReport(E.cleanReport({ headline: 'Taxation desk', summary: 'Axa signed.' }), { name: 'Axa' });
  assert.equal(r.headline, 'Taxation desk');
  assert.equal(r.summary, 'the client signed.');
});
