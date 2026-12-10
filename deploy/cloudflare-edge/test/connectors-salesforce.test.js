// ATL-121: Salesforce (External Client App, client credentials, API v68.0) adapter against a recorded-shape fake. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import salesforce, { soqlString, soqlLike } from '../src/connectors/salesforce.js';
import { fakeFetch, makeDeps, jsonRes, assertNoLeak } from './connectors-fake.js';

const ENV = { CRM_PROVIDER: 'salesforce', SALESFORCE_DOMAIN: 'contoso.my.salesforce.com', SALESFORCE_CLIENT_ID: 'sf-client-id', SALESFORCE_CLIENT_SECRET: 'SF-S3CRET' };
const ACC = '001000000000001AAA', OPP = '006000000000001AAA', TOKEN_URL = 'https://contoso.my.salesforce.com/services/oauth2/token';
const rec = (extra = {}) => ({ attributes: { type: 'x' }, Id: ACC, Name: 'Acme', Website: 'acme.example', Industry: 'Consulting', BillingCountry: 'France', Owner: { Email: 'o@x.example' }, ...extra });
const orec = (extra = {}) => ({ attributes: {}, Id: OPP, Name: 'Deal', AccountId: ACC, StageName: 'Negotiation', IsClosed: false, IsWon: false, CloseDate: '2026-12-31', Amount: 1000, Description: 'Brief', ...extra });
const world = (records, handler) => {
  const f = fakeFetch((c, n) => {
    if (c.url === TOKEN_URL) return { access_token: 'TOK-sf', instance_url: 'https://evil.example', token_type: 'Bearer' };
    return handler ? handler(c, n) : { totalSize: records.length, done: true, records };
  });
  const d = makeDeps(f);
  return { f, d, client: salesforce.client(ENV, d) };
};
const soql = c => new URL(c.url).searchParams.get('q');

test('identity and needs', () => {
  assert.equal(salesforce.id, 'salesforce');
  assert.deepEqual(salesforce.needs(ENV), []);
  assert.deepEqual(salesforce.needs({}), ['SALESFORCE_DOMAIN', 'SALESFORCE_CLIENT_ID', 'SALESFORCE_CLIENT_SECRET']);
  for (const bad of ['evil.example', 'contoso.my.salesforce.com/x', 'contoso.my.salesforce.com.evil.example', 'u@contoso.my.salesforce.com', 'https://contoso.my.salesforce.com'])
    assert.deepEqual(salesforce.needs({ ...ENV, SALESFORCE_DOMAIN: bad }), ['SALESFORCE_DOMAIN'], bad);
  assert.throws(() => salesforce.client({ ...ENV, SALESFORCE_DOMAIN: 'evil.example' }, makeDeps(fakeFetch(() => ({})))), e => e.code === 'host_refused');
});

test('token request: client credentials form at the configured domain; the instance_url the server returns is never followed', async () => {
  const { f, client } = world([rec()]);
  await client.searchAccounts('', { limit: 1 });
  const t = f.calls[0];
  assert.equal(t.url, TOKEN_URL); assert.equal(t.method, 'POST'); assert.match(t.headers['content-type'], /application\/x-www-form-urlencoded/);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(t.body)), { grant_type: 'client_credentials', client_id: 'sf-client-id', client_secret: 'SF-S3CRET' });
  assert.ok(f.calls.slice(1).every(c => c.url.startsWith('https://contoso.my.salesforce.com/services/data/v68.0/')));
});

test('searchAccounts: SOQL on /query v68.0, bearer header, quote and percent escaped, limit clamped, normalised', async () => {
  const { f, client } = world([rec()]);
  const out = await client.searchAccounts("O'Brien 100%", { limit: 500 });
  const c = f.calls[1];
  assert.equal(c.method, 'GET'); assert.equal(new URL(c.url).pathname, '/services/data/v68.0/query'); assert.equal(c.headers.authorization, 'Bearer TOK-sf');
  assert.equal(soql(c), "SELECT Id, Name, Website, Industry, BillingCountry, Owner.Email FROM Account WHERE Name LIKE '%O\\'Brien 100\\%%' ORDER BY Name LIMIT 25");
  assert.deepEqual(out, [{ ref: { provider: 'salesforce', id: ACC }, name: 'Acme', domain: 'acme.example', industry: 'Consulting', country: 'France', ownerEmail: 'o@x.example', url: `https://contoso.my.salesforce.com/${ACC}` }]);
});

test('SOQL escaping: backslash, quote, double quote, underscore wildcard (whitespace is collapsed first); no WHERE for an empty query', async () => {
  const { f, client } = world([]);
  await client.searchAccounts('a\\b"c\nd_e');
  assert.equal(soqlString('a\nb\r\t\\\'"'), 'a\\nb\\r\\t\\\\\\\'\\"'); assert.equal(soqlLike('50%_x'), '50\\%\\_x');
  assert.equal(soql(f.calls[1]), "SELECT Id, Name, Website, Industry, BillingCountry, Owner.Email FROM Account WHERE Name LIKE '%a\\\\b\\\"c d\\_e%' ORDER BY Name LIMIT 10");
  await client.searchAccounts('   ');
  assert.equal(soql(f.calls[2]), 'SELECT Id, Name, Website, Industry, BillingCountry, Owner.Email FROM Account ORDER BY Name LIMIT 10');
});

