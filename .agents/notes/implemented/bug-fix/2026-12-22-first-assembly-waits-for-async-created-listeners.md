# Agent Note: The first prompt assembly waits for asynchronous agent/created listeners

Status: implemented

## Problem

`AgentRegistry.announce()` dispatches `agent/created` synchronously and observed a returned promise only to log its rejection. A listener that installs a tool or prompt section after an `await` could therefore finish after the driver had assembled the first model request, and that request lacked the contribution without any error.

One shipped listener had this defect. `arx-file-reference-local` installs its prompt section through `agent.ctx.inject()`, whose fiber activates in a later microtask, and discarded the fiber. An agent created through the synchronous `ctx.agentLoop.create()` and prompted in the same call stack sent its first request without the section; the second request had it. `ctx.agents.create()` returns a promise, whose resolution happened to leave enough microtasks for the fiber to activate.

## Decision

- `announce()` collects the thenables that `agent/created` listeners return and keeps one promise on the registry entry until all of them settle. `ctx.agents.pendingCreation(agent)` reads it. Rejections are logged as before and never reject that promise.
- The driver reads `pendingCreation` after it claims input and before it assembles the prompt. When work is pending, it waits for that work or for the turn's abort signal. When none is pending, it adds no `await`, so an agent whose listeners are all synchronous keeps its event order and timing.
- `agent/created` is declared as `Promise<void> | void`. Publication stays synchronous: `ctx.agentLoop.create()` still returns a live agent, and a synchronous throw still vetoes publication.
- `arx-file-reference-local` returns its prompt fiber from the listener.
- `agent/session-start` is unchanged. The detached SessionStart hook mode does not delay the first request, by [its own decision](../feature/2026-06-30-hook-bridges.md).

## Alternatives considered

**Await the listeners before publication completes.** `ctx.agentLoop.create()` is synchronous and config-driven agents use it in a constructor, so creation would need a second, asynchronous path. A slow listener would also delay session creation for a caller that has no input to send yet.

**Require asynchronous installers to use `setup`.** `setup` belongs to the caller that creates the agent. A host plugin that contributes to agents created by others only has `agent/created`.

**Add a timeout.** A deadline would send the request without the contribution, which is the original defect. The turn's cancellation already ends the wait.

## Consequences

- A listener that never settles holds the agent's first turn until the turn is cancelled or the agent is disposed. A listener that awaits its own agent's turn waits for itself in the same way.
- A listener that starts a turn synchronously during the `agent/created` dispatch can assemble before later listeners ran, as before; `agent/session-start` remains the first supported point to drive the agent.
- Unit tests in `arx-agent`, `arx-agent-loop`, and `arx-file-reference-local` pin the wait, the rejection, and the cancellation. The `async-created-tool` ACP snapshot pins the first request header of the assembled application with a tool installed after the prompt was claimed.
