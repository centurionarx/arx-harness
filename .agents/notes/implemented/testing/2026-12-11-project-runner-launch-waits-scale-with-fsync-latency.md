# Agent Note: Project runner launch waits scale with fsync latency

Status: implemented

## Problem

The Windows native coverage lane failed [runner.spec.ts](../../../../packages/project/project-runner/tests/runner.spec.ts) in the case that prevents duplicate drivers: `expected "vi.fn()" to be called 1 times, but got 0 times` at the `vi.waitFor` that waits for the first child launch. That wait had no `timeout`, so it used Vitest's fixed one-second default, which the lane's `ARX_COVERAGE_TEST_TIMEOUT_MS` does not raise. After the case failed, disposing its context interrupted the pending execution, which then rejected with `Workflow interrupted and its uncertainty could not be committed` because the context's services were already gone; Vitest reported that rejection as unhandled.

`ProjectRunner` launches a child only after `claimWorkflowStep` commits, and it records the child session through `attachWorkflowStepSession` in a second commit. The JSON storage backend commits each write as an atomic whole-file publish that fsyncs the temporary file and, on POSIX, the parent directory, so each publish costs two fsyncs on Linux. A preloaded library that delays every `fsync` and `fdatasync` by a fixed time measures the interval from `execute` to the first `start` call on Linux: 3 to 5 ms without a delay, and 304 to 312 ms, 505 to 508 ms and 805 to 808 ms at 150, 250 and 400 ms per fsync, which is exactly one publish. Three waits in the spec follow durable commits: the two that wait for the first launch cover one publish, and the one that waits for the attached child session covers two. With `ARX_COVERAGE_TEST_TIMEOUT_MS=30000`, the session wait fails from 250 ms per fsync and all three fail at 600 ms per fsync, with the assertion the runner reported, the unhandled `Workflow interrupted` rejection, and, in the contender case, an `afterEach` hook that times out because the first child never settles. The child launches once the claim commits and the final run state matches every assertion, so the runner has no race.

## Decision

The three waits that follow a durable commit go through one `settled` helper whose deadline is half the case budget, which is `ARX_COVERAGE_TEST_TIMEOUT_MS` when the lane sets it and Vitest's 5-second default otherwise. Ending before the case keeps the assertion diff in the failure report. In the concurrent-driver case, the wait runs inside the `try` whose `finally` completes the first child, so an expired wait reports its own failure without a hook timeout from a child that never finishes. This follows [one lane budget covers a case, its polling, and its hooks](2026-09-05-one-budget-covers-a-case-its-polling-and-its-hooks.md), the [Agent Teams persistence waits](2026-12-07-agent-team-persistence-waits-scale-with-fsync-latency.md) and the [webhook ledger waits](2026-12-08-webhook-ledger-waits-scale-with-fsync-latency.md).

## Alternatives considered

- **Raise only the failing wait.** The other two waits follow the same claim commit, and the session wait follows one more; the injected delay failed all three.
- **Use `expect.poll`.** The lane sets its timeout to the whole case budget, so a poll that never settles loses to the case timer and the report drops the assertion diff.
- **Change the runner.** Launching a child before its claim commits would break the rule that a child exists only for a durably claimed step; the measurement shows no defect to fix there.
- **Move the helper to shared test support.** The webhook and Agent Teams specs keep their own copies with different budgets, and a shared module would need its own package and a dependency from each spec; three short copies cost less than that wiring.

## Consequences

With `ARX_COVERAGE_TEST_TIMEOUT_MS=30000`, the three cases pass at 600 and 1,000 ms injected into every fsync, and the whole file passes at 600 ms. An idle Linux host runs the file in under one second. A wait that never settles reports its assertion after half the case budget, 15 seconds on the coverage lanes and 2.5 seconds locally.