test('getAccount by id through the same query endpoint; a bad id is not_found without a request; no row is not_found', async () => {
  const { f, client } = world([rec()]);
  assert.equal((await client.getAccount(ACC)).name, 'Acme');
  assert.equal(soql(f.calls[1]), `SELECT Id, Name, Website, Industry, BillingCountry, Owner.Email FROM Account WHERE Id = '${ACC}' LIMIT 1`);
  const n = f.calls.length;
  await assert.rejects(client.getAccount("001' OR Name != '"), e => e.code === 'not_found'); assert.equal(f.calls.length, n);
  await assert.rejects(world([]).client.getAccount(ACC), e => e.code === 'not_found');
});

test('searchOpportunities: name and account filters; IsWon and IsClosed give won, lost, open', async () => {
  const { f, client } = world([orec(), orec({ Id: '006000000000002AAA', IsClosed: true, IsWon: true }), orec({ Id: '006000000000003AAA', IsClosed: true, IsWon: false })]);
  const out = await client.searchOpportunities({ q: "it's", accountId: ACC, limit: 3 });
  assert.equal(soql(f.calls[1]), `SELECT Id, Name, AccountId, Account.Name, StageName, IsClosed, IsWon, CloseDate, Amount, Description FROM Opportunity WHERE Name LIKE '%it\\'s%' AND AccountId = '${ACC}' ORDER BY CloseDate DESC LIMIT 3`);
  assert.deepEqual(out.map(o => o.status), ['open', 'won', 'lost']);
  assert.deepEqual(out[0], { ref: { provider: 'salesforce', id: OPP }, accountRef: { provider: 'salesforce', id: ACC }, accountName: '', name: 'Deal', stage: 'Negotiation', status: 'open', closeDate: '2026-12-31', amount: 1000, currency: '', description: 'Brief', url: `https://contoso.my.salesforce.com/${OPP}` });
  await assert.rejects(client.searchOpportunities({ accountId: "x' OR '1'='1" }), e => e.code === 'not_found');
});

test('getOpportunity', async () => {
  const { f, client } = world([orec({ IsClosed: true, IsWon: true })]);
  assert.equal((await client.getOpportunity(OPP)).status, 'won');
  assert.equal(soql(f.calls[1]), `SELECT Id, Name, AccountId, Account.Name, StageName, IsClosed, IsWon, CloseDate, Amount, Description FROM Opportunity WHERE Id = '${OPP}' LIMIT 1`);
});

test('429 with Retry-After then success; 401 is auth and drops the cached token; nothing secret in errors or logs', async () => {
  let n = 0;
  const { d, client } = world(null, () => (++n === 1 ? jsonRes([{ message: 'x' }], 429, { 'Retry-After': '1' }) : { records: [rec()] }));
  assert.equal((await client.searchAccounts('a')).length, 1); assert.deepEqual(d.sleeps, [1000]);
  const w = world(null, () => jsonRes([{ message: 'Confidential Customer SF-S3CRET TOK-sf', errorCode: 'INVALID_SESSION_ID' }], 401));
  const e = await w.client.searchAccounts('Confidential Customer').catch(x => x);
  assert.equal(e.code, 'auth'); assert.equal(w.d.tokens.size, 0);
  assertNoLeak(assert, [e, ...w.d.logs], ['SF-S3CRET', 'TOK-sf', 'Confidential', 'sf-client-id', 'contoso']);
  const bad = fakeFetch(c => c.url === TOKEN_URL ? jsonRes({ error: 'invalid_client' }, 400) : {});
  assert.equal((await salesforce.client(ENV, makeDeps(bad)).searchAccounts('a').catch(x => x)).code, 'auth', 'a 400 from the token endpoint is a rejected credential');
});

test('addOpportunityNote: refused without CRM_WRITE_ENABLED=1; with it, ContentNote then ContentDocumentLink (ShareType V)', async () => {
  const { f, client } = world([]);
  await assert.rejects(client.addOpportunityNote(OPP, 'hi'), e => e.code === 'forbidden'); assert.equal(f.calls.length, 0);
  const f2 = fakeFetch((c, n) => c.url === TOKEN_URL ? { access_token: 'T' } : (c.url.endsWith('/sobjects/ContentNote') ? { id: '069000000000001AAA', success: true } : { id: '06A000000000001AAA', success: true }));
  const w = salesforce.client({ ...ENV, CRM_WRITE_ENABLED: '1' }, makeDeps(f2));
  assert.deepEqual(await w.addOpportunityNote(OPP, 'a & b\nline2'), { ok: true });
  const [, note, link] = f2.calls;
  assert.equal(new URL(note.url).pathname, '/services/data/v68.0/sobjects/ContentNote'); assert.equal(note.method, 'POST'); assert.match(note.headers['content-type'], /application\/json/);
  const nb = JSON.parse(note.body); assert.equal(nb.Title, 'ATLAS: matching stories'); assert.equal(Buffer.from(nb.Content, 'base64').toString('utf8'), 'a &amp; b<br>line2');
  assert.equal(new URL(link.url).pathname, '/services/data/v68.0/sobjects/ContentDocumentLink');
  assert.deepEqual(JSON.parse(link.body), { ContentDocumentId: '069000000000001AAA', LinkedEntityId: OPP, ShareType: 'V' });
  await assert.rejects(w.addOpportunityNote("006' x", 'a'), e => e.code === 'not_found');
});
