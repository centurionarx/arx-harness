# Agent Note: The packed-install check ignores registry releases younger than one hour

Status: implemented

## Problem

`release:verify-packed-install` installs the packed tarballs into a throwaway consumer with `npm install --package-lock=false`, so npm resolves every external dependency from the registry at the moment the step runs. The npm registry lists a new version in its metadata before its CDN serves the tarball at every edge. On the pull request for 1.0.115, `@anthropic-ai/sdk` 1.19.0 was published at 18:57:25 UTC, the install started at 18:59:59 UTC, and npm picked 1.19.0 through the `>=0.93.0` peer range of `@anthropic-ai/claude-agent-sdk`; the tarball request returned E404, and by 19:01 UTC it returned 200. Nothing in the repository had changed. The step runs in the pull request and master release workflow, in the Windows blocking job, and in `release-publish.yml`, where the same timing would block a publication.

## Decision

**The consumer install passes `--before` set to one hour before the install starts.** npm then resolves each external range to the newest version published at least an hour earlier, which the registry has finished propagating. `consumerInstallArguments` in `scripts/release/verify-packed-install.ts` builds the npm arguments and `REGISTRY_SETTLE_MS` holds the window. The registry that serves the packed tarballs dates them 1970, so the window does not apply to them. The check has no lockfile, so a broken external release that a consumer installing today would receive still fails it, at most one hour after publication.

## Alternatives considered

**Pin external versions to `pnpm-lock.yaml`.** The result would depend only on the repository, but the check would stop proving that the published ranges resolve for a consumer. That signal found the broken koffi releases recorded in [the koffi exclusion note](2026-09-29-koffi-3-3-2-is-excluded.md), which every consumer installing without optional dependencies would have met. Pinning also needs a translation from the pnpm lockfile to npm `overrides` or an npm lockfile that handles several versions of one package.

**Use the workspace's release-age window.** The koffi note rejected `--before` with that window, because the check would verify a registry snapshot a day or more older than what a consumer installs. One hour is enough for propagation and keeps the snapshot close to the consumer's. A day-long window would also refuse a fresh release that `minimumReleaseAgeExclude` admits on purpose, such as a `@earendil-works/pi-ai` update.

**Retry the install after an E404.** An E404 for a tarball that has not propagated looks the same as one for a tarball that is missing, so the check could not tell the two apart, and the result would still depend on how long the propagation takes. `scripts/release/publish.ts` retries registry writes because it can classify the failure by reading the registry state back; the install has no such signal. `--before` removes the condition instead of waiting it out.

## Consequences

- The check's result does not depend on the minute it runs, unless the registry takes more than an hour to propagate a release.
- A release published less than an hour before the step does not reach the check, so a dependency bump to such a release fails with ETARGET until the hour passes.
- A broken external release fails the check up to one hour later than before; a publication inside that hour can ship a dependency range that resolves to it.
- npm reads full registry metadata, which carries publication times, instead of the abbreviated metadata, so the install transfers more data.
