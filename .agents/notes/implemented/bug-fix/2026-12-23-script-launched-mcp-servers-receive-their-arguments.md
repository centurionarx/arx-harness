# Agent Note: Script-launched MCP servers receive their arguments unchanged

Status: implemented

## Problem

[`arx-mcp-client`](../../../../packages/mcp/mcp-client/README.md) starts a stdio server through the MCP SDK, which spawns it with `cross-spawn`. On Windows many servers start through a `.cmd` file, `npx` among them. `cross-spawn` 7.0.6 did not escape quotation marks inside an argument correctly for such a file, so some of those arguments reached the server altered. No test checked the arguments that a script-launched server receives.

## Decision

- `pnpm-lock.yaml` resolves every `cross-spawn` consumer to 7.1.2, which escapes the command and the arguments of batch files by their own rules. The MCP SDK already accepts the version, so no manifest changes. A [temporary override](../process/2026-12-26-overrides-hold-young-dependency-fixes.md) keeps Dependabot from restoring 7.0.6 while 7.1.2 is younger than its cooldown. An npm installation resolves the newest accepted version by itself; the lockfile decides the version in this workspace and in the bundled Python runtime.
- [`stdio-arguments.spec.ts`](../../../../packages/mcp/mcp-client/tests/stdio-arguments.spec.ts) starts a real process through a `.cmd` file on Windows and a shell script elsewhere, and compares the arguments it receives. The native Windows CI job runs the Windows half.
- The README states two rules that 7.1.2 applies on Windows: `command` names one program without arguments, and a batch file rejects an argument that contains a line break.

## Alternatives considered

**Declare `cross-spawn` in `arx-mcp-client`.** A direct dependency would set a minimum version for npm installations, but no source file imports the package, and new installations and upgrades already select the newest accepted version.

**Add a permanent pnpm override.** An override repeats what the lockfile records, and it would stay after the MCP SDK raises its own minimum.

**Spawn the server through `ctx.subprocess`.** This would remove `cross-spawn` from the path, but it replaces the SDK transport, including its shutdown sequence, to obtain one corrected version.

## Consequences

- A Windows configuration that put arguments inside `command` fails to start and must move them to `args`, as other systems already required.
- An argument with a line break fails server startup on Windows when the command is a batch file. Before, the text after the line break was lost or misread.
