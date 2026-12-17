# Agent Note: A writer lock whose owner is gone is taken over

Status: implemented

## Problem

`withFileLock` in [`arx-atomic-write`](../../../../packages/util/atomic-write/src/index.ts) serializes the writers of settings and credential documents through a `wx`-created `<file>.lock` sibling that holds the owner's pid. The [settings write-path decision](../architecture/2026-07-30-settings-write-path-integrity.md) made orphan recovery an operator action, because file age cannot tell a crashed owner from a paused live writer. A process killed while holding the lock therefore left it behind, and every later write of that document timed out until someone deleted the lock by hand. Nothing read the recorded pid.

## Decision

- The lock, and every takeover guard, holds a one-line JSON record:
  - `pid`, `host` (`os.hostname()`), `platform` (`process.platform`), `bootTime` (the wall clock minus `os.uptime()`, in seconds), and a random `nonce`;
  - on Linux, `bootId` (`/proc/sys/kernel/random/boot_id`), `pidNamespace` and `timeNamespace` (the `/proc/self/ns/*` links), and `start` (the start ticks from `/proc/self/stat`).
  - on Windows, `windowsStart` (the process creation time; [Windows reused pid note](2026-12-17-windows-writer-lock-tells-a-reused-pid-apart.md)).
- The Linux fields are null elsewhere, when the boot id, the PID namespace, or the process's own stat cannot be read, and when `NSpid` in `/proc/self/status` does not list exactly this process's pid: then `/proc` belongs to another PID namespace and names other processes under the same pids.
- A contender that finds the lock taken reads the record and treats its owner as gone only when all of these hold:
  - the record parses;
  - it shares the contender's PID space: the same host and platform and, on Linux, the same boot id and PID and time namespaces, with the boot id and PID namespace known on both sides; outside Linux, a boot time within 60 seconds;
  - `process.kill(pid, 0)` fails with `ESRCH`, or on Linux the pid is a zombie or its current start differs from the recorded one, or on Windows its current creation time differs from the recorded one.
- Every other case counts as a live owner, including `EPERM` (a process another user owns), an unknown start, a partially written record, and the bare-pid record of earlier releases. Age never counts.
- A record is created with `open(path, 'wx')` and written; if the write or the close fails, the path is removed, so a full disk cannot leave an empty record.
- A takeover that cannot read or remove a record (another user's lock, a busy or stale file) backs off like contention instead of failing the write at once, and the timed-out error carries its last failure as `cause`.
- To remove a dead owner's lock, a contender creates a guard `<lock>.takeover-<hash of the record>` with `wx`. Only the winner re-reads the lock and removes it if the record is unchanged, then deletes the guard and retries the create at once. Losers check whether the guard's own creator is gone, remove such a guard the same way, and back off.
- The nonce makes every record unique, so a removed record never reappears and a late guard winner finds a changed record and leaves it.
- Evidence in [atomic-write.spec.ts](../../../../packages/util/atomic-write/tests/atomic-write.spec.ts):
  - a separate Node process takes the lock and is killed with `SIGKILL`; the next writer acquires it, which times out on the earlier source;
  - a live holder in another process keeps its lock;
  - the cases that must not count as gone keep their lock;
  - a reused pid and a zombie owner on Linux are taken over;
  - a record from another kernel boot, PID or time namespace, or with no boot id or PID namespace, is kept, and so is every record when this process's `/proc` belongs to another namespace;
  - four concurrent contenders over one dead lock never overlap;
  - an orphaned guard is removed;
  - a lock that changes between the check and the removal survives.

## Alternatives considered

**Age-based takeover, or a heartbeat that refreshes the lock.** The earlier decision already rejected age: a debugger pause, a stopped process, or a long event-loop stall would let a second writer in while the first still runs. A heartbeat moves the same failure to a missed refresh.

**Remove the lock directly after the liveness check.** Two contenders that both saw the dead owner would race: the first removes it and creates its own lock, and the second removes that live lock. The guard named after the observed record lets exactly one contender remove exactly that record.

**OS advisory locks (`flock`, `LockFileEx`).** The kernel would release them when the owner dies. The package already loads `koffi` on Windows, where `LockFileEx` is reachable, but Node has no `flock` binding, so POSIX would need a second native path, and the lock would behave differently per platform on network filesystems. The [settings write-path decision](../architecture/2026-07-30-settings-write-path-integrity.md) already rejected `proper-lockfile`.

**Trust the host name alone.** Two machines or containers with the same host name can share the directory over a network filesystem or a volume; the owner's pid does not exist on the other machine, so `ESRCH` there would remove a live lock. The boot id and namespaces on Linux, and the boot time elsewhere, rule that out. The platform rules out Windows and a WSL distribution on it, which share the host name and, under WSL 1, the uptime.

**Start times on macOS and Windows.** They need `libproc` or `GetProcessTimes` through a native call per check. Without them a reused pid counts as live, which keeps the earlier timeout and never admits a second writer.

## Consequences

- A writer killed while holding the lock no longer blocks the document. On Linux the next writer takes the lock over even after the pid was reused. On macOS and Windows it does so while the pid is free.
- Mutual exclusion among live writers is unchanged: a live process is judged gone neither in its own PID space nor from another machine, platform, boot, or namespace. Virtual machines restored from one memory snapshot share the boot id, host name, and namespaces, so a lock directory shared between such clones is unsupported.
- Some orphaned locks still need an operator, as the [README](../../../../packages/util/atomic-write/README.md#known-limitations-and-deferred-work) lists:
  - locks written by earlier releases;
  - locks written by another machine, platform, boot, or namespace, or by a Linux owner without its own /proc;
  - a crash between creating a lock or takeover guard and writing its record.
- An operator who deletes a lock while a contender is between its re-read and its removal can still let two writers in; the protocol cannot fence manual removal.
- A contender that dies between removing a dead owner's lock and removing its own guard leaves the guard; no later record hashes to its name, so it only takes space.
