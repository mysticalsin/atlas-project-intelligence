// ATL-15 review fix L4: the Teams backoff without a Retry-After header (500 ms, then 1000 ms) on a status the op may retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { teamsClient } from '../src/teams.js';

const TEAMS = { TEAMS_APP_ID: '33333333-4444-5555-6666-777777777777', TEAMS_TENANT_ID: '11111111-2222-3333-4444-555555555555', TEAMS_BOT_SECRET: 's', ORIGIN: 'https://atlas.example' };
const REF = { serviceUrl: 'https://smba.trafficmanager.net/emea/', conversationId: 'a:conv' };

test('a member read retried on 502 then 504 with no Retry-After waits 500 ms then 1000 ms; a token read does the same', async () => {
  for (const [first, second] of [[502, 504], [412, 502]]) {
    const queue = [first, second, 200], slept = [];
    const fetcher = async url => String(url).startsWith('https://login.microsoftonline.com/') ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 })) : new Response(JSON.stringify({ email: 'a@example.com' }), { status: queue.shift() });
    const c = teamsClient(TEAMS, fetcher, { sleep: async ms => { slept.push(ms); } });
    assert.equal((await c.member(REF, 'u1')).email, 'a@example.com');
    assert.deepEqual(slept, [500, 1000]);
  }
  const tokenQueue = [502, 504, 200], slept = [];
  const fetcher = async url => String(url).startsWith('https://login.microsoftonline.com/') ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: tokenQueue.shift() }) : new Response(JSON.stringify({ id: 'x' }));
  await teamsClient(TEAMS, fetcher, { sleep: async ms => { slept.push(ms); } }).send(REF, {});
  assert.deepEqual(slept, [500, 1000]);
});
