# Agent Note: Spill failures keep the command running

Status: implemented

## Problem

A collect-mode stream with a spill cap copies the full stream to a spill file once it outgrows its in-memory tail. [`OutputCollector`](../../../../packages/subprocess/subprocess-local/src/spawn.ts) opened and wrote that file with `openSync` and `writeSync` inside the stream's `'data'` listener, without containment. A throw there escapes as an uncaught exception and terminates the host process, taking every session with it.

The default spill directory made the failure persistent. The provider created its private `arx-subprocess-*` directory once per process and cached the path, so after a temp cleaner removed it, every later command whose output outgrew the cap crashed the host. A full disk or any other write error had the same effect on the command that hit it.

## Decision

- `OutputCollector` contains a failed spill open or write and discards the spill the way it discards one that outgrows its cap: it closes and unlinks the partial file, stops spilling that stream, and keeps the in-memory tail. The command keeps running, its outcome is unchanged, and its reads report no `spillPath`, so the bash tool shows `[output truncated; full output: (unavailable)]`.
- The default spill directory is created again at spawn when it no longer exists, so one removal costs at most the commands that were already running when it happened.
- A test-supplied `spillDir` is used as given and never created.
- Failure reporting beyond the missing spill path stays out of this change.
- Evidence:
  - [spawn.spec.ts](../../../../packages/subprocess/subprocess-local/tests/spawn.spec.ts) covers a missing spill directory for a real process and for the collector, a write that fails after the file exists, and a removed default directory; on the earlier source each one throws or reaches the test runner as an unhandled error.
  - The keyless `lost-spill-directory` scenario in [headless-agent](../../../../examples/headless-agent/tests/headless.snapshot.ts) runs a bash command that removes the host's spill directory under a private `TMPDIR` and then outgrows the output cap; the earlier source crashes that host with `ENOENT`, and the snapshot pins the tail and the unavailable marker.

## Alternatives considered

**Fail the command that hit the spill error.** Stopping a running command because its full-output copy cannot be written interrupts work that may already have changed external state, and the command's own exit facts stay valid. The spill is a recovery copy; the existing failed-close path already withholds the path and keeps the tail, so the open and write failures take the same path.

**Retry the open in a fresh directory inside the failing collector.** It would save the head of the command that observed the removal, but it moves directory ownership into the collector for a case the next spawn already repairs.

**Report the reason through a new `CollectedOutput` field.** It changes the subprocess Service Definition and every Consumer that renders output; the missing path already tells the model the full output is unavailable.

## Consequences

- A removed spill directory, a full disk, or a write error no longer stops the host; the affected stream loses only its full-output copy.
- The provider checks the default directory once per spawn.
- A cleaner that removes the directory while a command runs still costs that command its spill, as the [README](../../../../packages/subprocess/subprocess-local/README.md#known-limitations-and-deferred-work) states.
