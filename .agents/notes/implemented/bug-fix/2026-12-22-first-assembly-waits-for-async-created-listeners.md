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

**Add a timeout.** A deadline would send the request without the contribution, which is the original defect. Cancelling the turn or disposing the agent ends that turn's wait.

**Wait before the claim.** A cancellation with `keepInbox: true` during the wait would then leave the waiting message in the inbox. That keeps a user prompt, but goal rounds and continuable subagents depend on the immediate claim. A paused goal round would stay queued, and its later rejection would end the driver before the next user prompt ran. An interrupted subagent would stay registered with its first task queued, and its parent would receive no stop notice. Steering sent during the wait would reach the model before the prompt it corrects.

**Return the pending work from `announce()` instead of adding a method.** The factory constructs the driver before it announces the agent, so it would need a second method on the driver to deliver the promise, and `register()`, which returns a disposer, would drop it. The registry entry already owns the announcement state for the exact live agent.

## Consequences

- A listener that never settles holds every turn of its agent. Cancelling releases only the current turn; the next turn waits again, until the listener settles or the agent is disposed. No request is sent without the contribution. A listener that awaits its own agent's turn waits for itself in the same way.
- The wait lies between the claim and `step/start`. A cancellation in that interval drops the claimed batch, as it already does during prompt assembly and `agent/pre-step`; a slow listener makes the interval longer.
- A listener that starts a turn synchronously during the `agent/created` dispatch can assemble before later listeners ran, as before; `agent/session-start` remains the first supported point to drive the agent.
- Unit tests in `arx-agent`, `arx-agent-loop`, and `arx-file-reference-local` pin the wait, the rejection, and the cancellation. The `async-created-tool` ACP snapshot pins the first request header of the assembled application with a tool installed after the prompt was claimed.
