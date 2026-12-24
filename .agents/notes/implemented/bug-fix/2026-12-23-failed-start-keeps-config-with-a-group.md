# Agent Note: a failed start keeps a config file that has a group

Status: implemented

## Problem

A `cordis.yml` with a group row lost its content when another row failed during the start. The file then contained `[]`, so the next start mounted nothing.

The loader records a plugin that disposes itself as `disabled: true` and writes the file. It must not do this when the plugin ends because its parent ends. The check for this case looked only at the tree of the row. The rollback of a failed start removes the group first. Its rows then ended while their tree was still active, so the loader treated them as plugins that had disposed themselves and scheduled a write. When the write ran, the rollback had already emptied the tree.

## Decision

The loader walks from the row through every enclosing group and tree. When one of them is being disposed, the row is not recorded and the file is not written. A plugin that disposes itself while all its owners are active is recorded as before.

This is a local modification of the vendored loader, listed as entry 22 in [vendor/README.md](../../../../vendor/README.md).

## Alternatives considered

**Never write during a start.** A plugin may legitimately disable itself while it starts, and that record would be lost.

**Refuse to write an empty tree.** A user can remove the last row through the loader, which must be stored. A rollback that has removed only some rows would still lose those.

## Consequences

- The regression test in `packages/boot/app-boot/tests/app-boot.spec.ts` starts a file with nested groups and a row that fails later, and compares the file byte by byte.
- A file that an earlier version already emptied is not restored.
