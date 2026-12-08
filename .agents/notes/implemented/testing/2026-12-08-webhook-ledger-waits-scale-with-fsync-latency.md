# Agent Note: Webhook ledger waits scale with fsync latency

Status: implemented

## Problem

The Windows native coverage lane failed [runtime.spec.ts](../../../../packages/webhook/webhook/tests/runtime.spec.ts) in the case that drains active and queued jobs on rule disposal: `expected 'processing' to be 'completed'` at the final `vi.waitFor`. That wait had no `timeout`, so it used Vitest's fixed one-second default, which the lane's `ARX_COVERAGE_TEST_TIMEOUT_MS` does not raise.

The runtime publishes a ledger status only after the domain write chain commits it, and the JSON backend commits each write as an atomic whole-file publish that fsyncs the temporary file and, on POSIX, the parent directory. Each wait for a status therefore covers one atomic publish. The failing case issues nine publishes and ran for 3.98 seconds on the runner, including the one-second wait that expired, which leaves at most 2.98 seconds, about 0.37 seconds on average, for the eight publishes before the last one, while the last one took more than one second. A preloaded library that delays every `fsync` and `fdatasync` by a fixed time reproduces the failure on Linux: with `ARX_COVERAGE_TEST_TIMEOUT_MS=30000` and 600 ms per fsync, which is 1.2 seconds per publish, three cases fail with the same assertion at the waits that cover one publish, and without the delay all eleven cases pass. The status reaches `completed` once the publish finishes, so the runtime has no race.

## Decision

Every wait in the spec that follows a ledger write goes through one `settled` helper whose deadline is half the case budget, which is `ARX_COVERAGE_TEST_TIMEOUT_MS` when the lane sets it and Vitest's 5-second default otherwise. A wait covers one publish, and ending before the case keeps the assertion diff in the failure report. This follows [one lane budget covers a case, its polling, and its hooks](2026-09-05-one-budget-covers-a-case-its-polling-and-its-hooks.md) and the [Agent Teams persistence waits](2026-12-07-agent-team-persistence-waits-scale-with-fsync-latency.md).

The waits on the service instance and on the callback counter stay at the default: neither follows a durable write.

## Alternatives considered

- **Raise only the failing wait.** The other four waits each follow one publish, so the same latency can exceed them; the injected delay failed the earlier wait in the reported case and one wait in each of two other cases.
- **Await the domain's `domain/changed` event instead of polling.** The event fires after the commit, but a test still needs a deadline for an event that never arrives, and the helper would grow a listener and a filter per status without changing what a failure reports.
- **Use `expect.poll`.** The lane sets its timeout to the whole case budget, so a poll that never settles loses to the case timer and the report drops the assertion diff.
- **Change the runtime.** Publishing a status before its write commits would break the ledger's durability contract; the measurement shows no defect to fix there.

## Consequences

With 1,000 ms injected into every fsync and the lane budget of 30 seconds, all twenty-one webhook cases pass and the drain case takes about 18 seconds. An idle Linux host runs each case in under 150 ms. A wait that never settles reports its assertion after half the case budget, 15 seconds on the coverage lanes.
