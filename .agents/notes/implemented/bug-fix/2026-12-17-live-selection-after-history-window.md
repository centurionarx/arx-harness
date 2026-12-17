# Agent Note: Notify a live model selection that arrives after the history window holding it

Status: implemented

## Problem

The keyless Web open-window scenario failed in CI with the model picker still on the seed's model after a Host selection committed during the session open. The `session.history` answer travels over HTTP and the live `model/selection` frame over the WebSocket downlink, so either can reach the client first. When the history answer arrives first, the installed window already contains the selection while the live buffer does not, so the [buffered selection decision](2026-11-09-buffered-model-selection-inside-history.md) emits nothing. The open completes, and the live frame that arrives next is dropped as sequence overlap, which the [scoped refresh decision](2026-10-10-session-model-selection-refresh.md) defined as a replay that does not notify. The picker's last directory read predates the selection, so nothing refreshes it. A WebSocket route that holds the live frame until the window is installed reproduces the failure on every run.

## Decision

The Session records the highest sequence number of a `model/selection` that has reached it as a live event, whether appended, stitched from the buffer, or dropped as overlap. The first live copy of a selection that an installed window already holds emits `session/model-selection` once when it is dropped. A later copy of the same selection, an older live selection, history alone, an unbound Session and a disposed Session still do not notify. The buffered-install notification is unchanged. No session event, wire frame or Host API changes.

## Alternatives considered

**Notify on every overlap drop of a `model/selection`.** A reconnect or repair replay of a selection already seen live would read the directory again for no change.

**Notify for every `model/selection` in an installed window.** The buffered selection decision rejected this: history-only selections would read the directory on every open although its first load already reflects them.

**Make the scenario wait until the client processed the frame.** The order is a product property of two connections, not a test artifact; the client must handle both orders.

## Consequences

A selection committed between the history request and its answer refreshes the picker in either arrival order, at the cost of at most one directory read per selection. A live copy of a selection that the Session first saw while closed and then receives again after opening notifies once; that read is redundant and harmless. The [Session suite](../../../../packages/client/runtime/tests/session.client.spec.ts) adds the late-frame case, which fails before this change. The [open-window scenario](../../../../apps/web/tests/model-selection-during-open.e2e.ts) runs once per delivery order; the second order holds the frame in a Playwright WebSocket route until the window is installed, fails before this change, and compares the same expected trigger snapshot.
