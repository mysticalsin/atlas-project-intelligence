// ATL-124a: the read API. BUILT, NOT WIRED: nothing imports this yet.
//   GET  /api/v1/stories?q=&limit=&cursor=   Library.list for the caller
//   GET  /api/v1/stories/{id}                Library.get (404 when the caller has no access: same answer as a missing id)
//   POST /api/v1/match   { brief }           Library.recommend (brief at most 4,000 characters)
//   GET  /api/v1/openapi.json                OpenAPI 3.1, no auth, templated Entra URLs (no tenant id)
// Output is exactly what the Library returns for that user: the same stories, masking and fields the page shows them. Read only.
// Entra bearer tokens only (api-caller.js). No cookies are read or set, CORS is closed (no Access-Control-* header anywhere),
// every answer is JSON. handleApiV1 returns null for a path outside /api/v1 so the Worker can route on.
import { boundedText } from './bounded.js';
import { authenticate, spend, jsonResponse, libraryFailure, originOf, BRIEF_MAX, LIMIT_ALL, LIMIT_MATCH } from './api-caller.js';

const BODY_MAX = 16_384;
const PREFIX = '/api/v1';

export function openapiDocument(origin) {
  const err = d => ({ description: d, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
  const secured = [{ entra: ['Atlas.Read'] }];
  const common = { 401: err('Missing or invalid bearer token. WWW-Authenticate carries the resource metadata URL.'), 403: err('Token lacks the Atlas.Read scope or the ATLAS.Api.Read app role, or the tenant is not allowed.'), 429: err('Per-caller limit reached (120 per hour). See Retry-After.') };
  return {
    openapi: '3.1.0',
    info: { title: 'ATLAS read API', version: '1.0.0', description: 'Read-only access to the project stories a caller may see. Results are exactly what the signed-in page would show that identity: an app-only caller sees published, masked stories of its own tenant only. No endpoint approves, publishes, edits or grants access.' },
    servers: [{ url: origin }],
    paths: {
      '/api/v1/stories': { get: { operationId: 'listStories', summary: 'Search and page through stories', security: secured,
        parameters: [
          { name: 'q', in: 'query', schema: { type: 'string', maxLength: 200 }, description: 'Free text.' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1 }, description: 'Page size (the server applies its own maximum).' },
          { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'nextCursor from the previous page.' }],
        responses: { 200: { description: 'A page of stories.', content: { 'application/json': { schema: { $ref: '#/components/schemas/StoryPage' } } } }, ...common } } },
      '/api/v1/stories/{id}': { get: { operationId: 'getStory', summary: 'One story, when the caller may see it', security: secured,
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', maxLength: 128 } }],
        responses: { 200: { description: 'The story as that caller may read it.', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, 404: err('No such story, or no access (indistinguishable).'), ...common } } },
      '/api/v1/match': { post: { operationId: 'matchBrief', summary: 'Rank stories for a customer brief', security: secured,
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['brief'], additionalProperties: false, properties: { brief: { type: 'string', minLength: 8, maxLength: BRIEF_MAX } } } } } },
        responses: { 200: { description: 'Ranked stories with reasons and caveats. May be empty: no strong match is a valid answer.', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, 400: err('Brief missing, too short or longer than 4,000 characters.'), 415: err('Content-Type must be application/json.'), ...common } } },
      '/api/v1/openapi.json': { get: { operationId: 'getOpenApi', summary: 'This document', security: [], responses: { 200: { description: 'OpenAPI 3.1 document.', content: { 'application/json': { schema: { type: 'object' } } } } } } },
    },
    components: {
      securitySchemes: { entra: { type: 'oauth2', description: 'Microsoft Entra ID. Replace {tenant} with your directory id and {clientId} with the ATLAS API application id. Delegated: scope Atlas.Read. Application: client credentials with the ATLAS.Api.Read app role.',
        flows: {
          authorizationCode: { authorizationUrl: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token', scopes: { 'api://{clientId}/Atlas.Read': 'Read the stories you may see.' } },
          clientCredentials: { tokenUrl: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token', scopes: { 'api://{clientId}/.default': 'Application permissions granted to the app (role ATLAS.Api.Read).' } },
        } } },
      schemas: {
        Error: { type: 'object', required: ['error'], properties: { error: { type: 'string' }, message: { type: 'string' }, retryAfter: { type: 'integer' } } },
        StoryPage: { type: 'object', additionalProperties: true, properties: { items: { type: 'array', items: { type: 'object', additionalProperties: true } }, total: { type: ['integer', 'null'] }, nextCursor: { type: ['string', 'null'] } } },
      },
    },
  };
}

const allow = method => jsonResponse(405, { error: 'method_not_allowed' }, { Allow: method });

async function readJson(request) {
  // A chunked flood is never read whole: at most 3 UTF-8 bytes per UTF-16 unit, so the BODY_MAX length check below is unchanged.
  const text = await boundedText(request, BODY_MAX * 3);
  if (text === null || text.length > BODY_MAX) return { refusal: jsonResponse(413, { error: 'too_large' }) };
  const bad = message => ({ refusal: jsonResponse(400, { error: 'invalid_request', message }) });
  try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? { value } : bad('Send a JSON object.'); } catch { return bad('Body is not valid JSON.'); }
}

