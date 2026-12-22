# Agent Note: A failed root-marker probe stops the project-root search

Status: implemented

## Problem

[`findProjectRoot`](../../../../packages/context/agent-instructions/src/files.ts) walks upward from the session cwd and returns the first directory that holds a configured marker. Its marker probe returned `false` for every error, on the `ctx.fs` path and on the host path alike. A permission, I/O, or provider failure on the marker of the real project root therefore read as "no marker here", the walk continued, and the first marker above it became the root. The baseline then loaded the instruction files of that ancestor project into the model context of a session that works in a different project.

The same misreading had a second effect in a running session. A failed probe with no marker above it moved the root to the cwd, which changed the baseline identity, so the next pass replaced the visible baseline with a cwd-only one and told the model that the root instructions no longer apply.

## Decision

- A marker is absent only when the probe confirms a missing path: `stat` returns `undefined`, or the error code is `FS_NOT_FOUND`, `ENOENT`, or `ENOTDIR`. `FS_NOT_FOUND` is the code the providers raise from `resolve` and `stat`; `FS_NOT_DIRECTORY` comes only from directory listing and is not accepted.
- A directory with a confirmed marker is the root even when another of its marker probes failed. Otherwise a failed probe ends the search: `findProjectRoot` returns the session cwd as the root together with the path and error of the first failed marker in `unavailableMarker`, so no directory above the cwd contributes instructions.
- The plugin logs a warning with the probe error when a session's failing marker path changes. After a search that completes, the next failure is logged again.
- With no visible baseline, the pass composes a baseline from the user-global file and the cwd candidates. Both are in the instruction chain for every possible root. A later pass whose search succeeds has a different baseline identity and supersedes that baseline with the complete chain.
- A failed search does not supersede a visible baseline whose identity differs from the cwd-only one. That pass returns the pending context unchanged and skips reconciliation. When the identities match, which includes a session whose baseline was composed during the failure, reconciliation continues with the cwd as the root.
- Evidence:
  - [agent-instructions.spec.ts](../../../../packages/context/agent-instructions/tests/agent-instructions.spec.ts) fails on the earlier source for a provider probe failure and for a host `EACCES`: both loaded the ancestor project's `AGENTS.md`. It also covers a provider `FS_NOT_FOUND` marker, which keeps the walk going, a confirmed second marker beside a failed first one, the retained baseline after a mid-session failure on the pre-step and on the file-touch path, a pending nested context kept during the failure, a nested scope projected while the failure persists, the superseding baseline after recovery, cancellation during a probe, and the single warning.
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
- A baseline from a confirmed root that is still pending in the inbox is replaced by the cwd-only baseline, or removed when the cwd has no instruction file, when a touch arrives during the failure; only a baseline in the visible session surface is retained.
- A nested scope projected under the cwd-only root keeps its cwd-relative scope key. After recovery that key is read relative to the confirmed root, as for any root change within a session, and the model can receive a removal notice for a file that still exists.
- A session with no visible baseline has no recorded root, so the retained-baseline rule does not apply to it: its projected nested scope keys are read relative to the cwd during the failure, with the same false removal notice. `TODO(frozen-project-root)` in [state.ts](../../../../packages/context/agent-instructions/src/state.ts) owns both gaps.
- `findProjectRoot` in [skill-filesystem](../../../../packages/skill/skill-filesystem/src/index.ts) is a separate root search with one marker, `.git`, and the same rule: a failed probe ends the search, a warning is logged, and the cwd is the project root. The skill snapshot stays complete, because the model receives no catalog from an incomplete one and a persistent failure would then also withhold the custom, user, and bundled skills. The snapshot is cached, so the skills between the real root and the cwd return at the first catalog invalidation after the cause clears. When the failure starts in a running session, the next discovery sends the model a complete catalog without those skills, which replaces the earlier list. [skill-filesystem.spec.ts](../../../../packages/skill/skill-filesystem/tests/skill-filesystem.spec.ts) fails on the earlier source, which used the ancestor project.
