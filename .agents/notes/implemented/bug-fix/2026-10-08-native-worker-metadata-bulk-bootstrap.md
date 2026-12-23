# Agent Note: Native worker metadata is read in one authorized bulk operation

Status: implemented

## Problem

An isolated worker lists a source revision for every materialized session. Resolving each revision through the control provider's global metadata list makes bootstrap work grow with both the workspace size and the total store size. A two-user fixture with one thousand logs each reached the five-second dispatch deadline before publishing the native session. Cancellation also exposed a later flush attempt after the worker services had been disposed.

## Decision

[`SessionPersistence.readRevision(id, signal?)`](../../../../packages/session/session-persistence/src/index.ts) is a non-mutating source observation. Its metadata-list fallback keeps third-party providers compatible; the first-party JSONL, SQLite and worker overrides delegate to their physical revision functions. Hydration keeps the complete snapshot read and the source revision checks on both sides of it.

The private worker-history `list-snapshots` operation answers one broker request with every session of the requested workspace, filtered through current workspace and session ownership and indexed membership. [`ProjectStorage.executionSnapshots`](../../../../packages/identity/project-storage/src/index.ts) reads each revision at the location the indexed header selects, as [the header-located listing](2026-12-14-workspace-snapshots-read-only-indexed-logs.md) decides; that note replaced the original single global scan. Each result carries the provider's source-qualified revision. The [worker persistence provider](../../../../packages/host/isolated-project-runtime/src/worker-persistence.ts) maps the receipt to its headers and snapshots. The index contributes membership candidates and original registered metadata; it cannot issue revisions or authorize a caller.

## Alternatives considered

**Increase the dispatch deadline.** It conceals avoidable repeated work and changes an existing acceptance constraint.

**Cache revisions in the index.** The cached value loses physical source identity and freshness.

**Read only an event prefix during resume.** It weakens complete-log validation.

## Consequences

- Workspace metadata costs work in proportion to the sessions indexed in that workspace, with a current ownership check for each candidate, and does not depend on the other sessions of the control.
- `readRevision(id)` on JSONL still traverses the configured project directories.
- A metadata observation does not replace full-log integrity checks or production worker isolation.
- The two-user, two-thousand-session workload exists only in the [owned-project-storage benchmark](../../../../examples/owned-project-storage/README.md#performance-fixture), which an operator runs by hand. No CI job runs it, and the run that its README records predates the header-located listing. [revision-bulk.spec.ts](../../../../packages/identity/project-storage/tests/revision-bulk.spec.ts) pins the bounded read counts, ownership filtering and revision changes with small fixtures.
- The benchmark's overall gate fails on the append, read-file and write-file p95 ratios. That result is independent of the metadata listing, and this note does not change it.
- The `FSLocal` provider synchronizes a staged file but not its containing directory, so crash-durable publication of a file name in a worker volume is not established. [`atomic-write`](../../../../packages/util/atomic-write/README.md#known-limitations-and-deferred-work) synchronizes the directory where the platform supports it, with the limits that its README lists.
