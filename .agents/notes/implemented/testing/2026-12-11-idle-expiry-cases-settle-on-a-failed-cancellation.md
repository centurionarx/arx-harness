# Agent Note: Idle-expiry cases settle on a failed cancellation

Status: implemented

## Problem

The `windows node 24 / native complete` lane failed [idle-native-worker.host.spec.ts](../../../../packages/host/isolated-project-runtime/tests/idle-native-worker.host.spec.ts) in `quiesces a quiet expired SID without a frame or new request and preserves another login of that USER` with `Test timed out in 30000ms`, on a pull request that changes only `project-runner` tests ([issue #268](https://github.com/centurionarx/arx-harness/issues/268)). The case ran 54.1 s, against 9.1 s, 7.2 s and 6.7 s in the native Windows jobs 149793948441, 149780647649 and 149779095984. The runner was slow: in job 150058436505 the file took 164.2 s against 99.1 s in job 149793948441, and `protocol-lifecycle.spec.ts` took 98.2 s against 31.1 s. A slower runner alone does not explain the duration: a case that ends at its 30 s budget spent the time waiting for an event. The job log does not show which wait it was.

The failed case and the cases `rejects a same-USER reply retained after real authorization when the originating quiet SID expires` and `shares a real USER deletion barrier when the quiet SID expires before its retained cancellation receipt returns` observe through a `fetch` spy that the runtime cancelled the expiring SID's worker operation. The spy resolved the test's wait only after a 200 receipt with `quiescent: true`, and it checked the status and receipt with `expect` inside the spy. Any other outcome of a sent cancellation request left the wait pending: the runtime's cancellation request timing out after `cancellationTimeoutMs`, a refused or failed request, or a failed `expect`, which threw into the runtime's `cancel` and was converted to `RUNTIME_QUIESCENCE` there instead of failing the case. The case then waited for its budget, and its teardown disposed the abandoned state. The case also has `await toolEntered`, a wait without a failure path, and it depends on the identity expiry timer, which is not awaited, to start the cancellation; no injected delay in the measurement below stalled either.

## Measurement

Each step of the failed case was timed on an idle 4-core Linux host and beside 9 to 12 busy processes, with `ARX_COVERAGE_TEST_TIMEOUT_MS=30000`, which makes `FIXTURE_EXCHANGE_TIMEOUT_MS`, and with it the storage harness's `cancellationTimeoutMs` and the worker's broker `requestTimeoutMs`, 15 s. The case body took 0.5 to 2.2 s; the rest of its 3.6 to 13.6 s was setup and teardown. The cancellation receipt arrived 20 to 45 ms after the clock reached the idle deadline, and a worker Context disposal took at most 68 ms.

Injected delays, one at a time, each slowed the case without failing it: 400 ms after every identity journal append, 1 s before every broker request at control, 3 s before the worker carrier handled `session.prompt`, and 3 s before the worker stop disposed its Context. A 16 s delay before that disposal, which keeps the cancellation receipt past the 15 s `cancellationTimeoutMs`, reproduced the failure: `Test timed out in 30000ms` after 49.0 s in total.

The clock jump to 250 ms before the expiring SID's idle deadline also passes the idle deadline of the harness's `MASTER_ADMIN` session, about 2 s earlier, so the identity expiry sweep runs once for that session and again for the expiring SID. The second sweep follows the first within milliseconds, so this ordering does not delay the receipt measurably.

## Decision

`firstCancellation(matches, options)` in the spec installs the `fetch` spy and settles with the first selected cancellation's outcome: its status, receipt and duration, where a body that cannot be read or is not JSON is recorded as `{ unreadable }`, or the error the request raised and its duration. The three cases assert that outcome is a 200 receipt with `quiescent: true`, so a failed cancellation fails the case at that assertion with the error and the elapsed time. The deletion barrier case passes `hold`, which delays every selected receipt with a 2xx status until the case releases it. Before this change, a 200 receipt without `quiescent: true` failed inside the spy. Now that receipt is held, the case fails at the receipt assertion, and `afterEach` releases the receipt. The retained-reply case passes `observe` to count `/api/respond` requests in the same spy. With the 16 s injected disposal delay, the three cases fail at the receipt assertion with `TimeoutError` after 15,001 ms, and without it the file passes.

The change does not establish what stalled on the failed Windows runner. A cancellation that missed its 15 s deadline reproduces the duration, but the job log does not show that the cancellation failed, and a stall in `await toolEntered` or in the expiry timer would produce the same timeout. If the cancellation fails, the next occurrence reports its error and duration; if the case still ends at its 30 s budget without that report, the stall is in another step.

## Alternatives considered

- **Raise the case budget or `cancellationTimeoutMs`.** Neither explains the missing receipt, and the case would still wait until the larger budget if the receipt never arrived.
- **Wrap each wait in `vi.waitFor` with a deadline.** A deadline on the test side reports that the wait ended, not how the cancellation failed; the spy already sees the request's own outcome.
- **Bound `await toolEntered`.** The turn has no failure event that the case can observe without another spy, and no measurement or injected delay left the tool unentered; it is unchanged.

## Consequences

A failure of a sent cancellation request in these three cases ends the case at most about 15 s after the deadline step instead of at the 30 s budget, and the failure names the cancellation: a timed-out request takes the 15 s `cancellationTimeoutMs`, and a refused request or an unreadable receipt settles within milliseconds. A cancellation that fails before its request is sent, such as a credential resolution failure, still leaves the case waiting until its budget. A cancellation whose headers the matcher does not select still passes through unobserved, as before. The cases no longer assert a receipt count; a settled successful outcome implies at least one receipt.

## Related

[AUTH specs order their steps by observed state, not by elapsed time](2026-11-24-auth-specs-order-steps-by-state.md) introduced the frozen clock these cases use and the injected-delay method used here. [One lane budget covers a case, its polling and its hooks](2026-09-05-one-budget-covers-a-case-its-polling-and-its-hooks.md) owns `FIXTURE_EXCHANGE_TIMEOUT_MS`.
