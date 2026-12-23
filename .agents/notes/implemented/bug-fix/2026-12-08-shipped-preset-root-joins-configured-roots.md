# Agent Note: The shipped preset root joins the configured roots

Status: implemented

## Problem

The `arx` launcher adds the shipped agent-preset directory to the `agent-presets` row, because only the installed app can resolve that path. It did so with one patch by id whose `config` was the composed row config with `roots` replaced by the shipped root alone. A patch by id replaces the row's whole `config` ([include patch application](../../../../vendor/include/src/index.ts)), so any root configured by a bundle, the profile's `cordis.patch.yml`, the home-level patch file, or a `--patch` overlay was dropped: presets in a configured shared directory never reached the picker. `--dump-config` renders the source layers without launcher patches, so it showed the configured root and gave no sign that the boot dropped it.

The same patch was computed once at boot and appended to every live-reload generation. A live edit of the roster row, such as a new `default`, was overwritten by the boot-time copy of the config until the process restarted.

## Decision

[`profile-boot.ts`](../../../../apps/cli/src/profile-boot.ts) derives the roster patch from the source layers of each generation. `resolveAgentPresetsPatch` composes those layers, takes the roster row config, and places the shipped root, with `system` trust, before every configured root. `profilePatchStack` builds the full stack for the boot from the parsed user layers and for each live reload from fresh reads of both user patch files, so the roster patch follows the edited config. The telemetry switch stays a boot-time launcher patch applied after the roster patch.

The shipped root comes first so it keeps winning a duplicate preset id, the same precedence the roster already gives it over the harness-home user root ([agent-presets README](../../../../packages/preset/agent-presets/README.md)). A `!!js` expression in place of `roots`, or of the whole `config`, becomes an expression that prepends the shipped root to the roots it yields. It passes the original text to a nested `eval`, which is how the Loader evaluates an expression alone, so a trailing comment or semicolon stays valid. A `roots` that evaluates to `undefined` or `null` counts as an empty list; any other value that cannot be spread fails when the Loader evaluates it. When the composition has no top-level roster row, or a literal `roots` is not a list, no patch is applied and the roster's own config schema reports a malformed `roots`.

## Alternatives considered

- **Move the shipped root into `arx-agent-presets`.** The package cannot resolve a directory that belongs to the installed app, which is why the launcher owns that path.
- **Append the shipped root after the configured roots.** A configured directory could then shadow a shipped id such as `standard`, which the roster's precedence rule forbids for the user root.
- **Keep the boot-time patch and only merge the roots.** Configured roots would survive the boot, but a live reload would still restore the boot-time roster config.

## Consequences

Configured roots are scanned after the shipped root on every launcher surface, and a live edit of the roster row takes effect without a restart. Each generation composes the source layers one extra time to read the roster row.

The keyless snapshot [`agent-presets-roster.snapshot.ts`](../../../../apps/cli/tests/agent-presets-roster.snapshot.ts) boots the shipped `web` profile through `runProfile`, with a shared root in its patch file and an overlay that disables only the rows bound to a port or a host, and pins the roster the picker lists: the shipped presets, then the shared preset, with the shared copy of `standard` shadowed. Like the other `apps/cli` snapshots, it needs the built client packages that the CI snapshot gate builds first. [`agent-presets-live-reload.spec.ts`](../../../../apps/cli/tests/agent-presets-live-reload.spec.ts) boots through `runProfile`, edits the roster `default` and configured root in the patch file, and observes the edited config mount after the shipped root. Both use only `runProfile` and fail against the previous launcher. [`agent-presets-roots.spec.ts`](../../../../apps/cli/tests/agent-presets-roots.spec.ts) pins the stack composition over the real `web` bundles and a root configured in each layer position. The web snapshot lane mounts its roster row directly instead of through the launcher ([scaffold](../../../../apps/web/tests/scaffold.ts)). `--dump-config` still omits the shipped root, because it renders source layers without launcher patches.
