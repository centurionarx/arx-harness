# Agent Note: ACP initialize waits for the Loader

Status: implemented

## Problem

The Cordis Loader mounts sibling entries concurrently, and `arx-acp` opens stdin as soon as its own plugin activates. A client that sent `initialize`, `session/new`, and `session/prompt` without delay therefore reached the model before slower plugins had registered their tools ([issue #342](https://github.com/centurionarx/arx-harness/issues/342)). With the built `arx-acp-demo` and one plugin that registered a tool after 1 500 ms, `initialize` answered at 279 ms, the whole prompt settled at 457 ms, and the request carried 19 tools instead of 20. The image capability that `initialize` advertises had the same exposure, because it reads the attachment store and the model route at that moment.

The headless runner and the SDK JSON-RPC server already wait for the Loader before they create an agent or answer `initialize`.

## Decision

The ACP `initialize` handler awaits `ctx.get('loader')?.await()` before it reads the image capability and answers, and rejects if the bridge was disposed during the wait. ACP requires a client to complete `initialize` before it creates a session, so this one wait covers the first prompt of a conforming client. The server does not enforce that order: a `session/new` sent before the answer still reaches an incomplete composition. A context without a Loader answers immediately.

## Alternatives considered

**Open the connection only after the Loader settles.** The ACP plugin is itself a Loader entry, so awaiting the tree inside its activation would wait for itself.

**Wait in `session/new` or `session/prompt`.** `initialize` would still advertise capabilities from an incomplete composition, and each handler would need its own wait.

**Add a deadline.** No current consumer needs one, and answering after a timeout would restore the incomplete tool list.

## Consequences

- `initialize` takes as long as the slowest plugin activation, and a plugin that never settles leaves it unanswered.
- Plugins mounted after `initialize` answers, such as by a configuration reload, still change the tool list of later requests.
- The ACP snapshot `slow-plugin-first-prompt` delays `todo_write` by one second and requires the default request header. It fails without the wait.
- ACP snapshots with the `workflow` tool now pass in source mode as well, except `advanced-toolchain` and `cordis-inspect-jsdoc`: prompt sections of equal order follow registration order, which differs in source mode.
