# Protected identity authority journal

This reference owns `ctx.identityAuthorityJournal`. Required config is a private absolute `root` outside every auth/content backup and worker volume; `protectedRoots` rejects accidental containment. `allowInitialize` defaults to false. Initialize a new authority only through an explicit operator/fixture action, and keep its journal and watermark current when restoring an older DB. [The identity definitions](../web-identity/README.md) own the shared service API.

Records are append-only, hash linked, newline bounded and fsynced before atomic, fsynced watermark publication. Events and returned records are detached and recursively frozen. A single exclusive writer is enforced. Missing/incomplete/corrupt journal, mismatched watermark, conflicting sequence or reused operation ID fails closed. A crashed writer lock requires operator verification before removal; there is no automatic PID-only lock stealing. Normal disposal releases the lock.

The journal includes credential verifiers, authorization changes, opaque ownership and tombstones, never project content, plaintext passwords or raw tokens. Protect it from workers and the MASTER web role, retain it for every recoverable backup, and exclude it from snapshot sets that can be rolled back. SHA-256 links detect corruption; they cannot defend against an operator with write access to the complete journal/watermark. At startup the root, journal and watermark must be reachable only by the process user, checked by [`privateAccessViolation`](../../util/atomic-write/README.md#private-access-check): POSIX mode bits and owner, or the Windows owner and DACL. The check is local configuration, and a shared account is insufficient. `allowInitialize` creates a missing root, and any missing parent, with [`ensurePrivateDirectory`](../../util/atomic-write/README.md#private-directories), so a new root passes the check on Windows even where its parent grants other accounts inherited access; an existing root is never changed. On Windows the watermark is replaced through `writeFileAtomic`, which retries an access or sharing denial for at most 500 ms; a longer one fails the append and closes the journal.

The companion compares projected events with the current journal head. Journal commit precedes the [SQLite FULL projection](../web-identity-sqlite/README.md); this is a replayable protocol, not a two-phase transaction. ACK covers local crash durability, not loss of the authority disk. [The decision record](../../../.agents/notes/implemented/architecture/2026-10-08-native-web-identity-journal-and-audience.md) explains the restore boundary.

The journal exposes no model tools. [The keyless fixture](../../../examples/web-identity/README.md) uses an external synthetic directory; production authority placement and recovery require independent operator evidence.

## Recovering from a failed watermark publication

An append flushes its record to `authority.jsonl` before it publishes the watermark. When the publication fails, the append rejects and the journal refuses further use, and a restart is refused with `Current identity authority watermark required`, because the watermark is one record behind. The exception is a POSIX failure to flush the directory after the rename: the watermark is then current, and a restart succeeds. To recover from the refusal:

1. Stop the process. If it did not stop normally, verify and remove `writer.lock` as described above; until then, a restart reports the lock instead of the watermark.
2. Confirm that the last line of `authority.jsonl` is a complete record whose `sequence` is one more than the watermark's and whose `previousHash` equals the watermark's `hash`. Any other difference between the two files is an integrity failure, not this case.
3. Read that record's `kind` and `payload` to learn which change it holds. It can be a background change that no caller saw fail.
4. Write the record's `sequence` and `hash` into the existing `watermark.json`, which keeps its permissions. Save the file as UTF-8 without a byte order mark; startup refuses a file that has one.
5. While the process is still stopped, delete any leftover `.watermark-*` file, an unpublished temporary file that only POSIX hosts create. Never delete one while the process runs, because every append publishes through such a file.
6. Start the process.

In both cases that one recorded change takes effect at the next successful start. That start appends a `restore` record, so after a restart that needed no repair, the recorded change is in the record before it. Every later operation failed with the same error code but was not recorded, so repeat it: for example, a user whose block was refused after the first failure is still active. The `restore` record also invalidates every login session, pending invitation, and pending password reset. All users must sign in again, and invitations and resets must be issued again.

## Model Experience

### Current administrative authority

#### What the model sees

`IdentityAuthorityJournal` persists authority decisions outside project histories. Journal records are not conversation events or model input.

#### Token effect

Zero direct request-token effect. Model-facing consumers retain ownership of their existing messages and schemas.

#### KV Cache effect

This package contributes no model-visible request prefix or cache-key mutation.

## Known Limitations and Deferred Work

- The journal and watermark require protected persistent storage and one writer. Filesystem durability does not provide replication or recovery after total authority-disk loss.
