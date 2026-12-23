# Agent Note: Workflow scripts run under the shell's sandbox barrier

Status: implemented

## Problem

The `workflow` and `ralph` tools execute JavaScript in a `node:vm` context on a worker thread of the harness process. The vm context is not a security boundary: `globalThis.constructor.constructor('return process')()` returns the worker's `process`. In a session whose file policy was `read-only` or `workspace-write`, a script written by the model could therefore write any file of the user, directly or through a program it started, while the same write through `bash` was denied by the kernel. The file policy that the user selected did not cover these two tools.

## Decision

The engine resolves the parent session's file policy from `ctx.sandboxPolicy` once, in `start()`.

- `read-only` and `workspace-write`: the worker runs inside a child Node process that `ctx.sandbox.confine()` wraps, with the same policy and provider as the session's shell. No approval is added.
- `danger-full-access`, or a composition without `ctx.sandboxPolicy`: a worker thread of the harness process, as before.
- A confined policy without a usable barrier refuses the run. `start()` throws `SANDBOX_UNAVAILABLE`, or the run settles as `error` with that message when the runner exits before the child answers. There is no fallback to a thread.

`ConfinedWorker` in `arx-sandbox` owns the child. It offers the `Worker` members the engine uses, so the engine has one code path after the worker exists. The child's main thread runs a small relay that starts the engine's unchanged worker entry and copies messages between it and JSON lines on stdin and stdout.

The host no longer trusts worker messages. A script that leaves its vm context can post any value, so `parseWorkerMessage` validates every message, and the host repeats the limits that the worker-side runtime enforces: total children, concurrent children, unused call ids, one `ready`, one start event per published child, and no reuse of a sequence number. Reports that arrive after the result reach no listener. An end event contributes only its outcome; the identity comes from the recorded start. Anything else ends the run as `error`.

### Transport

- The Windows runner passes only the three standard handles to its child, so an extra pipe or Node's IPC channel is not available there. Stdin and stdout carry the protocol on every platform. `sandbox-windows-acl/tests/runner.spec.ts` holds a confined Node process open with both streams in use.
- The relay sends frames with `process.stdout.write` and exits in a write callback. A synchronous `writeSync` on the child's stdout wrote only part of a 2 MB message on Linux.
- JSON permits U+2028 and U+2029 inside strings, and `node:readline` ends a line at both, so the host escapes them.
- Each frame starts with a newline, because a program that inherits the child's stdout can leave a partial line. A frame crosses as lines of at most 2 KiB, which the system does not interleave with that program's output ([measurement](2026-12-23-run-code-runs-under-the-shell-barrier.md)). A damaged line ends the run as `error` instead of leaving it waiting for a lost message.
- The confined process can write to the shared stdout without the relay, stop the relay, or both. The host therefore parses only lines that start as a frame, waits after each chunk for the time that the chunk took, copies an incomplete line into one buffer, stops a child that leaves messages of 256 MiB unread, and contains every exception of a message listener. Before these rules, one crafted line ended the harness process, and a flood of empty lines blocked its event loop for 10 seconds.
- `maxMessageBytes` defaults to 4 MiB, because `JSON.parse` blocks the event loop: one 64 MiB line of empty objects took 26 seconds. A continuous flood of 4 MiB messages delays the loop by up to 0.4 seconds each and leaves it free for the same time after each one.

### What the barrier does not do

The barrier is the shell's. It governs file writes. It does not prevent reads, network access, or the start of programs, and it is partial on Windows and on older Landlock versions. The user guide states this.

### Cost

One process per confined run. On a 4-core Linux host with Node 22, median time from start to a trivial result over 25 runs was 79 ms for the thread, 128 to 133 ms under bubblewrap, and 122 to 124 ms under Landlock.

## Alternatives considered

**Node's permission model (`--permission`) instead of an OS barrier.** It binds one process and does not constrain the programs that the script starts.

**Approval before each workflow.** An approval describes the script to a person but does not limit it, and long orchestration would stop for each one.

**The engine runtime directly on the child's main thread, without a worker inside it.** The relay could not stop a script that never yields or read stdin while it runs, and the engine would have two entries.

**`v8.deserialize` framing.** It would preserve `-0` and non-JSON types, but it parses bytes from an untrusted process with an interface that Node documents as unsafe for untrusted data.

## Consequences

- `args`, child results, and the script's value cross as JSON. The engine already required plain JSON data there; `-0` becomes `0`.
- Programs that a script leaves running stop with the run when they are in its process group. One that starts its own session survives under Landlock and Seatbelt, still confined, as it does after a `bash` command.
- A script value over `maxMessageBytes` ends the run as `error`.
- A session under `danger-full-access` keeps the earlier authority of a script, which is that of the harness process.

## Verification

`packages/workflow/workflow-worker-thread/tests/confinement.spec.ts` runs a script that leaves its vm context and writes outside the workspace, over an existing file, and through a started program, then checks the disk. It uses the real provider. `sandbox.yml` runs it on bubblewrap, Landlock, and Seatbelt and fails on a skip; the native Windows job runs it with the unit suite. `apps/cli/tests/workflow-confinement.snapshot.ts` shows that the engine of each shipped preset reaches the policy of the base bundle.
