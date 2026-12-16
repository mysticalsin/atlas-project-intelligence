// ATL-46: every request the Worker handles first refreshes the stored kill switches with one system GET to the operator store (src/switches.js). Tests that count or capture
// what reaches the library answer that read with an empty value and leave it out of their count.
export const SWITCH_PATH = '/api/library/kill-switches';
export const isSwitchRead = r => new URL(r.url).pathname === SWITCH_PATH;
export const answerSwitchRead = () => new Response('{"switches":{}}', { headers: { 'content-type': 'application/json' } });
