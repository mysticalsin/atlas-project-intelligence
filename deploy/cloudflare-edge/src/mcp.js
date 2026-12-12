// ATL-124a: MCP server, Streamable HTTP, JSON responses only (no SSE, no sessions). BUILT, NOT WIRED: nothing imports this yet.
// Written directly on fetch Request/Response: no SDK dependency.
//   POST /mcp   one JSON-RPC 2.0 message per request. Batches are refused.
//   Spec revision 2026-07-28 is stateless: each request carries its protocol version in params._meta and no initialize handshake is
//   needed. The 2025-06-18 handshake (initialize, notifications/initialized) is answered too so current clients work.
//   UNVERIFIED: the exact _meta key names of 2026-07-28 (we read 'io.modelcontextprotocol/protocolVersion' and plain 'protocolVersion'
//   and only reject a version we do not support; we never require them) and whether any discovery method exists beyond the ones below.
// Tools are read only and run as the caller (api-caller.js): same stories, same masking as the page. By the interview and evidence
// contract no tool can approve, publish, edit, grant access or write memory; test/mcp.test.js pins the list to exactly three.
// Tool failures are `isError` results with a short code; protocol failures are JSON-RPC errors. Never a stack, path, SQL or token.
import { boundedText } from './bounded.js';
import { authenticate, spend, jsonResponse, libraryFailure, originOf, BRIEF_MAX, LIMIT_ALL, LIMIT_MATCH } from './api-caller.js';

export const LATEST_PROTOCOL = '2026-07-28';
export const SUPPORTED_PROTOCOLS = Object.freeze(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
const BODY_MAX = 65_536;
const META_KEYS = ['io.modelcontextprotocol/protocolVersion', 'protocolVersion'];

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

// ---- tools (all read only). validate() returns { value } or { error }.
const str = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
const only = (args, keys) => isObj(args) && Object.keys(args).every(k => keys.includes(k));

export const TOOLS = Object.freeze({
  search_stories: Object.freeze({
    title: 'Search stories',
    description: 'Search the project success stories you are allowed to see. Returns a page of story summaries with ids you can pass to get_story. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 200, description: 'Free text: client sector, technology, problem or outcome.' },
      limit: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: 'Number of stories to return (at most 10).' } } },
    validate: a => {
      if (!only(a, ['query', 'limit']) || !str(a.query, 1, 200)) return { error: 'query must be a string of 1 to 200 characters' };
      if (a.limit !== undefined && !(Number.isInteger(a.limit) && a.limit >= 1 && a.limit <= 10)) return { error: 'limit must be an integer from 1 to 10' };
      return { value: { query: a.query, limit: a.limit ?? 5 } };
    },
    run: (lib, user, v) => lib.list(user, { q: v.query, limit: v.limit }),
  }),
  get_story: Object.freeze({
    title: 'Get a story',
    description: 'Read one story by id, as you are allowed to see it. A story you may not see is reported as not found. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1, maxLength: 128, description: 'Story id from search_stories.' } } },
    validate: a => (only(a, ['id']) && str(a.id, 1, 128) ? { value: { id: a.id } } : { error: 'id must be a string of 1 to 128 characters' }),
    run: (lib, user, v) => lib.get(user, v.id),
  }),
  match_customer_brief: Object.freeze({
    title: 'Match a customer brief',
    description: 'Rank the stories you may see against a customer brief. Returns reasons and caveats, and may return no strong match. Ranks stories, never people. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['brief'], properties: { brief: { type: 'string', minLength: 8, maxLength: BRIEF_MAX, description: 'The customer situation in plain words.' } } },
    validate: a => (only(a, ['brief']) && str(a.brief, 1, BRIEF_MAX) ? { value: { brief: a.brief } } : { error: `brief must be a string of 1 to ${BRIEF_MAX} characters` }),
    run: (lib, user, v) => lib.recommend(user, { query: v.brief }),
  }),
});

const listed = () => Object.entries(TOOLS).map(([name, t]) => ({ name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }));

function toolResult(structured, isError = false) {
  const clean = JSON.parse(JSON.stringify(structured));
  return { content: [{ type: 'text', text: JSON.stringify(clean) }], structuredContent: clean, ...(isError ? { isError: true } : {}) };
}

function allowedOrigin(origin, request, env) {
  if (origin === originOf(request, env)) return true;
  return String(env.MCP_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean).includes(origin);
}

