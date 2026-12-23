# Agent Note: Title reads reuse the result of an unchanged log

Status: implemented

## Problem

Each character typed after `@` in the Web composer calls [`listCandidates`](../../../../packages/context/session-reference/src/index.ts) with a new query. A non-empty query matches titles, and a title exists only as a `session/title` event in the session log, so every call read, decompressed, and validated the complete log of every stored session. Measured on Linux with JSONL logs of 289 KB (10 turns each), one query took about 270 ms with 50 stored sessions, 1.05 s with 200, and 2.7 s with 500. The cost repeated for each character, although the logs had not changed.

## Decision

[`SessionCorpus.projectMany`](../../../../packages/session-query/session-query/src/corpus.ts) lists persisted sessions through `listSnapshots`, which returns a revision for each log at about the cost of `list`. [`SessionQueryEngine`](../../../../packages/session-query/session-query/src/index.ts) keeps one in-memory map from session id to the last title observation and the revision listed before that log was read. `readTitleSnapshots` returns the kept observation when the listed revision is the same and reads the log otherwise.

- The revision is listed before the read. A log that changes between the two is stored under its earlier revision, so the next call reads it again. A stale title cannot be stored under a current revision.
- Disposing a live session drops its entry. While the last writes of a resumed session are pending, `listSnapshots` can still report the revision from before the resume; `inspect` waits for those writes, so the title is read again.
- Live sessions are folded from memory on every call and are never kept. Failed reads are not kept.
- A session absent from the listing is removed from the map, which bounds the map by the number of stored sessions. An entry holds a header and a title, never events.
- A cancelled batch keeps the titles it finished, so a query cancelled by the next character still shortens the following one.

With the same logs, a repeated query takes about 50 ms with 50 sessions, 180 ms with 200, and 430 ms with 500. The first title query of a process still reads every log.

## Alternatives considered

**Read titles from the projection cache.** `sessionProjectionCache.cachedSnapshot` returns a title without reading a log, but the cached value can be older than the log, and only the Web composition mounts the cache. The session-query service returns log-backed titles to every composition.

**Check each kept title with `readRevisionAt`.** It avoids the second listing on JSONL. The JSONL, SQLite, and isolated worker providers look up one revision directly, but the default implementation lists all sessions per call, so a third-party provider without an override would make one query quadratic in the number of sessions. On JSONL, probing 500 logs took about 150 to 180 ms, against about 265 ms for the listing.

**Return records and titles from one new method.** It would remove one of the two listings per query, about 265 ms with 500 sessions when measured alone, and would add a public method that only the reference search needs. The present cost does not justify it.

**Rewrite less of the projection cache file.** The [JSON storage backend](../../../../packages/storage/storage-json/README.md) rewrites the complete `session_projcache` file on each checkpoint. A checkpoint took a median of 3.6 ms with 50 sessions, 7.2 ms with 200, and 14.3 ms with 500 (2.3 MB file), including fsync, and it runs after a turn ends or on the configured write interval. The backend stays as it is; the domain can be routed to the SQLite backend if a deployment outgrows it.

## Consequences

Typing after `@` no longer reads unchanged logs. The model-facing session-query tools use the same method and gain the same reuse. The service holds one header and one title per stored session in memory after a full title query. Correctness depends on the `listSnapshots` contract that a changed log reports a changed revision.
