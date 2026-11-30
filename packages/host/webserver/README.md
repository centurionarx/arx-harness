# @arx-ai/arx-host-webserver

Web HTTP and upgrade-route registration plugin (default-exported `WebServer`, config `{host, port, accessMode?}`): a `node:http` server that listens on activation and provides `ctx.webServer`. `register(route)` adds a named `exact`/`prefix` HTTP route; `registerUpgrade(route)` adds an upgrade route for an exact pathname. A duplicate path within either table throws because route patterns are a composition-level contract and a collision is a misconfiguration; both methods return a disposer that removes the registration. `registerFallback(handler)` registers the one handler for requests that match no named route. A second registration throws; the SPA dist server [`arx-host-frontend-static`](../frontend-static/README.md) is the shipped owner, and the server returns 404 while none is registered. Index startup inputs are structured rows: `collectIndexInjections()` gathers a fresh `IndexInjection` table over one `webserver/index-inject` emit per call, and `renderIndex(html)` renders the rows into an index.html body before applying the raw `tapIndex(transform)` transforms in registration order (`applyIndexTaps(html)`, the escape hatch for markup no row expresses); the local fallback handler calls `renderIndex` on every index response, and a static deployment ships the same rows over its boot payload, rendering with the exported `renderIndexInjections`. `port` reads the listening port (the OS-assigned value when `port` is 0), and `host` reads the configured bind host (composition-time facts other plugins adapt to, e.g. the directory-picker chooser). HTTP match order is fixed: exact over the whole table, then longest prefix, then the fallback handler. Upgrades match exactly and unmatched connections are closed; registration order carries no request-facing semantics.

The package knows no harness concepts and serves no files: the `/api` HTTP bridge and downlink WebSockets are routes owned by the connection plugin, plugin bundles and the HMR event stream are routes owned by the modules/hmr plugins, and dist serving belongs to the fallback owner. The upgrade handler owns the protocol handshake and connection contents; the webserver only delivers the raw socket and request. `host` accepts `127.0.0.1` and `0.0.0.0`. Every interface (`0.0.0.0`) requires `accessMode: 'authenticated'`; a local-mode server that binds it fails at construction, before it listens, with an error that names the loopback and SSH-tunnel route and the authenticated composition. This server serves browsers only; Electron loads dist over `file://` and carries fetch over an IPC bridge. This package never prints; the URL line belongs to the shell.

A listen failure (EADDRINUSE…) throws out of activation and rejects Loader composition with the bind diagnostic; the failed candidate fiber is disposed. An HTTP request whose handling throws (a fallback owner's `decodeURIComponent` on a malformed %-escape, a client dropping mid-body) is answered 400 — or the socket destroyed when headers are already out — and logged as a warning; it never exits the process. An upgrade-handler exception or upgraded-socket transport error is logged as a warning and destroys its socket. Disposal starts `close()` and `closeAllConnections()`, destroys every tracked upgraded socket, and returns only after the HTTP server and those sockets have closed.

## Request-bound index rendering

`accessMode: authenticated` requires one `registerRequestIndexRenderer(render)` owner. The callback receives the HTML and original Node request; `renderRequestIndex` awaits its principal-specific result. Missing, disposed or replaced owners fail with `RequestIndexUnavailableError`, including disposal while an async render is pending. Global index injection collection and synchronous local rendering are unavailable in this mode, so a failed authenticated composition cannot serve the operator graph. The [client module registry](../../client/modules/README.md) supplies the authenticated renderer; the HTTP carrier owns no identity logic.

Local mode retains structured injection collection and raw index taps. The [static fallback](../frontend-static/README.md) selects the appropriate rendering path and maps unavailable authenticated rendering to an empty 503 response.

## Model Experience

None, as the package is a Web carrier between the browser and the HTTP/upgrade routes other plugins register; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **No TLS, auth, or origin policy** — local access mode therefore refuses any bind but loopback. Use an SSH tunnel for personal remote access; network deployments need an authenticated access layer on the same host that covers HTTP routes and upgrades and forwards to loopback. See the [access and security guide](../../../docs/user/guide/security.md).
- **Socket options are fixed** — config selects the bind host and port, while backlog and other socket settings remain internal until a deployment needs them.
