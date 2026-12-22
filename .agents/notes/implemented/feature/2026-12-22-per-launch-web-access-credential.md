# Agent Note: Per-launch web access credential

Status: implemented

## Problem

Local access mode authenticates no request: the `/api` fence checks which authority a request names, not who sent it ([browser-trust boundary](../architecture/2026-07-28-api-browser-trust-boundary.md)). The [loopback-only decision](../architecture/2026-11-30-local-web-access-binds-loopback-only.md) removed network clients and deferred a per-launch token, because delivering one to the browser is product surface. The owner selected that token on 2026-12-22.

## Decision

[`LaunchAccess`](../../../../packages/client/connection/src/launch-access.ts) issues the credential and [`launch-access.ts`](../../../../packages/client/connection/src/client/launch-access.ts) in the browser half sends it. No route requires it yet, and the web app does not deliver the link code, so this state adds no protection.

- **One launch, one credential.** Random values live in process memory, keyed by the root context, so reloading the connection plugin keeps opened browsers and ending the process ends all access. Source hot reload of the package re-evaluates the module and starts a new credential.
- **A link code grants once.** Its redemption returns a page key and sets a cookie. A repeated code answers 410 and an unknown code 401, so a browser can tell the user that a link was already used by something else.
- **Cookie and page key are accepted only together.** Browsers share cookies between ports of one host and keep `localStorage` per port. A server on another loopback port that the user visits receives the cookie. The key is stored as plain text in the browser profile. Each half is exposed in a different way, so neither is sufficient alone.
- **The cookie name carries the serving port**, taken from `Host`, so two harnesses on one host, or two SSH tunnels, keep separate cookies.
- **The key travels in a header, and on a WebSocket handshake as a subprotocol**, because a browser cannot set headers there. The server selects the fixed name offered first, so the key is absent from its response.
- **The cookie lasts 30 days** so a browser restart does not require another link; the process lifetime is the actual limit.
- **Authenticated mode is unchanged.** Accounts own access there, and `accessCode()` returns `undefined`.

## Alternatives considered

**A cookie alone.** It needs no client change, but any loopback server the user opens in the same browser receives it.

**A page key alone.** It is separate for each port, but the browser profile stores it as plain text.

**A random `*.localhost` hostname per launch.** It isolates cookies, but not every operating system and browser resolves such names, and preferences in `localStorage` would be lost at each start.

**A secret in the page URL query.** Queries reach proxies, request logs, and `Referer`; the code is designed for the URL fragment, which the browser does not send.

**Reuse the native identity session.** It depends on accounts and a database, which a personal local launch does not have.

## Consequences

- Requests from a browser without a stored key are unchanged.
- Every browser granted access holds the same cookie value and key. The credential therefore identifies the launch, not a browser or a person, and access of one browser cannot be withdrawn alone.
- A session export is an ordinary link and cannot send the key, so the export has to change before a route requires the credential.
- The credential does not isolate processes of the same operating-system user: such a process may read the browser profile or, where the system permits, the harness memory. Plugins loaded in the harness process can read the code.
- [launch-access.host.spec.ts](../../../../packages/client/connection/tests/launch-access.host.spec.ts) redeems codes over a real HTTP server and [launch-access.client.spec.ts](../../../../packages/client/connection/tests/launch-access.client.spec.ts) covers the browser half. No snapshot applies, because nothing the user or the model sees changes.
