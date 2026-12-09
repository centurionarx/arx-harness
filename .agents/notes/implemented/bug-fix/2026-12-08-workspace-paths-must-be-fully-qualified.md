# Agent Note: Workspace paths must be fully qualified

Status: implemented

## Problem

[`realpathNormalize`](../../../../packages/workspace/workspace/src/paths.ts) is the single path canon of the workspace registry: `create`, `resolveByPath`, bootstrap grouping, the header index, `attachSession`, and the project service's task-session check all pass paths through it. It handed the text straight to `fs.realpath`, which resolves a relative path against the process's current directory. On Windows, a drive-relative path (`C:work`) also depends on that drive's current directory, and a root-relative path (`\work`) on the current drive; Node's `path.win32.isAbsolute` accepts the root-relative form. The same text could therefore register or match different directories depending on host process state. Separately, a workspace created at a file-system root without a title got an empty title, because the root has no last path segment.

## Decision

`realpathNormalize` rejects, before any file-system access, a path that is not fully qualified, with `workspace path '<path>' is not a fully qualified path`. On POSIX a fully qualified path starts with `/`. On Windows it starts with a drive letter followed by a separator, or with two separators (UNC and device paths). `isFullyQualifiedPath` takes the platform path module as a parameter so tests cover the Windows spellings on any host.

`defaultWorkspaceTitle` returns the last segment of a canonical path, or the whole path for a root. Both title sites, `create` and bootstrap grouping, use it.

## Alternatives considered

- **Resolve relative paths against an explicit base.** No caller has a base other than the process directory, which is the ambiguity being removed.
- **Check only at `create` and `resolveByPath`.** Header indexing, attach, and the project check would still read relative session `cwd` values against the process directory, so one canon would hold two meanings.

## Consequences

A caller that passes a relative path to `create` or `resolveByPath` now gets an error instead of a workspace. A session header whose `cwd` is not fully qualified counts as unresolvable: bootstrap does not group it, the header index records it as invalid, `attachSession` rejects it with the canon error as cause, and the project service reports its cwd as unavailable. The session header parser already rejects a `cwd` that `path.isAbsolute` rejects, so on POSIX this affects only headers that reach the registry without that parser; on Windows it also covers root-relative `\work`, which `path.isAbsolute` accepts. Tests cover both platforms' spellings, rejection at `create` and `resolveByPath`, the root title, and the relative header `cwd`.
