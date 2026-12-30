# Agent Note: Published arx packages declare each other as dependencies

Status: implemented

## Problem

`npx @arx-ai/arx web`, the install command in the README, did not finish. With 1.0.178 and npm 10.9.9 it used more than 13 minutes of processor time and 5.5 GB of memory without leaving dependency resolution. npm 11 and npm 12 did not finish either.

When npm places a package, `canPlacePeers` in `@npmcli/arborist` checks the package's peers, then each peer's peers, and does not remember which packages it already checked. Its cost is therefore the number of paths through the peer dependency graph, not the number of packages. The packages that `@arx-ai/arx` installs declare about 1,300 required peers on each other, and one package, `@arx-ai/arx-host-directory-picker-auto`, starts 924,298 paths. A profile of the running install spent 88% of its samples in that function. The first commit of this repository already had 893,738 paths, so both published versions, 1.0.127 and 1.0.178, are affected.

The release gate did not show this. `verify-packed-install` made every tarball a direct dependency of the consumer, and npm resolves that tree in under a minute.

## Decision

**A required peer on another `@arx-ai/arx-*` package is published as a dependency.** Source manifests keep the peer. `scripts/release/pack.ts` passes `scripts/release/pack-manifest.mjs` to `pnpm pack`, whose `beforePacking` hook moves those entries from `peerDependencies` to `dependencies` with the range pnpm resolved. Peers on the vendored framework stay peers, because one shared `@arx-ai/cordis` instance is what plugins rely on. Optional peers stay optional. The longest count drops from 924,298 paths to 12.

**Packing fails when a tarball still declares such a peer.** `requiredArxPeers` reads the packed manifest, so a hook that pnpm did not load is reported by package name.

**The packed install starts from the entry package alone.** `verify-packed-install` serves the tarballs from a read-only registry on the loopback interface and installs `@arx-ai/arx` as a user does. The install must finish in ten minutes, less than the affected versions used without finishing, hold one copy of each `@arx-ai` package, and run `arx --version`. A second consumer still installs every tarball, which covers the packages outside the entry's dependencies. The step runs in the pull request and master release workflow and before publication.

**A Windows job installs the same tarballs.** The `windows-install` job of `release.yml` downloads what the `pack` job built on Linux, which is how the published packages are built, and runs the same verification on Windows. npm on the Windows `PATH` is `npm.cmd`, which a spawn without a shell cannot start, so the script runs the npm beside `node.exe` through Node.

## Alternatives considered

**Change the source manifests.** It removes the difference between source and published manifests, at the cost of editing about 230 of them and the package rules that describe peers. The workspace install does not need it.

**List every package as a direct dependency of `@arx-ai/arx`.** This changes one manifest, but npm did not finish that install either: the packages still declare the peers.

**Tell users to pass `--legacy-peer-deps`.** The install finishes, but npm then omits 21 packages that only peers name, and `arx` stops at startup with `ERR_MODULE_NOT_FOUND`.

**Limit the number of peer paths instead of forbidding the peers.** A limit needs a threshold and a second graph walk. The rule on the packed manifest is exact and names the package at fault.

## Consequences

- With npm 10.9.9, the packed 1.0.182 installs in 24 seconds with 224 `@arx-ai` packages, one copy of each.
- **Two copies of an arx package can be installed without a warning.** A consumer that installs an `@arx-ai/arx-*` package on its own, at a version whose ranges the existing tree does not satisfy, gets a second copy nested under it. A peer would have reported the conflict. Two copies are two module instances: a class or symbol from one is unknown to the other. Packages of one release accept each other's versions, so an install or upgrade of `@arx-ai/arx` alone keeps one copy, which the packed install asserts.
- The published manifest differs from the source manifest in these two sections.
- Versions 1.0.127 and 1.0.178 stay affected, because a published version cannot be replaced.
- The verification runs two installs instead of one, which adds about a minute on Linux and several minutes on Windows.
- npm 10 stops the second install, the one that lists every package, with an internal error. The script needs npm 11, which Node 24 ships.
