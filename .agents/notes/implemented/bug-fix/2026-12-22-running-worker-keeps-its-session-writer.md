# Agent Note: A running worker keeps its session writer after a cancelled lease

Status: implemented

## Problem

A page reload during a turn could lose the turn's final reply in the isolated project runtime. Five defects contributed to that loss or to a request that never ended.

- Control records the session writer as a worker id and the lease of that worker's last hydration or append. A confirmed cancellation of that lease removed the record. The supervisor can keep the worker running, because the cancellation ends one operation, and the worker still held uncommitted events of the running turn. Its next append was refused with 409. The worker boundary flushes every session, so later requests of that worker failed too. A restart or a new hydration then recorded the turn as interrupted.
- A request that joined a flush under another request's released lease retried once. The retry can join a flush that a third request opened and whose lease control then refuses.
- A worker resends a batch when control committed it and refused its receipt. When the log had already advanced past the end of that batch, the resend moved the history index back to the end of the batch.
- A cancellation that arrived while project storage read the held events for that comparison did not stop the append that followed.
- On Node 22, for a `fetch` with `redirect: 'error'` whose response headers have arrived, an abort no longer ends the body read once the request object has been garbage-collected. In an isolated script the read ended in 12 of 12 aborts without a collection and in 0 of 12 after one. The same fetch with the default redirect mode ended in every case. A cancelled lease then waited for the supervisor to end the response, and that wait has no deadline of its own.

## Decision

- `cancel()` keeps the writer record. A cancellation receipt states that the operation has ended, not that the worker has. A different worker id still hydrates cold, which closes the open turn, and the broker still refuses every call under the cancelled lease, so the retained record grants no access.
- The worker boundary repeats a refused shared flush until the events are stored, a write under the request's own capability is refused, the request is aborted, or a flush returns the same error object. The last case is a session whose initialization was refused: the persistence coordinator keeps that rejection, so a repeated flush sends nothing and would never end.
- `appendBatch` sets the index to the larger of its current value and the end of the batch, in one SQL statement, and returns that value only after the statement has committed. It checks cancellation again after it read the held events.
- `abortableResponse` pipes a response body through a `TransformStream` with the request signal. An abort then ends the read and closes the connection without depending on the request object. The runtime's worker requests, its cancellation requests and the worker's broker calls use it.
- `supervisorStopTimeoutMs` is a required configuration value, and the plugin refuses to load unless `cancellationTimeoutMs` exceeds it. Before, the relation was only documented, and a wrong pair closed the adapter for every user at the first slow worker stop.

## Alternatives considered

**Remove the writer and let the same worker append without a hydration.** The writer record is what shows that this worker hydrated the session; without it control would accept an append from any worker with a live lease.

**Move the writer to another live lease of the same worker.** There may be none at that moment, and the record would then be lost as before.

**Bound the number of flush retries by configuration.** Each retry follows a refusal of another request's lease, so the number is bounded by the requests that open a flush at the same time. An operator has no basis for choosing a smaller number.

**Keep a reference to the request object until the body ends.** It depends on which objects the runtime's `fetch` holds weakly, and that is not documented.

**Reopen a closed adapter by an operator command.** Without a receipt control cannot know whether the cancelled operation still runs. The runtime README describes recovery by a restart of the control process.

**Derive the cancellation deadline from the stop bound.** The margin covers receipt delivery between two deployed processes, which only the operator can estimate.

## Consequences

- A turn that is running when a page reloads, a request is aborted or one of several logins expires stores its remaining events and its final reply when the supervisor keeps the worker running.
- A worker that lost a running turn from memory but keeps its id receives that turn open when it hydrates again, and it cannot resume the session until a worker with a new id closes the turn. The supervisor contract requires a new id for every new process, so this needs a worker that discards a session's live state without ending.
- Control keeps one writer record for each session until it restarts, including the ended lease. The record was already kept for leases that ended with a quiescent response.
- Existing configurations must add `supervisorStopTimeoutMs`. No composition in the shipped bundles mounts this plugin.
- `abortableResponse` returns a new `Response` with the same status, headers and bytes. Its `url` is empty; no caller reads it.
- Tests force a garbage collection to make the abort defect deterministic. `writer-handoff.spec.ts` covers the retained writer after a closed downlink, an aborted request and an expired login, and the interruption that a different worker still causes, and a cancellation receipt whose body never ends. `native-worker.spec.ts` closes the page during a real turn whose last events the page's stream stored, and finds the final reply in the log. `worker-boundary.host.spec.ts` covers repeated refusals, `broker-cancellation.spec.ts` covers the index, a failed index commit and the cancellation, `worker-peer.spec.ts` covers a broker response whose body never ends, `abortable-response.spec.ts` covers the response, and `carrier-boundaries.spec.ts` covers the refused configuration.
