# Agent Note: The runtime deploy installs the locked versions

Status: implemented

## Problem

The [single-executable distribution note](../architecture/2026-07-10-single-file-executable-sdk-runtime-distribution.md) staged the Python runtime closure with `pnpm deploy --legacy`. Legacy deploy does not read the workspace `pnpm-lock.yaml`: it resolves every semver range in the deployed manifests against the registry again. On 2026-11-30 a legacy deploy of `arx-jsonrpc-agent-pkg` installed 125 package versions outside the lockfile closure, including `@hono/node-server` 2.1.11 where the lockfile locks 1.19.14 and `@modelcontextprotocol/sdk` 1.32.2 where it locks 1.29.0, and omitted 62 locked packages. The executable and the node carrier therefore shipped dependency versions and integrity hashes that no lockfile review or `pnpm install --frozen-lockfile` run had seen, and the result changed with registry state. Legacy deploy also left 19 direct workspace dependencies beside the source manifest, which the build copied back by hand, and it rewrote the workspace root's `node_modules` state so that the next `pnpm exec` attempted a production reinstall.

## Decision

- [`scripts/build-exe-for-python-sdk.ts`](../../../../scripts/build-exe-for-python-sdk.ts) runs `pnpm --filter arx-jsonrpc-agent-pkg deploy --prod --config.inject-workspace-packages=true --config.node-linker=hoisted <staging>`. Without `--legacy`, pnpm derives a deploy lockfile from the shared `pnpm-lock.yaml` and installs it frozen; `inject-workspace-packages` is set for this command only, because shared-lockfile deploy refuses a workspace without it and the repository's own install keeps linked workspace packages.
- `--config.auto-install-peers=false` and `--config.link-workspace-packages=true` are gone. A frozen install rejects a peer setting that differs from the lockfile's `autoInstallPeers: true`, and the lockfile already fixes every peer and workspace link. [`scripts/verify-runtime-closure.ts`](../../../../scripts/verify-runtime-closure.ts) still requires every preset plugin and required workspace peer to be a declared runtime dependency.
- Every direct dependency lands in the staging directory, so the legacy hoist restoration and its `python/sdk-runtime/node_modules` source are removed.
- `@arx-ai/arx-subprocess-local`'s postinstall is denied in [`pnpm-workspace.yaml`](../../../../pnpm-workspace.yaml) and run by the build after the deploy. Shared-lockfile deploy identifies the injected package by a host-absolute `file:///…` dependency path, and pnpm allows a non-registry package's build only through an exact dependency-path key, so no portable `allowBuilds` key can approve it. A `false` entry matches by name and keeps `strictDepBuilds` failing on any other unreviewed build script. The repository's own install runs that script as a workspace lifecycle script, which `allowBuilds` does not govern.
- The injected deploy hard-links each workspace package's files to its sources. The build copies every staged `@arx-ai/*` package to new files, so a later rebuild or version bump that rewrites a source file in place does not change the staged closure.
- [`scripts/verify-staged-lockfile.ts`](../../../../scripts/verify-staged-lockfile.ts) computes the lockfile's production closure for the `python/sdk-runtime` importer, following `link:` workspace edges, aliased dependencies by their real package, and peer-specialized snapshots. It fails when a staged package is not `name@version` in that closure, when its integrity in the deployed install's `node_modules/.pnpm/lock.yaml` differs from the workspace lockfile, when a package reachable without an optional edge is not installed, or when a staged workspace package's version differs from its source manifest. The build runs it after materializing links and before packaging; `pnpm exec tsx scripts/verify-staged-lockfile.ts --deploy-dir <dir>` checks any deployed directory.
- The deploy writes host-absolute `file:///…` specifiers for workspace dependencies into the staged `package.json`, which pkg embeds in the executable. The build restores the source manifest's `workspace:^` specifiers there and removes the deploy's own `pnpm-lock.yaml`, `pnpm-workspace.yaml`, and `node_modules/.pnpm-workspace-state-v1.json`, which hold host-absolute paths.

## Alternatives considered

**Keep `--legacy` and add `--frozen-lockfile`.** Legacy deploy performs a fresh resolution for the deploy directory, so no lockfile flag constrains it.

**Copy with `package-import-method=copy`.** Measured on 2026-11-30, the setting copies registry packages but injected workspace packages stay hard-linked to their sources.

**Enable `injectWorkspacePackages` for the whole workspace.** It would also satisfy deploy, but every workspace consumer would receive a hard-linked copy instead of a link, so rebuilt `lib/` output would not reach dependents without another install. Setting it on the deploy command alone affects only the deploy.

**Approve the postinstall with the deploy's absolute key.** The key embeds the checkout path, such as `/home/runner/work/…` in CI, so it cannot be committed; pnpm reads `allowBuilds` from `pnpm-workspace.yaml` and ignores a `pnpm_config_allow_builds` environment override during deploy.

**Disable `strictDepBuilds` for the deploy.** It would let any newly added dependency's build script be skipped silently in the shipped closure.

**Trust pnpm's frozen install without a separate check.** The check reads each installed package's manifest and the integrity that the deployed install recorded, and compares both with the workspace lockfile, so a future change of deploy mode, pnpm version, or `forceLegacyDeploy` fails the build instead of shipping re-resolved versions.

## Consequences

- The runtime closure is reproducible from the reviewed lockfile, and the deployed install records the lockfile's integrity hash for each staged third-party package. The check compares recorded metadata; it does not hash the installed files.
- The deploy closure includes the peers that the lockfile resolved with `autoInstallPeers: true`: 324 packages in the 2026-11-30 measurement, against 320 from the legacy deploy.
- The build depends on pnpm's shared-lockfile deploy. If pnpm cannot derive a deploy lockfile it fails with `forceLegacyDeploy` advice; following that advice makes `verify-staged-lockfile` fail.
- `ensure-spawn-helper.mjs` runs under the build's Node instead of inside pnpm's lifecycle; its behavior is unchanged.
