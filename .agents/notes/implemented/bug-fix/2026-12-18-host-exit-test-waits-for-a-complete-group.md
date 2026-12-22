# Agent Note: The host-exit test waits for a complete process group

Status: implemented

## Problem

`spawn.spec.ts` > "synchronous host-exit termination" > "force-kills the current process tree without waiting for the normal grace" timed out after 30 s on the macOS job "sandbox e2e (seatbelt, macos-latest)" in runs 46432313188 and 50189741279 ([issue #297](https://github.com/centurionarx/arx-harness/issues/297)). The test spawned `trap "" TERM; sleep 60` and called `terminateForHostExit()` at once, while the shell could still be forking `sleep`. `terminateForHostExit()` sends one `SIGKILL` to the process group. XNU's `pgrp_iterate` (`bsd/kern/kern_proc.c`) copies the group's member pids under the group lock, releases it, and then signals each copied pid; `proc_find` also skips a process that is still being created. A child forked during that delivery is therefore not signalled. The shell died, `sleep` kept the collected pipes open, and `done` waited for the 60 s pipe-drain grace. Linux aborts a fork when the parent has a fatal signal pending, so the race does not occur there.

## Decision

- The test backgrounds `sleep`, has the shell write the helper's pid after the fork returns, and calls `terminateForHostExit()` only after that file exists. The shell then sits in `wait` and forks nothing more, so the one `SIGKILL` reaches every member.
- The test also waits until the helper pid is gone, so it asserts that the descendant died and not only the direct child.
- The package README names the macOS fork race as a known limitation. It affects both single group `SIGKILL`s: host-exit finalization, and the `terminate()` escalation after the grace, whose survivor `waitForExit()` then waits on. This change does not alter product code; a product fix for the escalation is a separate decision.

## Alternatives considered

**Send `SIGKILL` to the group twice in `terminateForHostExit()`.** A second signal narrows the window but does not close it: a shell descheduled inside `fork` can link its child into the group after the second copy as well, and the test would stay intermittent.

**Raise the test timeout or shorten `graceMs`.** Either hides the surviving `sleep` instead of preventing the race, and a shorter grace no longer shows that host exit skips the normal grace.

## Consequences

- The test no longer covers a `terminateForHostExit()` call that lands during a fork; that case stays a documented limitation on macOS.
- The test waits up to 5 s for the helper pid file before it terminates the group.
