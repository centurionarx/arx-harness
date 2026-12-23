# Agent Note: A Windows writer lock tells a reused pid apart

Status: implemented

## Problem

The [dead writer lock owner decision](2026-11-30-dead-writer-lock-owner-is-taken-over.md) records a process start time only on Linux. On Windows, a contender judged the recorded owner by `process.kill(pid, 0)` alone, so a crashed owner whose pid another live process already held counted as live. Windows hands a released pid out again quickly. On the CI job "windows node 24 / native complete" (run 50160746738), `writer-lease.spec.ts` > "takes over the session log of a writer that died holding it" failed: the second writer, started after the first writer's `exit` event, got `FileLockHeldError` naming process 4328. Host, platform, and boot time are equal by construction there, and libuv answers `kill(pid, 0)` with `ESRCH` for a terminated process, so a live process held the dead writer's pid ([issue #295](https://github.com/centurionarx/arx-harness/issues/295)).

## Decision

- The lock record gains `windowsStart`: the owner's creation time from `GetProcessTimes`, as a decimal count of 100-nanosecond intervals since 1601, read through `processStartWin32` in [`win32.ts`](../../../../packages/util/atomic-write/src/win32.ts) with `PROCESS_QUERY_LIMITED_INFORMATION`. A pid and its creation time name one process for the life of the system.
- The field is null outside Windows and when the owner cannot read its own creation time. A record without the field, as from release 1.0.139 and earlier, parses as null, so a mixed-version directory keeps its current behavior instead of turning every record unjudgeable. A non-string, non-null value makes the record unparsable.
- When `kill(pid, 0)` finds a process at the recorded pid, a Windows contender reads that process's creation time and counts the owner gone only when both times are known and differ. An unknown time on either side keeps the owner live.
- A Windows contender also reads the creation time when `kill(pid, 0)` fails with `EPERM`. libuv opens the process with terminate and full query rights for that check, which a SYSTEM-owned or protected process at the reused pid denies; an administrator contender, as on the CI runner, can still open such a process with limited query rights, while a standard user usually cannot, and the lock then stays held. The CI log does not show which case occurred. Outside Windows, `EPERM` still counts as live.
- Evidence:
  - [atomic-write.spec.ts](../../../../packages/util/atomic-write/tests/atomic-write.spec.ts), with a simulated Windows platform and injected creation times on every lane: the record carries the field only on Windows; a different creation time at a live pid is taken over; the same time, a null or missing recorded time, and an unreadable current time are kept; with `kill` failing with `EPERM`, another creation time is taken over and the same, a null, or an unreadable time is kept; with `kill` failing with any other code, the lock is kept whatever the creation time; a non-string field is unparsable.
  - [win32.spec.ts](../../../../packages/util/atomic-write/tests/win32.spec.ts), with mocked bindings: the query rights, the handle close, and the unknown answers when the process cannot be opened or queried.
  - [win32-native.spec.ts](../../../../packages/util/atomic-write/tests/win32-native.spec.ts), on Windows only: real creation times are stable per process and differ between two processes, and a real lock record with another creation time is taken over while the process's own record is kept. The System process (pid 4) fails `kill(pid, 0)` with `EPERM`; an administrator, as on the CI runner, can still read its creation time, so a record at that pid with another time is taken over and one with the same time is kept.

## Alternatives considered

**Reuse the Linux `start` field.** Both values tell a reused pid apart, but they use different clocks and comparison rules (Linux counts a later start; Windows counts any difference), and `LinuxIdentity` documents its fields as null outside Linux. A separate field keeps each platform's rule next to its own value.

**Wait in the test until the pid disappears.** The test would pass, but the product defect stays: any crashed Windows writer whose pid is reused would need an operator.

## Consequences

- Every lock and takeover guard record grows by one field. On Windows, writing a record opens the process's own handle once more to read its creation time, so `withFileLock` and `acquireFileLease` now load the koffi bindings there; bindings that cannot load fail the acquisition instead of writing a record no contender could judge.
- A Windows contender that finds a live process at the recorded pid opens that process once with limited query rights. A process that denies even limited query rights keeps a dead owner's lock live until it exits, as before this change.
- A Windows lock left by release 1.0.139 or earlier still counts as live while another process holds its pid; the first lock taken by a newer release carries the field.
- macOS still records no start time, so the reused-pid case there still needs the operator.
