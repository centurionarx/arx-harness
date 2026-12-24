# Agent Note: Worker history calls carry the capability of their own request

Status: implemented

## Problem

The isolated project worker held one history capability, rebound it on every workspace-scoped request, and sent every broker call with the latest bound capability. Control refuses a capability whose lease is gone, and it deletes a lease when its request answers with a quiescent receipt. Each worker request flushes every session before it answers, and opening a session sends several workspace-scoped requests at once (blank session creation, history, command list, model list). A flush or deferred append of one request could therefore carry the capability of another request that had already answered: control refused it with 403, the worker request failed and the page's request answered 502. In the native identity fixture the resumed session was then unusable in its worker in about a quarter of cold opens: the seeded history did not render, or the session agent or the worker's LLM service was gone.

## Decision

Decided by the owner on 2026-11-17.

- `OwnedWorkerPersistence.runBound(capability, scope, work)` validates and binds the capability and runs `work` in an `AsyncLocalStorage` scope. `call()` uses the scope's capability and falls back to the latest bound capability outside any bound request, such as at worker mount or for an unscoped request.
- The [worker boundary](../../../../packages/host/isolated-project-runtime/src/worker-boundary.ts) runs every workspace-scoped request through `runBound`. Broker calls the request makes, the SSE loop of a stream request (it runs in the stream's `start`) and a turn that a prompt starts continue in that scope. Control keeps those leases valid while the request runs and, after a non-quiescent answer, until it cancels the operation.
- The session write-behind lets a request join a flush barrier that another request opened, and the barrier's writes carry the opener's capability. The same holds for a turn, a resume or a session initialization that waits for work of another request. `OwnedWorkerPersistence` keeps the bound capabilities whose lease it does not know to have ended. When control answers a call with 401, `call()` drops the capability that it carried and sends the call again under the most recently bound one that remains; a request that ended quiescent releases its capability. Control answers 401 also when the lease ended during the operation, so a cancellation that reaches an admitted append is not mistaken for a storage failure. Status 403 refuses the operation and not the lease, for example for a child session that control does not know; before that distinction, one such refusal discarded every live capability, and the next page reload ended the turn. The caller fails when no capability remains, or for any other refusal. A fork allocation is never repeated, because each one registers another session.
- Control can commit an append and still refuse its receipt: project-storage `append` revalidates the authority and checks cancellation after the commit, and the broker authorizes again after the job. The worker's cursor then stays behind the log, and every later flush of that session used to fail with a sequence mismatch until the worker reloaded it. The broker now appends through project-storage `executionAppend`, which skips leading events that the log already holds with the same content and appends only the rest, so the next flush, or the repeated call above, writes the batch without storing it twice; a held event that differs still fails on the provider's sequence check. The general `append` keeps refusing a held batch, as its existing callers and tests expect.
- [worker-boundary.host.spec.ts](../../../../packages/host/isolated-project-runtime/tests/worker-boundary.host.spec.ts) pauses an export's broker call while a later control request binds its capability and answers quiescent; the export answered 500 before the change and answers 200 after it. Another case sends a session's append under one released capability while a second one is still listed, and expects two refusals, a 200 answer and the stored event; a further case refuses one unknown session first and expects the same; [writer-handoff.spec.ts](../../../../packages/host/isolated-project-runtime/tests/writer-handoff.spec.ts) ends a lease during an append that control has committed, expects 401 and repeats the append under another lease. A further case lets control commit an append and then refuse it, and checks that the next flush stores the event exactly once (it failed with a sequence mismatch before the idempotent append); [broker-cancellation.spec.ts](../../../../packages/identity/project-storage/tests/broker-cancellation.spec.ts) covers the resend, the identical resend and a differing event at project-storage level.

## Alternatives considered

**Always use the most recently bound capability that is live.** The worker cannot observe when control releases a retained lease: the native test supervisor aborts a request's signal whenever its HTTP exchange closes, quiescent or not. The own capability therefore comes first, and the list is used only after a refusal.

**Repeat only the flush, in the worker boundary.** This was the first form of the decision. A turn also waits for a flush at each model request and tool call, and those waits are outside the boundary: closing the page whose event stream had opened the barrier ended the turn with an error.

**Hold the page's concurrent reads until the session opens.** In the native scenario the held reads then landed between the hydration and the deferred flush, and the first open failed more often.

**Let control accept a released capability from the same worker.** It weakens the lease rule that makes cancellation and revocation final.

**Give each request its own flush barrier.** The session write-behind owns the barrier and is shared persistence code outside this package.

**Send a call again after any failure.** A failed durable append must withhold its receipt (native-worker.spec.ts); a repetition would hide it. Only the end of the lease says nothing about the operation.

**Return the receipt of every committed append.** It would move project-storage's post-commit revalidation and cancellation checks out of the receipt path; the idempotent append keeps those refusals and recovers at the next write instead.

## Consequences

- Work of a cancelled read continues under another lease of the same worker, user and workspace. It gains no access: control checks that lease for every call. Control cannot attribute the call to the request that caused it.
- The session writer outlives the lease that recorded it, as the [writer continuity note](../bug-fix/2026-12-22-running-worker-keeps-its-session-writer.md) decides.
- When no other lease is live, deferred work such as a session title is refused, and a refused write stays queued for the next flush.
- The session writer is the lease of the session's last hydration or append. After a completed turn this can be a request lease that ended before a restart, and then the [restarted-worker writer handoff](../architecture/2026-11-09-restarted-worker-writer-handoff.md) is not needed; it is needed when a retained lease, such as a prompt's, made the last write. A native browser scenario that restarts after a completed turn does not prove the handoff; writer-handoff.spec.ts covers it.
