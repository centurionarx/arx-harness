# Agent Note: an exact HMR config watch polls its own path behind the native watcher

Status: implemented

## Problem

`hmr.registerConfig()` promised that its returned disposer arrived "once the exact watch is ready", and callers such as `watchUserPatches()` treat that as permission to rely on every later write being reported. No native watcher reports when it is live. On the hosted macOS runner, the darwin unit-suite step failed three times in 25 master runs between 2026-11-24 and 2026-12-01, always on the first write after registration and always at the case's 10-second wait, while the same step takes under one second in green runs. An experiment on that runner ([#201](https://github.com/centurionarx/arx-harness/pull/201)) repeated the `registerConfig()` sequence: the first write after chokidar's `ready` went unreported in 0.06% of registrations on an idle runner and 0.7% under CPU load, with chokidar and with a raw `fs.watch` alike, so the window belongs to the FSEvents stream that Node's `fs.watch` starts asynchronously, not to chokidar. A second write was reported in 153 of 155 lost cases, so the watcher becomes live afterwards and only the first change is lost. A user who edits the patch layer right after boot loses that edit until the next one.

## Decision

`registerConfig()` reads the exact path's state before it opens the watcher and awaits that read before it resolves; after `ready` it re-reads the state every `configPollInterval` milliseconds and runs the existing serialized refresh when the state differs. A write made after the method resolves therefore differs from a state that already exists, whatever the native watcher has done. The state is presence, inode, size, nanosecond mtime, and a SHA-256 digest for files up to `configHashLimit` bytes, so two writes inside one timestamp tick and an atomic replace by rename both compare unequal; a missing file or missing parent is a state like any other. The native watcher stays and reports most changes within about 13 ms on the macOS runner; the poll bounds a change it misses to one interval, and one change can run the refresh twice, which the serialized refresh already tolerates. The registration's effect stops the poll and awaits an in-flight read before it closes the watcher.

Both settings are optional `Config` fields resolved by `resolveConfigPoll()`. The 500 ms interval cost about 0.2% of one core per watched config on the hosted macOS runner (0.4% at 250 ms) and keeps a missed change well under a second. The 64 KiB digest limit covers patch layers many times over while bounding each poll's read. The behavior applies on every platform, because the contract is the same everywhere and the experiment showed the same class of window on Linux when the native watcher polls. The modification is item 21 of [vendor/README.md](../../../../vendor/README.md).

## Alternatives considered

- **Chokidar's `usePolling` for exact config watches on darwin.** Chokidar emits `ready` before Node's first `fs.watchFile` baseline: on Linux, 11% of creations right after `ready` were never reported, not even after a second write, and polling the ancestor of a missing profile directory cost 9.8% of one core.
- **Bounded polling for a fixed window after `ready`.** The startup latency varied with load (the slowest first event took 326 ms), so a slower start would lose the event again without a diagnostic.
- **A single re-read at `ready`.** The write under test happens after `registerConfig()` resolves, which is after that read.
- **A sentinel write into the watched directory.** It proves liveness but writes into the user's profile directory, and the poll closes the window without it.
- **Retrying the write in the tests.** It would make CI green while the product kept losing the first edit.

## Consequences

Each registered config costs one `stat` and, for files up to the limit, one read per interval for the life of the registration. A rewrite that keeps inode, size, and mtime of a file above `configHashLimit` is reported only by the native watcher. [hmr-config.spec.ts](../../../../packages/boot/app-boot/tests/hmr-config.spec.ts) silences the native watcher and requires creation, a same-stat rewrite (which fails with `configHashLimit: 0`), an atomic replace, removal, creation under a missing parent with the default interval, and a stopped poll after disposal. The macOS failure rate is measured by an experiment rather than by a unit test, because the window cannot be forced on Linux's inotify: on the hosted macOS runner, the real `registerConfig()` lost the first write in 133 of 13,124 registrations idle and 242 of 32,569 under load with the native watcher alone, and in none of 13,360 and 31,402 with the poll, whose slowest report took 525 ms; the two flaky cases passed 148 of 148 repetitions under load.
