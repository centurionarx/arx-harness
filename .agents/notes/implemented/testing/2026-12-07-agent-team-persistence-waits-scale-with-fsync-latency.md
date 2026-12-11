# Agent Note: Agent Teams persistence waits scale with fsync latency

Status: implemented

## Problem

The Windows native coverage lane failed [persistence.spec.ts](../../../../packages/experimental/agent-team/tests/persistence.spec.ts) in two ways while its cases had a 40-second floor.

The SQLite case that reconciles a persisted child ran for 55.5 seconds and ended at the 40-second budget. The spec opened SQLite with `journalMode: 'delete'` under the provider's fixed `synchronous=FULL`, which costs several fsyncs per commit. On Linux that case issues 92 fsyncs and the busiest case issues 128. A preloaded library that delays every `fsync` and `fdatasync` by a fixed time shows that each case runs its fsyncs serially: at 150 ms per fsync the two cases took 14.5 and 20.1 seconds, and at 600 ms the reconcile case took 55.8 seconds, the duration the runner reported. The runner therefore spent about 0.6 seconds per fsync, and no fixed floor that ignores the fsync count stays sufficient.

In the same run, the JSONL case that replays queued mail failed with `expected [ { …(6) } ] to deeply equal []`. The pending entry was the `wakeup` message the test had just sent, not an unexpected wake. A cold-resumed target records the message, and the Team service then acknowledges it asynchronously: it flushes the target Session and then appends and flushes `team/message/delivered` on the Lead. The test waited for that acknowledgement with `vi.waitFor` and no `timeout`, which is Vitest's fixed one-second default. Two fsyncs at 0.6 seconds exceed it. The same 600 ms delay reproduces the identical assertion on Linux. Other waits in the spec named a fixed 5-second literal, which the lane budget does not raise either.

With 600 ms injected into every fsync before the change, under the rollback journal and the fixed one-second poll, five of the twelve cases fail, four SQLite cases between 43 and 77 seconds among them, with both errors the runner reported.

## Decision

The SQLite backend uses the provider's default `journalMode: 'wal'`. The spec tests Team recovery, not the rollback journal, and WAL commits with fewer fsyncs: the reconcile case drops from 92 to 38 and the busiest case from 128 to 47. At 0.6 seconds per fsync the busiest case takes about 28 seconds. The floor is 60 seconds, about twice that projection, because the rate comes from one observed runner; its comment records the count, the rate, and the projection.

Every poll in the spec goes through one `settled` helper whose deadline is counted from the case start and ends a tenth of the case budget early; the budget is the larger of `ARX_COVERAGE_TEST_TIMEOUT_MS` and the floor. A deadline before the case's keeps the assertion diff in the failure report however much of the budget earlier steps used, which a fixed half of the budget did not guarantee for a wait late in a slow case. An invalid `ARX_COVERAGE_TEST_TIMEOUT_MS` fails the spec on import. This follows [one lane budget covers a case, its polling, and its hooks](2026-09-05-one-budget-covers-a-case-its-polling-and-its-hooks.md): each awaited state follows durable writes, so its wait scales with the same fsync latency as the case.

## Alternatives considered

- **Raise the floor for the rollback journal.** At 0.6 seconds per fsync the busiest case needs about 77 seconds, and the next slower runner needs more. The cost would grow with every durable write a future case adds, while the journal mode is not what the spec verifies.
- **Raise only the failing `vi.waitFor` deadline.** Fixes the observed JSONL assertion but leaves the other one-second and 5-second polls at literals that the same latency can exceed.
- **Retry the case.** Hides the deadline error instead of matching the budget to the measured cost; [deterministic and stress testing](2026-06-11-deterministic-and-stress-testing.md) treats a flake as a bug to fix, never a retry.

## Consequences

With 600 ms injected into every fsync, all twelve cases pass and the slowest takes about 28 seconds. An idle Linux host runs each case in under a second.

A poll that never settles reports its assertion diff at nine tenths of the case budget counted from the case start, 54 seconds on a lane that does not raise it. Team recovery is exercised only under WAL; [the provider's spec](../../../../packages/session/session-persistence-sqlite/tests/sqlite.spec.ts) opens every journal mode but checks only the selected pragma.
