# Agent Note: Overrides hold dependency fixes younger than the cooldown

Status: implemented

## Problem

Dependabot passes its [30-day cooldown](2026-07-27-dependabot-version-updates.md) to pnpm as the minimum release age when it regenerates `pnpm-lock.yaml`. pnpm then resolves an indirect dependency again when its locked version is younger than that, and selects an older version that the parent's range accepts. An update of an unrelated package therefore removed two fixes that only the lockfile recorded: `cross-spawn` returned from 7.1.2 to 7.0.6 for the MCP SDK and ESLint, and `hono` returned from 4.13.26 to 4.13.21. The native Windows test of [script-launched MCP servers](../bug-fix/2026-12-23-script-launched-mcp-servers-receive-their-arguments.md) failed for the first one. No test covered the second.

## Decision

- An indirect dependency whose required version is younger than the cooldown gets an entry in `overrides` of [`pnpm-workspace.yaml`](../../../../pnpm-workspace.yaml), with that version as the minimum: `cross-spawn: ^7.1.2` and `hono: ^4.13.26`. This replaces, for such versions only, the rule in [runtime dependency minimums](2026-12-23-runtime-dependency-minimums.md) that an indirect refresh uses no override. An older version still needs only the lockfile.
- An entry is removed once its minimum version is more than 30 days old. From then on Dependabot keeps the locked version without it.

## Alternatives considered

**Correct the lockfile of each Dependabot pull request.** Every later update repeats the regression until both versions reach the cooldown age, and `hono` has no test that reports it.

**Wait until both versions are 30 days old.** This needs no change, but it stops every npm update until then, and the next fix that is adopted early has the same problem.

**Exclude the two packages from the cooldown in `dependabot.yml`.** The exclusion selects which packages Dependabot proposes to update. It would also propose each new release of them without the waiting period.

**Declare both packages in a manifest.** No source file imports them.

## Consequences

- An override applies to every consumer in the workspace and does not reach npm consumers of the published packages, which resolve the parent's own range.
- Other indirect versions younger than the cooldown were not lowered by the three updates that exposed this problem. A review of a Dependabot pull request compares every changed package version in the lockfile, not only the one in the title.
