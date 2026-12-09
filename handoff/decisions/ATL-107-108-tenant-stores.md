# ATL-107 and ATL-108: tenant-keyed LibraryStore and the global to tenant migration

Date: 2026-12-09. Plan: `handoff/SCALE_PLAN_100K.md` sections 5.2, 5.3 and 7. Decision by Tony (2026-12-09): build the migration tool, staging first; at deploy Tony chooses between migrating existing data and a fresh start; production migration needs his approval.

**A deploy of this code changes nothing a user sees.** `LIBRARY_ROUTING` defaults to `global` (every call to the object named `global`, as before), the migration routes need an admin and a started migration, and nothing flips the routing or the read-only flag except Tony.

## 1. ATL-107 what was built

| Piece | Where | Note |
|---|---|---|
| `libraryStub(env, tenant)` | `src/library-stub.js` | The only module that names a LibraryStore object. A source-scanning test (`test/library-stub.test.js`) fails if `idFromName('global')` or `LIBRARY.idFromName` appears in any other `src/*.js`. |
| Call sites moved to it | `app.js` (triggers, directory push, `/api/me/*`, scale panel, `/api/library/*`, spoken-ask consent read, the cron `post`), `gaps.js`, `privacy.js` (`postReceipts`), `teams-routes.js`, `voice-runs.js`, `winloop.js` | 12 call sites. In `app.js` one wrapper `libraryFetch` turns a routing refusal into a JSON 503 or 403 and a log line. |
| Routing switch | `LIBRARY_ROUTING` (wrangler var, unset = `global`) | `global` or `tenant`. Anything else fails closed. |
| Registry | `src/tenant-registry.js`, `src/registry-routes.js`, table `tenant_registry` | A `registry` object of the same `LibraryStore` class (no new class, so no wrangler migration tag). |
| Daily cron | `app.js scheduled()` | `global`: exactly as before. `tenant`: asks the registry to walk (below). |
| Dev servers | `dev/local-edge.mjs`, `dev/local-server.mjs` | One `Library` per object name; `LIBRARY_ROUTING` passes through. |

### Truth table (every row is a test in `test/library-stub.test.js`)

`enforced` = `tenantEnforced(env)` = `ATLAS_TENANT_ISOLATION !== 'local-synthetic'` (the same predicate the Worker uses everywhere). `verified tenant` = the Entra `tid` in the verified `tid:oid` subject (`tenantOf(who)`), or `ATLAS_SYSTEM_TENANT` for the two bearer ingresses, the Teams bot and the cron. A header, query or body tenant is never an input to `libraryStub`.

| LIBRARY_ROUTING | enforced | verified tenant | Result |
|---|---|---|---|
| unset, blank, `global` (any case) | any | any | object `global` (today's behaviour) |
| `tenant` | yes | valid | object `tenant:<tid lower case>` |
| `tenant` | yes | none or malformed | refused, HTTP 403 `TENANT_REQUIRED`, the library is not opened |
| `tenant` | no (no-Entra sandbox) | valid | object `tenant:<tid>` |
| `tenant` | no (no-Entra sandbox) | none or malformed | object `global` (the one blank-tenant sandbox) |
| anything else | any | any | refused, HTTP 503 `LIBRARY_ROUTING`, log line reason `CONFIG:LIBRARY_ROUTING`; the cron runs nothing |

Spoofing tests: a request carrying `x-atlas-tenant`, `?tenant=` and a body `tenant` of another tenant still reaches only `tenant:<verified>`, and the forwarded `x-atlas-tenant` header is the verified one. A bearer ingress that names another tenant is refused 403 as before.

Not touched: `VoiceGate` (one global object `gate`), the per-person `Interview` objects, `INTERVIEW` limit counters.

### Registry and cron

- `tenant_registry (tenant PRIMARY KEY, first_seen, last_seen)`, day precision, tenant ids only (Entra directory ids, not personal data).
- Self registration (`maybeRegister`, called from `LibraryStore.fetch`): in `tenant` routing only, for a request whose forwarded `x-atlas-tenant` is a valid tenant id, once per object lifetime per UTC day, after the response (`waitUntil`), best effort. The registry itself and the `registry/*` paths never register. The registry writes only when the tenant is new or `last_seen` is older than today.
- Cron in `tenant` routing: `scheduled()` makes one call, `POST /api/library/registry/walk`. The registry object queues the job `registry-walk` (not in `ORDER`, so a tenant object never creates it) and sets its alarm. Each alarm runs one slice of at most `ATLAS_REGISTRY_SLICE` tenants (default 10, max 50), posts `scan-stale` (the existing maintenance `ensure`, which enqueues the jobs and arms that object's alarm) to each tenant object, adds `vector-slice` when `VECTORS` is bound, uses `verify-chain` instead in read-only mode, stores a cursor and re-arms. A tenant that fails is counted (`WALK_PARTIAL`) and tried again the next day; it never stops the others. Tested: 7 tenants in slices of 3, 3, 1; resume from the cursor ensures each exactly once.
- In the no-Entra sandbox with `tenant` routing the cron also posts to `global` as before.

### Cross-tenant platform aggregates

None exist at this commit: `GET /api/admin/scale`, the admin metrics and the voice-run panel all read one object (the caller's own). Nothing cross-tenant was invented. If one is added later it runs from the registry in an alarm (the walk above is the pattern), never on a request path. In `tenant` routing a tenant admin sees only their own tenant's object by construction.

## 2. What is UNVERIFIED without a real account

- Durable Object behaviour of `idFromName('tenant:<uuid>')` (name length, first-use cost) and the registry subrequest cost: written from the documented API, run only against fakes.
- `ATLAS_REGISTRY_SLICE` of 10 subrequests per alarm is assumed well under the platform limits.
- The alarm retry behaviour of the registry object (a failing alarm is retried by the platform; the job stores errors instead of throwing).