export async function handleMcp(request, { verifier, env = {}, lib, rateLimit, now = Date.now } = {}) {
  if (new URL(request.url).pathname.replace(/\/+$/, '') !== '/mcp') return null;
  if (request.method !== 'POST') return jsonResponse(405, rpcError(null, -32600, 'POST only'), { Allow: 'POST' });

  // DNS-rebinding and drive-by defence: a browser sends Origin; only our own origin or an allow-listed one is served.
  const origin = request.headers.get('origin');
  if (origin !== null && !allowedOrigin(origin, request, env)) return jsonResponse(403, rpcError(null, -32600, 'forbidden_origin'));

  const auth = await authenticate(request, { verifier, env });
  if (!auth.ok) return auth.response;
  const { user, key } = auth.caller;

  const header = request.headers.get('mcp-protocol-version');
  if (header !== null && !SUPPORTED_PROTOCOLS.includes(header.trim())) return jsonResponse(400, rpcError(null, -32600, 'unsupported_protocol_version'));
  if (!/^application\/json(\s*;|$)/i.test(request.headers.get('content-type') || '')) return jsonResponse(415, rpcError(null, -32600, 'content_type_must_be_application_json'));

  // A chunked flood is never read whole: at most 3 UTF-8 bytes per UTF-16 unit, so the BODY_MAX length check below is unchanged.
  const text = await boundedText(request, BODY_MAX * 3);
  if (text === null || text.length > BODY_MAX) return jsonResponse(413, rpcError(null, -32600, 'request_too_large'));
  let msg;
  try { msg = JSON.parse(text); } catch { return jsonResponse(400, rpcError(null, -32700, 'parse_error')); }
  if (Array.isArray(msg)) return jsonResponse(400, rpcError(null, -32600, 'batch_not_supported'));
  if (!isObj(msg) || msg.jsonrpc !== '2.0') return jsonResponse(400, rpcError(null, -32600, 'invalid_request'));

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  if (hasId && !(typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isFinite(msg.id)))) return jsonResponse(400, rpcError(null, -32600, 'invalid_request'));
  if (typeof msg.method !== 'string') return hasId && ('result' in msg || 'error' in msg) ? jsonResponse(202, null) : jsonResponse(400, rpcError(hasId ? msg.id : null, -32600, 'invalid_request'));
  if (msg.params !== undefined && !isObj(msg.params)) return jsonResponse(400, rpcError(hasId ? msg.id : null, -32600, 'invalid_request'));
  if (!hasId) return jsonResponse(202, null); // notifications (notifications/initialized and the rest): accepted, nothing to do
  const { id, method } = msg, params = msg.params ?? {};

  const metaVersion = META_KEYS.map(k => params._meta?.[k]).find(v => v !== undefined);
  if (metaVersion !== undefined && !SUPPORTED_PROTOCOLS.includes(metaVersion)) return jsonResponse(200, rpcError(id, -32602, 'unsupported_protocol_version'));

  const ok = result => jsonResponse(200, rpcResult(id, result));
  switch (method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return ok({ protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : LATEST_PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'atlas', title: 'ATLAS project stories', version: '1.0.0' },
        instructions: 'Read-only access to project success stories, as the signed-in identity may see them. Nothing here approves, publishes, edits or shares a story.' });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: listed() });
    case 'tools/call': {
      const tool = typeof params.name === 'string' && Object.hasOwn(TOOLS, params.name) ? TOOLS[params.name] : null;
      if (!tool) return jsonResponse(200, rpcError(id, -32602, 'unknown_tool'));
      const checked = tool.validate(params.arguments ?? {});
      if (checked.error) return jsonResponse(200, rpcError(id, -32602, 'invalid_params: ' + checked.error));
      const limited = await spend(rateLimit, key, params.name === 'match_customer_brief' ? [LIMIT_ALL, LIMIT_MATCH] : [LIMIT_ALL], now());
      if (limited) {
        const retry = limited.headers.get('retry-after');
        return jsonResponse(limited.status, rpcError(id, -32000, limited.status === 429 ? 'rate_limited' : 'unavailable'), retry ? { 'Retry-After': retry } : {});
      }
      try { return ok(toolResult(await tool.run(lib, user, checked.value))); } catch (e) {
        const f = libraryFailure(e);
        return ok(toolResult({ error: f.error, ...(f.message ? { message: f.message } : {}) }, true));
      }
    }
    default: return jsonResponse(200, rpcError(id, -32601, 'method_not_found'));
  }
}
