# Agent Note: Workspace execution snapshots read only the workspace's indexed logs

Status: implemented

## Problem

The isolated worker's `list` and `list-snapshots` broker operations call [`ProjectStorage.executionSnapshots`](../../../../packages/identity/project-storage/src/index.ts). It called `sessionPersistence.listSnapshots()` and then kept the sessions indexed in the requested workspace. The control always uses the JSONL provider, whose listing reads the header line of every log under the root. Every cold worker mount and every fork therefore read the logs of all sessions of all users and workspaces of the control. On the Windows CI job each log cost about 10 ms, and one call took about 2.8 s with about 300 sessions in the control.

`readRevision(id)` does not avoid the scan. The JSONL layout places a log under a project directory derived from the header's `cwd`, and the control gives every workspace its own `cwd`. A lookup by id alone checks every project directory, so per-session `readRevision` calls cost the number of workspace sessions times the number of workspaces in the control. A measurement on Linux with 300 single-session workspaces and one workspace of 300 sessions took 355 ms through `listSnapshots`, 34.5 s through per-session `readRevision`, and 13 ms through a bare `stat` of each known path, a lower bound for the shipped lookup, which adds four existence checks per session.

## Decision

- The Service Definition [`SessionPersistence`](../../../../packages/session/session-persistence/src/index.ts) has `readRevisionAt(meta, signal?)`. It returns the revision of the log at the location the persisted header selects, with the same value `readRevision` returns for that log. The default delegates to `readRevision`, so SQLite, the isolated worker provider and third-party providers keep their behavior.
- [`JsonlSessionPersistence`](../../../../packages/session/session-persistence-jsonl/src/index.ts) overrides it. It applies the legacy flat-layout check and the other-encoding check to the one project directory the header's `cwd` selects, then stats that log. These are the checks the id lookup applies to each project directory; both paths share one private `probeLog` helper and one `statRevision` helper. A log for the same id under another `cwd` returns `undefined`.
- `executionSnapshots` reads `readRevisionAt` for each session indexed in the requested workspace, with the row's session id, and no longer calls `listSnapshots`. Lazy logs, ownership checks, the order of the result and the final revalidation are unchanged.
- The change touches two files of the frozen GL4-04 baseline, `session-persistence/src/index.ts` and `session-persistence-jsonl/src/index.ts`, under a file-by-file exception for issue #245. The approved GL4-04 run record, which is kept outside this repository, lists `session-persistence-jsonl/src/index.ts` as the one session persistence file whose bytes differ from the calibration, through the [JSONL writer lease](2026-12-03-jsonl-session-writer-lease.md) fix; it does not list `session-persistence/src/index.ts`. The history of this repository begins after the calibration, so it cannot confirm either statement. None of the five benchmark operations reaches the added code: list uses `list()` and `ProjectStorage.list`, open uses `readRaw` and `ProjectStorage.read`, and append, read-file and write-file use the write and read paths, whose behavior the `findLog` refactor keeps. Because a criterion C run must load the calibration bytes of the baseline arm, a GL4-04 run measures a source revision before this change or needs newly approved hashes for both files.
- Evidence: [jsonl.spec.ts](../../../../packages/session/session-persistence-jsonl/tests/jsonl.spec.ts) shows that the override lists no project directory, matches `readRevision` before and after an append, returns `undefined` for another `cwd` and for an id with no log, and rejects a legacy flat artifact and the other encoding at the header location. [revision-bulk.spec.ts](../../../../packages/identity/project-storage/tests/revision-bulk.spec.ts) shows that `executionSnapshots` makes no global listing and observes only the rows indexed in the requested workspace. [persistence.spec.ts](../../../../packages/session/session-persistence/tests/persistence.spec.ts) covers the default.

## Alternatives considered

**Call `readRevision(id)` for each indexed session.** It needs no Service Definition change, but its JSONL cost grows with the number of workspaces in the control for every session, and the measurement above shows it 100 times slower than the global listing in a control with one large workspace.

**Compute the revision in project-storage from `locate(meta)` and `stat`.** The revision format is private to the JSONL provider, and the worker compares listed revisions with later `revision` broker results. A second copy of the format in another package would break that comparison when either copy changed.

**Cache an id-to-path map inside the JSONL provider.** It changes one frozen file instead of two, but the first listing after a control restart still scans every project directory once per session, and keeping the map current across processes that share one root adds invalidation state that the header lookup does not need.

**A JSONL-only method or a private capability instead of a Service Definition method.** Project storage receives the provider through the `sessionPersistence` service, and the method has a meaningful default for every other provider, in the same way `locate(meta)` does. A JSONL-only method would make project storage depend on one provider class; a private closure cannot cross the package boundary between the provider and project storage.

**Filter `listSnapshots` by workspace.** The persistence layer has no workspace concept; the filter would have to be a `cwd` list, which is a narrower form of the header lookup with the same Service Definition change.

## Consequences

- Listing a workspace costs four existence checks per indexed session of that workspace, plus one `stat` when the session's log exists, independent of the control's other sessions.
- A duplicate id under another `cwd` is not detected by the listing; `readRevision` and full reads, which scan every project directory, still reject it.
- A JSONL log that the index maps to one `cwd` but that exists only under another `cwd` is no longer listed. `executionSnapshot` already rejects such a log as a mapping mismatch.
- The listing no longer reads the log header, so an empty or non-header file at the expected path is listed with a revision. `executionRevision` already behaved this way, and `executionSnapshot` validates the complete header before it returns history. Inside the worker, session search inspects every changed listed snapshot not owned by a live session, so such a file fails the workspace's search with `SESSION_QUERY_PERSISTENCE_FAILED` instead of being skipped. Only tampering produces such a file, because log publication is atomic.
- A deleted or foreign session that is still indexed in the workspace costs four existence checks. When its log exists, it also costs one `stat` and the ownership check rejects it; otherwise the listing skips it without an ownership check.
- An index row whose stored `header.id` differs from its `session` column returns that header with the revision of the row id's log. The listing behaved this way before this change, and only a corrupt private index database produces such a row.
- The first JSONL call in a process still runs the one-time root encoding check over every project directory, as every JSONL read does.
