// IDENTITY_SOURCE helpers (ATL-125). Two settings mean "the person is tid:oid and the Entra rules apply":
//   entra          Entra claims carried by Cloudflare Access (cf-access-jwt-assertion)
//   entra-direct   Entra sign-in done by this Worker (code + PKCE); identity comes only from the signed session cookie
// Anything else (unset, blank, any other value) is the default Access mode, unchanged. No imports: every module may use this.
export const entraMode = env => env?.IDENTITY_SOURCE === 'entra' || env?.IDENTITY_SOURCE === 'entra-direct';
export const entraDirect = env => env?.IDENTITY_SOURCE === 'entra-direct';
