# arx-atomic-write

Atomic file replacement with pre-publication flushing, shared by the settings, credentials, and preset-metadata stores, the cross-process writer lock and lease that the settings, credentials, and JSONL session stores use, plus the [private directories](#private-directories) and the [private access check](#private-access-check) the identity packages use at startup. Windows private writes use lazily loaded Koffi bindings to create protected current-user-only files before writing content.

## Surface

```ts
import { acquireFileLease, withFileLock, writeFileAtomic } from '@arx-ai/arx-atomic-write'

declare const text: string
declare const render: (previous: string) => string

await writeFileAtomic('/home/u/.arx/settings.yaml', text, { mode: 0o600 })

// Read-modify-write against the same file from several processes.
await withFileLock('/home/u/.arx/settings.yaml', async () => {
  await writeFileAtomic('/home/u/.arx/settings.yaml', render(text), { mode: 0o600 })
})

// Own the writes of one file across operations until released.
const lease = await acquireFileLease('/home/u/.arx/sessions/session.jsonl')
await lease.release()
```

`writeFileAtomic` commits one already-rendered string. The contract, in the order failures would exploit it:

- **Exclusive-create staging** uses a random sibling pathname and refuses an existing file or symlink. POSIX permissions are subject to umask. On Windows, mode `0600` creates a protected DACL granting only the current user full access, before any content is written; volumes without persistent ACLs reject private writes. Other Windows modes retain Node's permission semantics.
- **Content is flushed before publication.** POSIX writes use a file handle and `sync()`; Windows private writes use `FlushFileBuffers`. A failed write, flush, or pre-publication close leaves the destination unchanged and attempts staging cleanup.
- **Same-directory replacement** replaces a symlink itself rather than its referent. POSIX publication uses `rename`; Windows uses same-volume `MoveFileExW` with write-through. Cross-volume copying is never permitted. Windows access/sharing denials receive at most 500 ms of retry delay for short-lived readers or scanners; permissions are not changed and a persistent denial still rejects.
- New parent directories are created. `dirMode: 0700` requests protected current-user-only directories on Windows; existing directory access policies are not changed. POSIX creation flushes parent entries, and replacement flushes the destination's parent directory.
- Once replacement commits, a later directory flush or close failure cannot mean rollback. The operation resolves so callers publish the committed value, and emits `ATOMIC_WRITE_DURABILITY_UNCONFIRMED` without content. Pre-commit failures reject; failed staging cleanup additionally emits `ATOMIC_WRITE_CLEANUP_FAILED`.

`withFileLock` serializes the writers of one file across processes, for the read-render-commit cycles a bare atomic commit cannot make safe on its own. The lock is a `wx`-created `<filename>.lock` sibling, so readers never contend; waiters back off exponentially and fail with a timeout rather than block forever. `EEXIST` identifies contention directly. `EPERM` does so on Windows, which reports a lock pending deletion that way, and elsewhere only when a fresh `lstat` confirms that the lock path exists. At the deadline, a waiter whose last create failed with `EPERM` rethrows that error, so a permission failure still surfaces with its code; any other waiter fails with the timeout. The lock records its owner's pid, host name, platform, and boot time, on Linux the kernel boot id, the PID and time namespaces, and the process start time, and on Windows the process creation time. Each acquisition reads the Linux fields from `/proc` synchronously, because awaited reads would add milliseconds to every lock in a busy process ([identity read note](../../../.agents/notes/implemented/architecture/2026-12-22-lock-owner-identity-is-read-synchronously.md)). A contender removes a lock only when that owner provably no longer exists: the record comes from this host, platform, and boot (on Linux, the same boot id and namespaces, all known; elsewhere, a boot time within a minute), and its pid is absent or, on Linux, a zombie or a later process or, on Windows, a process with another creation time, read also when `process.kill` fails with `EPERM`. A Linux process whose /proc belongs to another PID namespace, as its `NSpid` shows, judges no lock gone. A takeover that cannot read or remove a record backs off like contention, and the timed-out error carries its last failure as `cause`. A record whose write or close fails is removed, so a full disk cannot leave an empty one. Age never counts, because it cannot distinguish a crashed owner from a paused live writer. Contenders that find the same dead owner race to create one guard named after its record, and only the winner re-reads the record and removes it, so a lock a live writer created in the meantime survives ([dead lock owner note](../../../.agents/notes/implemented/bug-fix/2026-11-30-dead-writer-lock-owner-is-taken-over.md)).

`acquireFileLease` takes the same lock, with the same record and the same takeover of a provably gone owner, and holds it across operations until `release()`. A lock whose owner is not provably gone throws `FileLockHeldError` at once, carrying the lock path and, when the record parses, the holder's pid and host, and whether the holder is a lease that this copy of the package holds in this process, including one it is still creating and one whose release failed. A lease stays held for as long as its owner works, so waiting would not be expected to end. A record that vanished or, on Windows, is pending deletion, including one released while its owner was judged, is retried within the default wait; one that keeps vanishing or stays pending until then ends like `withFileLock`, with its `EPERM` when the last create failed with one and otherwise with a timed-out error. A dead owner's record whose takeover failed, as while a scanner holds it open, or lost to another contender's guard, and a record that cannot be read, are retried within the same wait and then throw `FileLockHeldError`, with the last failure as `cause` when the last attempt failed. `release()` removes the lock only while it still holds the record this lease wrote, so a lock another writer created after this one was removed by other means stays; on Windows, a sharing violation (`EBUSY`, or `EPERM` from the removal) is retried within the default wait, and any other failure rejects at once.

How long a contender waits is a property of the operation the holder runs, so it is stated per call through `waitMs`. The default is sized for file work alone; a holder whose cycle includes a network round trip — a credential mutation that refreshes an expired token — states a longer one, because leaving the default would fail every other writer of that file for the duration. The retry cadence stays fixed: it governs how often a contender asks, which no caller has a reason to vary.

## Private directories

`ensurePrivateDirectory(path)` creates a directory and any missing parents. On Windows each one is created under a random sibling name with a protected DACL that grants only the current user full access, inherited by its contents, and is then renamed into place, so no other account can reach it at any time. On POSIX each one is created with mode `0700`, subject to umask, and parent entries are not flushed. An existing directory is left unchanged on every platform; the caller verifies it with the [private access check](#private-access-check). The identity database directory and the authority journal root are created this way.

## Private access check

`privateAccessViolation(path, info, { posixOwner })` reports why an existing file or directory is reachable by a principal other than the process user, or returns `undefined`. The caller passes its own `lstat` result and has already rejected symbolic links and wrong entry types, because the Windows read follows a final link. The identity key files, the identity database and its directory, and the authority journal use it at startup.

- **POSIX** rejects any group or other mode bit and, with `posixOwner: true`, an owner other than the process user.
- **Windows** reads the owner and DACL with `GetFileSecurityW`. It rejects an owner other than the process user, SYSTEM, or Administrators; a missing or null DACL; an access-allowed entry for any other principal, whatever its mask or inheritance flags; and any entry type other than access-allowed or access-denied. Deny entries are ignored, and an empty DACL passes. A violation names the principal's SID and the entry's access mask, so an operator knows which entry to remove.
- **Failure is closed.** A malformed descriptor is a violation; a failed native read rejects the returned promise.

The check verifies; it never changes a permission. On POSIX the type and the mode come from the same `lstat`. On Windows the access read looks the path up again and follows a final link, so an entry replaced between the `lstat` and that read is judged by its replacement. Replacing it requires write access to the parent directory, which already allows replacing the entry between the check and the caller's later open.

## Model Experience

None, as this is a pure filesystem primitive; nothing here reaches a model request.

#### KV Cache effect

None; nothing here enters a request prefix.

## Known Limitations and Deferred Work

- **Post-commit durability can remain unconfirmed** — a successful return confirms publication, not an unconditional power-loss guarantee. Operators must investigate durability warnings; filesystem, storage hardware, and remote-volume guarantees still apply. Existing parents and operating-system administrators are outside the private-file policy; restrict the store directory as well.
- **Volumes without persistent ACLs fail the Windows access check** — FAT-class volumes report a synthesized descriptor that grants Everyone access, so private identity files cannot live there.
- **String content only** — no `Buffer` or stream form until a consumer needs one.
- **Some orphaned locks still require operator recovery** — a lock left by an earlier release (a bare pid), by another machine, platform, boot, or namespace sharing the directory, by a Linux owner without its own /proc, or a lock or takeover guard whose creator died between creating it and writing its record cannot prove its owner gone, so later writers time out without deleting it. A Linux contender without its own /proc judges no lock gone. On macOS, which records no start time, a crashed owner whose pid another process already reuses counts as live; so does a Windows owner whose record carries no creation time, as from an earlier release or an owner that could not read its own. On Linux, a pid that another user's process reuses counts as live too when the contender lacks the right to signal it, because `process.kill` then fails with `EPERM`; a `/proc` mounted with `hidepid` that hides the owner's process, and a Windows process whose creation time the contender cannot read, as a SYSTEM service is for a standard user, are judged the same way. In each case an operator removes the lock only after verifying that no writer still owns it. A contender that dies between removing a dead owner's lock and its own takeover guard leaves that guard behind; nothing reads it again, so it only takes space.
- **No release retry outside Windows** — `release()` retries a sharing violation only on Windows. A POSIX process whose lock lives on a Windows-backed volume, as under WSL or over SMB, gets such a failure at once; the lock then stays until a later `release()` succeeds or the process ends, after which it is an orphaned lock: a contender that can prove its owner gone takes it over, and any other contender needs the operator, as the item "Some orphaned locks still require operator recovery" states.
- **Clones of one memory snapshot look like one machine** — virtual machines restored from the same snapshot share the boot id, host name, and initial namespaces, so a lock directory shared between such clones is unsupported: one could take over a lock another clone's live writer holds.
