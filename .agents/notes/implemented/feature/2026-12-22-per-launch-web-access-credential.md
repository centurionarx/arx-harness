# Agent Note: Per-launch web access credential

Status: implemented

## Problem

Local access mode authenticated no request: the `/api` fence checks which authority a request names, not who sent it ([browser-trust boundary](../architecture/2026-07-28-api-browser-trust-boundary.md)). The [loopback-only decision](../architecture/2026-11-30-local-web-access-binds-loopback-only.md) removed network clients and deferred a per-launch token, because delivering one to the browser is product surface. The owner selected that token on 2026-12-22.

## Decision

[`LaunchAccess`](../../../../packages/client/connection/src/launch-access.ts) issues the credential and [`launch-access.ts`](../../../../packages/client/connection/src/client/launch-access.ts) in the browser half sends it. The [Host half](../../../../packages/client/connection/src/index.ts) requires it on the `/api` route, both WebSocket upgrades, and every dedicated channel route, before a body is read.

- **One launch, one credential.** Random values live in process memory, keyed by the root context, so reloading the connection plugin keeps opened browsers and ending the process ends all access. Source hot reload of the package re-evaluates the module and starts a new credential.
- **A link code grants once.** Its redemption returns a page key and sets a cookie. A repeated code answers 410 and an unknown code 401, so a browser can tell the user that a link was already used by something else.
- **Cookie and page key are accepted only together.** Browsers share cookies between ports of one host and keep `localStorage` per port. A server on another loopback port that the user visits receives the cookie. The key is stored as plain text in the browser profile. Each half is exposed in a different way, so neither is sufficient alone.
- **The cookie name carries the serving port**, taken from `Host`, so two harnesses on one host, or two SSH tunnels, keep separate cookies.
- **The key travels in a header, and on a WebSocket handshake as a subprotocol**, because a browser cannot set headers there. The server selects the fixed name offered first, so the key is absent from its response.
- **The cookie lasts 30 days** so a browser restart does not require another link; the process lifetime is the actual limit.
- **GET and HEAD need only the cookie.** A session export is an ordinary link: the browser's download manager fetches it, so page code cannot add the key, and buffering the archive in page memory was rejected for large sessions. These requests change nothing and name an unguessable session id, and they are refused when the browser reports that another port of the host started them.
- **The operator receives the link in the terminal.** The [web app](../../../../packages/bundle/web-app/src/index.ts) prints it at start and opens it in the browser, reports each grant, and prints a new link when a browser without access asks, at most once every ten seconds and even when `printUrl` is off, because no other route yields a link. A response never carries a code.
- **The boot page owns the request for a link** ([`access-gate.ts`](../../../../packages/client/web/src/access-gate.ts)). It runs before any client plugin and says why a link was refused. A link that was already used may mean that another program used it, so the page and the terminal both tell the user that a restart ends all access.
- **The agent does not get access.** Its prompt and `ARX_WEB_URL` name the address without the code, and the prompt tells it to ask the user to look at the page. Answers to approval requests belong to the user.
- **Authenticated mode is unchanged.** Accounts own access there, and `accessCode()` returns `undefined`.

## Alternatives considered

**A cookie alone.** It needs no client change, but any loopback server the user opens in the same browser receives it.

**A page key alone.** It is separate for each port, but the browser profile stores it as plain text.

**A random `*.localhost` hostname per launch.** It isolates cookies, but not every operating system and browser resolves such names, and preferences in `localStorage` would be lost at each start.

**A secret in the page URL query.** Queries reach proxies, request logs, and `Referer`; the code is designed for the URL fragment, which the browser does not send.

**Send the page key in the export URL.** The key would reach the browser's download history.

**Exempt read methods.** Session content and settings are as private as the write methods are powerful, and most reads are POST.

**Reuse the native identity session.** It depends on accounts and a database, which a personal local launch does not have.

## Consequences

- Every local browser, script, and test that calls `/api` needs access. A script redeems a code with `POST /api/access` and sends both headers.
- A tab left open across a restart needs the new link. A refused request makes the page ask for it in a dialog over the application instead of reloading, because a reload would discard unsent text.
- Every browser granted access holds the same cookie value and key. The credential therefore identifies the launch, not a browser or a person, and access of one browser cannot be withdrawn alone.
- The link is visible where it is printed and in the arguments of the program that opens the browser until a browser redeems it. A program that redeems it first leaves the user with the message that the link was already used.
- The credential does not isolate processes of the same operating-system user: such a process may read the browser profile or, where the system permits, the harness memory. Plugins loaded in the harness process can read the code.
- [launch-access.host.spec.ts](../../../../packages/client/connection/tests/launch-access.host.spec.ts) redeems codes over a real HTTP server and [launch-access.client.spec.ts](../../../../packages/client/connection/tests/launch-access.client.spec.ts) covers the browser half. [access-gate.client.spec.ts](../../../../packages/client/web/tests/access-gate.client.spec.ts) covers each refusal reason. [launch-access.e2e.ts](../../../../apps/web/tests/launch-access.e2e.ts) drives the link and the page in a real browser, in English and Portuguese, and checks that callers without access cannot answer a waiting approval and that no credential value enters the session. [web-browser-open.snapshot.ts](../../../../apps/cli/tests/web-browser-open.snapshot.ts) covers the printed and opened link of the built CLI.
