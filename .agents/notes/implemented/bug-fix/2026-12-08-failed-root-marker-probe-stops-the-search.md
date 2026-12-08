# Agent Note: A failed root-marker probe stops the project-root search

Status: implemented

## Problem

[`findProjectRoot`](../../../../packages/context/agent-instructions/src/files.ts) walks upward from the session cwd and returns the first directory that holds a configured marker. Its marker probe returned `false` for every error, on the `ctx.fs` path and on the host path alike. A permission, I/O, or provider failure on the marker of the real project root therefore read as "no marker here", the walk continued, and the first marker above it became the root. The baseline then loaded the instruction files of that ancestor project into the model context of a session that works in a different project.

The same misreading had a second effect in a running session. A failed probe with no marker above it moved the root to the cwd, which changed the baseline identity, so the next pass replaced the visible baseline with a cwd-only one and told the model that the root instructions no longer apply.

## Decision

- A marker is absent only when the probe confirms a missing path: the provider `stat` returns `undefined`, the error carries the provider code `FS_NOT_FOUND` or `FS_NOT_DIRECTORY`, or the host error code is `ENOENT` or `ENOTDIR`.
- Any other probe failure ends the search. `findProjectRoot` returns the session cwd as the root together with the `unavailableMarker` path, so no directory above the cwd contributes instructions.
- The plugin logs one warning per session and marker path. After a search that completes, the next failure is logged again.
- With no visible baseline, the pass composes a baseline from the user-global file and the cwd candidates. Both are in the instruction chain for every possible root. A later pass whose search succeeds has a different baseline identity and supersedes that baseline with the complete chain.
- A failed search does not supersede a visible baseline whose identity differs from the cwd-only one. That pass returns the pending context unchanged and skips reconciliation.
- Evidence:
  - [agent-instructions.spec.ts](../../../../packages/context/agent-instructions/tests/agent-instructions.spec.ts) fails on the earlier source for a provider probe failure and for a host `EACCES`: both loaded the ancestor project's `AGENTS.md`. It also covers a provider `FS_NOT_FOUND` marker, which keeps the walk going, the retained baseline after a mid-session failure, and the single warning.
  - The keyless `agent-instructions-root-marker-unavailable` scenario in [acp-agent](../../../../examples/acp-agent/tests/acp.snapshot.ts) runs the assembled application in a workspace whose marker is a symlink to itself, below a directory that holds a marker and an `AGENTS.md`. The probe fails with `ELOOP`, and the pinned transcript carries the workspace instructions without the ancestor file.

## Alternatives considered

**Use the directory of the failed probe as the root.** It keeps the instruction files between that directory and the cwd, and it is correct when the unreadable marker exists. When the marker does not exist and no marker is above it, the correct root is the cwd, and this choice would load files from unrelated ancestor directories. The cwd-only root is a subset of the correct chain in every case.

**Compose no baseline until the search succeeds.** It matches how a failed candidate read adds no message. A persistent failure, such as a marker path that a mandatory access policy denies, would then leave the session without any instructions, including the cwd files that the earlier source loaded in that situation.

**Fail the step.** A persistent probe failure would stop every turn of the session, although the session can run with the cwd-only chain.

**Report the failure to the model.** The model cannot repair a host or provider failure, and a model-visible notice needs a session event. The operator log is the channel this plugin already uses for a failed refresh.

## Consequences

- A marker probe failure can no longer bring an ancestor project's instructions into the context.
- While the failure lasts, a session without a visible baseline misses the instruction files between the real root and the cwd. It gets them through one superseding baseline after the search recovers.
- While the failure lasts and a baseline from a confirmed root is visible, reconciliation is skipped. A nested instruction file reached during that time is projected at the next successful touch after recovery.
- The host-path exports `discoverBaselineInstructionFiles` and `loadBaselineInstructions` stop the search the same way but have no logger, so their callers see only the shorter chain.
