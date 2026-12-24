# Agent Note: `run_code` programs run under the shell's sandbox barrier

Status: implemented

## Problem

Code Mode runs a model-written program on a worker thread of the harness process. The program reaches Node's API directly, so in a `read-only` or `workspace-write` session it could write any file of the user, while the same write through `bash` was denied by the kernel. The [Code Mode note](../feature/2026-06-15-code-mode.md#trust-posture) states that a program has the authority of the bash tool; the file policy did not hold for it.

## Decision

`WorkerThreadCodeRuntime` applies the rule of [workflow scripts](2026-12-22-workflow-scripts-run-under-the-shell-barrier.md): the session's file policy decides between a thread and a `ConfinedWorker`, and a confined policy without a usable barrier fails the run. `CodeRunRequest.session` carries the session, because the policy is per session and the runtime serves all sessions of a deployment.

The runtime needs three things from the confined process that the workflow engine does not, and `ConfinedWorker` offers them as required fields:

- `resourceLimits` is the heap limit of the worker inside the child.
- `captureOutput` returns the worker's stdout and stderr as frames, for writes that bypass the patched stream slots.
- `busyReportMs` makes the child report the worker's event-loop busy time, which `computeMs` limits.

A program can start another one with `stdio: 'inherit'`, which then writes to the stdout that carries the protocol. With one line per message, a child that printed while a message of 200 KB crossed damaged that message in 8 of 8 runs. The relay therefore splits each message into lines of at most 2 KiB and writes them one at a time. The system does not interleave a write of that size with others on Linux, macOS, or Windows, and each line carries its length, so a damaged one is detected. Short lines share a write: with one write per line and a queue that shifted its array, a program that logged 100,000 lines took 51 seconds instead of 0.7. The relay ends a worker whose unwritten messages exceed 256 MiB; they are outside the heap, so without this limit one program grew the relay to 5.9 GB in 11 seconds.

The runtime now bounds unanswered binding calls, in both places. A program that started calls in a loop used 2.8 GB of the harness in 49 seconds. The queue of Code Mode is also emptied at once when a run ends; removing 200,000 entries one by one took 56 seconds.

## Alternatives considered

**Measure CPU time from the harness instead of trusting the child's report.** It needs a separate implementation per platform. A program that stops the reports gains only time up to `maxWallMs`, which the harness measures itself.

**Keep the 64 MiB outer-output limit as the message limit.** `JSON.parse` of a hostile message of that size blocks the harness for many seconds. 16 MiB is far above what a program returns to a model, and `maxMessageBytes` raises it.

**A separate file descriptor for the protocol.** The Windows runner passes only the three standard handles.

**Confine under full access too, for one code path.** Full access means that the user permits every write; a second process would add start time and change relative paths without a benefit.

## Consequences

- In a confined session, relative paths start at the workspace. In a thread they start at the harness's own directory, which was also wrong when the two differed.
- Programs that a confined run leaves in its process group stop with it.
- A completion, log entry, or binding argument over 16 MiB fails a confined run.
- Bindings still run in the harness process, with their own permission checks.
- On Windows, a confined Node process cannot give its own children piped stdio; `stdio: 'inherit'` and `'ignore'` work.

## Verification

`runtime.spec.ts` runs the whole behavior suite in both places. `confinement.spec.ts` attacks the real barrier: writes outside the workspace, over an existing file, and through a started program. `sandbox.yml` runs it on bubblewrap, Landlock, and Seatbelt and fails on a skip; the native Windows job runs it with the unit suite. A keyless snapshot records the refusal that the model reads.
