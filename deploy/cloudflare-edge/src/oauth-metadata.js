// ATL-124a: RFC 9728 OAuth 2.0 Protected Resource Metadata for the API and MCP server. BUILT, NOT WIRED: nothing imports this yet.
// GET /.well-known/oauth-protected-resource. Public by design (it names no secret); CORS stays closed like the rest of the API.
// UNVERIFIED: Entra's authorization-server URL shape for MCP clients. The design note (ATL-120) mentions an "oauth21 preview path";
// we have not confirmed it on an official page. Default is the documented v2.0 issuer https://login.microsoftonline.com/<tenant>/v2.0 per
// ENTRA_TENANTS. If the MCP-specific authority differs, set ENTRA_MCP_AUTHORITY (comma separated https URLs) and it replaces that list.
// Entra has no dynamic client registration: MCP clients (Copilot Studio and others) are pre-registered apps.
import { originOf } from './api-caller.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH = '/.well-known/oauth-protected-resource';
const csv = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const notConfigured = () => new Response(JSON.stringify({ error: 'not_configured' }), { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export async function handleOAuthMetadata(request, { env = {} } = {}) {
  if (new URL(request.url).pathname !== PATH) return null;
  if (request.method !== 'GET') return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'GET' } });
  const clientId = String(env.ENTRA_CLIENT_ID ?? '').trim();
  if (!UUID.test(clientId)) return notConfigured();
  let servers;
  const override = csv(env.ENTRA_MCP_AUTHORITY);
  if (override.length) {
    if (!override.every(u => { try { return new URL(u).protocol === 'https:'; } catch { return false; } })) return notConfigured();
    servers = override;
  } else {
    const tenants = csv(env.ENTRA_TENANTS).map(t => t.toLowerCase());
    if (!tenants.length || !tenants.every(t => UUID.test(t))) return notConfigured();
    servers = [...new Set(tenants)].map(t => `https://login.microsoftonline.com/${t}/v2.0`);
  }
  const body = { resource: originOf(request, env), authorization_servers: servers, scopes_supported: [`api://${clientId}/${env.ATLAS_API_SCOPE || 'Atlas.Read'}`], bearer_methods_supported: ['header'] };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' } });
}
