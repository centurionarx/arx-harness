# Agent Note: Runtime dependency minimums follow security releases

Status: implemented

## Problem

A published `@arx-ai/*` package carries its own version ranges, not the workspace lockfile. A lockfile update alone therefore does not stop an npm consumer from keeping an older installed version that the range still accepts, and a manifest update alone does not move indirect dependencies in this workspace or in the bundled Python runtime.

## Decision

- A direct runtime dependency with a security release gets that release, or a newer one, as its declared minimum. This change sets `zod` to `^4.6.6`, `js-yaml` to `^4.3.2`, and `@modelcontextprotocol/sdk` to `^1.32.2` in every first-party manifest. `vendor/include` keeps its upstream `js-yaml` range, because the [vendoring procedure](../../../../vendor/README.md) owns that manifest.
- An indirect dependency is refreshed in the lockfile inside the range its parent already accepts, with no pnpm override. An override applies only to this workspace, so it would hide from the repository a version that npm consumers still resolve. A version younger than the Dependabot cooldown is the exception: [an override holds it](2026-12-26-overrides-hold-young-dependency-fixes.md) until it reaches that age.
- Among the accepted versions, the lockfile takes the newest one that is at least 30 days old, the [Dependabot cooldown](2026-07-27-dependabot-version-updates.md), and a younger one only when no older version has every fix. `hono` 4.13.26 and `tar` 7.5.24 are the two younger versions here; `tar` 7.5.24 has every fix that its major version offers.
- `arx-mcp-client` sets its own stdio message limit, `maxMessageBytes`, with a 64 MiB default. The new MCP SDK closes a connection whose message exceeds 10 MiB, which is less than one base64-encoded image at the attachment store's 20 MiB limit.

## Alternatives considered

**Update the lockfile only.** The workspace would be current, but the manifests would still accept the older versions.

**Declare the indirect packages in our manifests.** No source file imports them, and each declaration would have to be maintained and disclosed in `THIRD_PARTY_NOTICES.md`.

**Update `e2b` to 2.68.0.** It moves `tar`, `glob`, and `undici` to new major versions, which hold security releases that the `e2b` 2.51.0 ranges and its exact `undici` 8.10.2 pin exclude. The package is pinned exactly, is not part of the CLI or the Python runtime, and its end-to-end test needs an E2B key, so the update waits for a run against the real service.

**Keep the SDK's 10 MiB message limit.** An MCP image that the attachment store accepts would close the server connection instead of reaching the model.

## Consequences

- The MCP SDK follows a redirect only within the configured origin, or from `http` to `https` on the default ports, and for a request with a body only when the status is 307 or 308. A configuration that relied on another redirect must name the final URL; the error names the redirect target.
- A stdio MCP message above `maxMessageBytes` closes the connection, and the reconnect policy starts the server again. `arx-mcp-client` logs that reason once, because the pending call reports only a closed connection. It logs no other SDK transport error, because some of them quote tool output.
- Installations of `arx-e2b` keep the older `tar`, `glob`, `minimatch`, and `undici` versions until the `e2b` update. arx calls none of the template-building functions that use `tar` and `glob`.
- Later security releases of these packages repeat the first three decisions; the versions above are the minimums on the date of this note.
