# Agent Note: Local web access binds loopback only

Status: implemented

## Problem

The arx CLI refused `arx web --host 0.0.0.0`, but a `cordis.yml` or a `--patch` overlay could still set the webserver row to `host: '0.0.0.0'`. In local access mode nothing authenticated `/api`, so every machine that reached the socket could call `session.prompt` and run bash through the agent. The `/api` fence decides "loopback" from the `Host` header ([browser-trust boundary](2026-07-28-api-browser-trust-boundary.md)), so a network client that sent `Host: 127.0.0.1` also passed the methods pinned to loopback: settings, credentials, authorization, and `host.exit`. The web-app runtime then trusted every LAN IPv4 literal and printed a LAN URL, which helped that exposure work.

## Decision

Decided on 2026-11-30 under the owner's delegation.

- [`WebServer`](../../../../packages/host/webserver/src/index.ts) refuses `host: '0.0.0.0'` unless `accessMode: 'authenticated'`. The constructor throws before the server listens, and the error names the loopback and SSH-tunnel route, the authenticated composition, and the access and security guide.
- The [connection plugin](../../../../packages/client/connection/src/index.ts) refuses `accessMode: 'local'` when the web server does not bind `127.0.0.1`, so an authenticated web server bound to every interface cannot carry an unauthenticated `/api`.
- The CLI keeps refusing `--host 0.0.0.0`; its message names the SSH-tunnel route and the guide.
- The [web-app runtime](../../../../packages/bundle/web-app/src/index.ts) no longer derives LAN trust or prints a LAN URL. `webRuntime` carries only the `--trusted-host` authorities, so an overlay that concatenates `ctx.webRuntime.trustedHosts` keeps working.
- The access and security guide, in English and Portuguese, states the rule, places a network access layer on the same host forwarding to `127.0.0.1`, and warns that a proxy rewriting `Host` to the loopback address opens the loopback-only methods to every client it admits.
- This decision supersedes the all-interface mode of the [web bind address](../feature/2026-07-22-web-bind-address.md) and the derived LAN trust of the [browser-trust boundary](2026-07-28-api-browser-trust-boundary.md); the rest of both decisions stays current.
- Evidence:
  - [webserver.spec.ts](../../../../packages/host/webserver/tests/webserver.spec.ts) boots a local-mode `0.0.0.0` row through the real Loader and expects the load to fail, and accepts the authenticated combination without binding.
  - [node-half.host.spec.ts](../../../../packages/client/connection/tests/node-half.host.spec.ts) refuses local access on every interface and loads authenticated access.
  - [built-bin.e2e.ts](../../../../apps/cli/tests/built-bin.e2e.ts) runs the built `arx web --patch` with a local `0.0.0.0` overlay and expects exit code 1 with the webserver error, and with an authenticated web server overlay and expects the connection error.

## Alternatives considered

**Keep the documented trusted-network mode for configuration.** The CLI already refused the same bind for safety, so one policy now holds on every entry path, and a security invariant stays fixed instead of becoming a configuration choice.

**Add an explicit opt-in field, such as `allowUnauthenticatedNetwork`.** No consumer in the repository needs it, and it would turn the same invariant into a tunable.

**Check the socket's remote address for the loopback-only methods.** Once local mode binds loopback, every peer is a local process, so the check adds nothing; it would not cover a same-host proxy either, whose connections also arrive from loopback.

**Issue a per-launch token.** Deferred to the owner's feature list, because delivering it to the browser is product surface. It was later added as the [per-launch web access credential](../feature/2026-12-22-per-launch-web-access-credential.md); this bind rule stays, because that credential has no accounts and no TLS.

## Consequences

- A configuration that bound `0.0.0.0` without authentication now fails at startup with a message naming the supported routes.
- A local-mode harness inside a container can no longer be reached through a published port (`docker run -p`), which forwards to the container's network interface, not its loopback. Routes that forward into the container's loopback, such as host networking or `kubectl port-forward`, were not verified for this change; the guide documents only the SSH tunnel.
- The authenticated composition keeps every-interface serving, and the directory picker still chooses its browser backend for that bind.
- Local processes and same-host proxies still pass the `Host` check of the loopback-only methods; they also need the per-launch credential. The guide states the proxy requirement.
