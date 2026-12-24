# @arx-ai/arx-sdk-jsonrpc-demo

Bin-only app that boots an external `cordis.yml`; its [`jsonrpc`](../../sdk/server/README.md) entry serves SDK clients over newline-delimited stdio. The config composes the spine, backends, and serving plugin. The published `arx-jsonrpc-agent` bin resolves bare plugins from the configuration project. The Python SDK's `arx-jsonrpc-agent-pkg` [single-executable runtime](../../../.agents/notes/implemented/architecture/2026-07-10-single-file-executable-sdk-runtime-distribution.md) uses `lib/packaged-bin.js` instead: packaged bare plugins resolve from its closed runtime tree, while relative plugins remain configuration-relative.

## Config discovery

The first non-empty channel wins: `$ARX_CORDIS_CONFIG`, then positional `argv[2]`. If neither names an existing file, the bin prints one-line usage to stderr and exits 1; there is no working-directory or built-in fallback. [`arx-app-boot`](../../boot/app-boot/README.md) makes plugin load failures fatal. This protocol does not use `ARX_SNAPSHOT`.

The executable that the Python SDK ships always starts `./packaged-bin`. When its first argument is the path of the [confined-worker relay](../../sandbox/sandbox/README.md#confined-workers), that entry runs the relay instead of an agent, so a confined workflow run can use the executable as its child process.

A config without `arx-sdk-jsonrpc-server` is valid and serves nothing; the bin does not designate a server plugin.

## Exit lifecycle

stdin EOF and `SIGTERM` dispose the root to quiescence and exit 0; `SIGINT` exits 130 after the same disposal. An EOF during boot takes effect once the tree settles. EOF may cut off an in-flight turn as documented in the [distribution Agent Note](../../../.agents/notes/implemented/architecture/2026-07-10-single-file-executable-sdk-runtime-distribution.md). The `jsonrpc` plugin owns response-before-exit protocol shutdown; both paths are idempotent and safe to race.

## stdout is the protocol

stdout carries only JSON-RPC frames. The bin and boot guards diagnose on stderr, and the config must omit stdout loggers.

## Model Experience

Indirectly, through the plugins loaded from the external `cordis.yml`, which own every model-bound prompt, schema, message, and result; this bin adds none of its own.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **The bin cannot prove that the config serves JSON-RPC** — a valid config with no `arx-sdk-jsonrpc-server` entry boots successfully and serves nothing.
- **No built-in or default config exists** — every launch must provide `ARX_CORDIS_CONFIG` or a positional path, and deployment owns the complete plugin tree and stdout discipline.
- **A signal during boot skips disposal** — the signal handlers are installed once the tree settles, so an earlier `SIGTERM` or `SIGINT` ends the process with the default action.
- **stdin EOF cuts off in-flight work** — client disappearance disposes the root immediately; callers that need orderly completion use the protocol-level `shutdown` request.
