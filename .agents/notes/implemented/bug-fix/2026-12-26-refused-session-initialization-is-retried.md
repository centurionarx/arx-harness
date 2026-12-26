# Agent Note: a refused session initialization is retried

Status: implemented

## Problem

The [`PersistenceCoordinator`](../../../../packages/session/session-persistence/src/coordinator.ts) initializes each live session once: it looks for a stored log, then stores the seed of a new session or the unstored events of a resumed one. It kept the promise of that attempt, and every later flush and background write waited for it. When storage refused the attempt, for example on a full disk, the kept rejection was returned for the rest of the session's life. The checkpoint policy flushes before each model request, so every later turn failed with the first error, and nothing was stored, even after storage worked again. Only a restart of the process that owns the session cleared it, and the events in memory were lost.

The JSONL backend had the same defect one layer down. Before its first operation it scans the root for logs in the other encoding, and it kept the promise of that scan. When the scan failed, every operation of every session returned that error until the backend restarted.

A refused write after initialization did not have this problem: the write controller keeps the batch and the next write or flush retries it.

## Decision

- The coordinator keeps the initialization operation beside its promise and clears the promise when the operation rejects. The next flush, background write, retirement, or backend teardown starts it again; callers that arrive while an attempt runs join it.
- A second attempt continues where the first one stopped. When the first attempt bound the id to the session and storage then refused the seed, the second appends the seed events after the stored cursor. An earlier refusal repeats the complete check, so an id collision, a different working directory, or an unsupported log rejects again and the stored log stays unchanged.
- Backend teardown also retries the disposed sessions whose final flush failed. Such a retry must not store its own log under the id of a live session that has stored nothing yet, because the live session would then collide with that log after a hot reload. Teardown therefore flushes the live sessions first, and a session reclaims an unused id only when the session that holds it is no longer live.
- The JSONL backend clears the promise of a failed root scan, so the next operation scans again. A successful scan still runs once per backend.
- The failed flush still rejects with the storage error. The coordinator does not retry on its own timer.
- `SessionWriteBehind.cancelAutomaticWait()` now pauses automatic writes. A flush whose initialization is refused leaves events in the queue without a timer; without the pause, a later event found a queue that was not empty and started no batching window, so only another flush could store it.

## Alternatives considered

**Retry inside the failed flush.** The caller would wait an unbounded time for storage that may stay unavailable. The write controller already reports the failure and leaves the retry to the next write or flush.

**Retry only storage errors and keep collisions.** The coordinator would need to classify the errors of every backend, including third-party ones. Repeating the check costs one storage read per flush or background write of a session that cannot be stored, and it gives the current answer.

**Dispose and recreate the session.** Its events exist only in memory at that point, so this loses what the retry stores.

## Consequences

- A session whose first operation was refused continues in the same process, with a complete log, once the backend accepts the operation.
- The backends still keep some refusals themselves, and the retry then receives the same error until the backend restarts. The JSONL backend refuses to publish a log again after a failed directory sync, and refuses to append after a failed write that it could not roll back ([limitation](../../../../packages/session/session-persistence-jsonl/README.md#known-limitations-and-deferred-work)); the SQLite backend keeps the result of its first database open ([limitation](../../../../packages/session/session-persistence-sqlite/README.md#known-limitations-and-deferred-work)).
- A session with an id collision reads storage at each flush and background write instead of returning the first error.
- [persistence.spec.ts](../../../../packages/session/session-persistence/tests/persistence.spec.ts) covers a refused probe, a refused seed, a refused resume, a background retry, a live successor of a disposed session, and a repeated collision. [jsonl.spec.ts](../../../../packages/session/session-persistence-jsonl/tests/jsonl.spec.ts) covers a root that becomes readable again. The [`refused-session-storage` scenario](../../../../examples/acp-agent/tests/snapshots/refused-session-storage/input.json) runs the assembled ACP app: the first turn fails with the storage error, and the second completes and stores both turns.