export async function handleApiV1(request, { verifier, env = {}, lib, rateLimit, now = Date.now } = {}) {
  const url = new URL(request.url), path = url.pathname.replace(/\/+$/, '') || '/';
  if (path !== PREFIX && !path.startsWith(PREFIX + '/')) return null;
  const method = request.method;

  if (path === '/api/v1/openapi.json') return method === 'GET' ? jsonResponse(200, openapiDocument(originOf(request, env)), { 'Cache-Control': 'public, max-age=300' }) : allow('GET');

  const story = /^\/api\/v1\/stories\/([^/]+)$/.exec(path);
  let route = null;
  if (path === '/api/v1/stories') route = { name: 'list', method: 'GET' };
  else if (story) route = { name: 'get', method: 'GET' };
  else if (path === '/api/v1/match') route = { name: 'match', method: 'POST' };
  if (!route) return jsonResponse(404, { error: 'not_found' });
  if (method !== route.method) return allow(route.method);

  const auth = await authenticate(request, { verifier, env });
  if (!auth.ok) return auth.response;
  const { user, key } = auth.caller;
  const limited = await spend(rateLimit, key, route.name === 'match' ? [LIMIT_ALL, LIMIT_MATCH] : [LIMIT_ALL], now());
  if (limited) return limited;

  try {
    if (route.name === 'list') {
      const p = url.searchParams;
      return jsonResponse(200, await lib.list(user, { q: p.get('q') ?? '', limit: p.get('limit') ?? undefined, cursor: p.get('cursor') ?? '' }));
    }
    if (route.name === 'get') {
      let id; try { id = decodeURIComponent(story[1]); } catch { return jsonResponse(404, { error: 'not_found' }); }
      if (id.length > 128) return jsonResponse(404, { error: 'not_found' });
      return jsonResponse(200, await lib.get(user, id));
    }
    if (!/^application\/json(\s*;|$)/i.test(request.headers.get('content-type') || '')) return jsonResponse(415, { error: 'unsupported_media_type' });
    const parsed = await readJson(request);
    if (parsed.refusal) return parsed.refusal;
    const brief = parsed.value.brief;
    if (typeof brief !== 'string' || !brief.trim() || brief.length > BRIEF_MAX) return jsonResponse(400, { error: 'invalid_request', message: `brief must be a string of 1 to ${BRIEF_MAX} characters.` });
    return jsonResponse(200, await lib.recommend(user, { query: brief }));
  } catch (e) {
    const f = libraryFailure(e);
    return jsonResponse(f.status, { error: f.error, ...(f.message ? { message: f.message } : {}) });
  }
}
