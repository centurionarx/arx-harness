# Agent Note: A session-backed subagent child is durable before its release

Status: implemented

## Problem

The `node 24 / coverage` lane failed `list-children.spec.ts` with `expected [ { kind: 'child', …(5) } ] to have a length of 2 but got 1`: a one-shot child disposed just before `listChildren` was missing ([issue #235](https://github.com/centurionarx/arx-harness/issues/235)).

[`listChildren`](../../../../packages/subagent/subagent/src/list-children.ts) merges the live session store with `sessionPersistence.list()`. Disposing a child removes its session from the live store at once, while session persistence writes the session's buffered events only when it observes the disposal, without anyone awaiting that write, and a child that ends inside the write-batching window has nothing on disk before then. Persistence `inspect` and `readFrom` wait for that pending write; the backend `list()` reads storage directly. Between the two, the child is in neither source.

Measured on master: right after a one-shot `dispose()` resolved, the child was absent from both sources in 51 of 51 runs and appeared on disk 7.7 to 29 ms later; the test passed only because the next step spent about 52 ms polling. Holding the one-shot child's write for 100 ms reproduced the CI assertion deterministically. The continuable path did not fail because its Activation teardown already flushed the child session before releasing it.

## Decision

The runtime awaits the child's `session/flush` durability checkpoint through the public `ctx.sessions.flush` before releasing a session-backed child, so the persisted header exists before the live record disappears. One helper, [`flushBeforeRelease`](../../../../packages/subagent/subagent/src/release-flush.ts), serves both release paths, and both flush only a child that has stopped: the runtime wraps the `SubagentRun` a provider returns so disposing a local run whose result has settled flushes first, and continuable Activation teardown, which already quiesces the child, calls the same helper in place of its previous unbounded flush. Disposing a run whose result has not settled is cancellation, and the provider's disposal is what cancels the child, so a flush first would keep the child's turn, with its model calls and tool effects, running for the whole flush; that disposal skips the flush. Providers and the session persistence packages are unchanged.

Release is a teardown step, and `ctx.sessions.flush` has no bound of its own: the coordinator awaits session initialization and the write-behind drain, which await the backend. The helper therefore races the flush against `releaseFlushTimeoutMs`, a validated positive-integer field of the runtime's Config with a 5000 ms default, three orders of magnitude above the measured healthy flush, capped at the largest timer delay because Node turns a longer delay into 1 ms. Expiry or a flush failure logs a warning and the release proceeds; persistence still drains the session when it observes the disposal. A repeated release finds no live session and waits for nothing.

## Alternatives considered

- **Make persistence `list()` wait for pending writes**, as `inspect` and `readFrom` do. It fixes every listing at its source, but it changes the session persistence coordinator and backends, which are frozen for this change.
- **Keep disposed children in a runtime-side view until their write is visible.** It adds state the listing would need identity for, which only the session log holds.
- **Read the child through `inspect` after disposal.** It waits for the write but parses the whole log on sequential backends and leaves the window open for a listing that runs during the disposal.
- **Cancel an unsettled run first, then flush, then release.** The wrapper holds the child Agent, but it serves any provider's local `SubagentRun`, and cancellation belongs to the provider: the in-process driver's `dispose()` sets its cancellation flag, detaches its signal listener and disposes the handle in one step, so cancelling the Agent from the wrapper would put provider-owned cancellation policy, the cancel cause and the assumption that cancelling the Agent settles the run, which the `SubagentRun` contract does not promise, outside its owner, and the wrapper cannot place a flush between the provider's cancel and release. A cancelled child therefore keeps the listing gap until a provider-side seam exists.
- **Flush when rolling back an unpublished continuable Activation.** Nothing was published, so no listing promise covers it; the flush would only move the eventual write earlier.

## Consequences

`list-children.spec.ts` holds every subagent child's write for 100 ms and lists right after `dispose()`; it fails on master and passes now. A one-shot case and a continuable case register a `session/flush` listener that never settles and show the release completing after the bound with one warning, including a repeated `dispose()` that waits for nothing. A one-shot child disposed while its model call is open is cancelled at once, and no flush of the child is requested. A one-shot run disposed before its result settles, a child released by its parent's scope teardown without `dispose()`, and an unpublished rollback skip the flush, as the [package README](../../../../packages/subagent/subagent/README.md) records.
