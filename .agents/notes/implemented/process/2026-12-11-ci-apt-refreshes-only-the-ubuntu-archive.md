# Agent Note: CI refreshes apt indexes only from the Ubuntu archive

Status: implemented

## Problem

The `linux-x64` job of Landlock Run failed in its musl toolchain step on a pull request whose diff touched neither `native/landlock-run` nor any workflow ([#279](https://github.com/centurionarx/arx-harness/issues/279)). `sudo apt-get update -q` exited with code 100 because `packages.microsoft.com`, a source that the GitHub-hosted Ubuntu image configures, answered 403 and its index was no longer signed. `apt-get update` refreshes every configured source and fails when any of them fails, although every package the workflows install (`musl-tools`, `bubblewrap`, `wine`) comes from the Ubuntu archive. Five jobs ran a plain `apt-get update`: `native` in Landlock Run, `build-prebuilds` in Landlock Run Release, `sandbox-e2e` in Sandbox, `windows` in CI, and `wine-apt-cache` in CI Master.

## Decision

Every apt index refresh in `.github/workflows/` runs [apt-update-ubuntu-archive.sh](../../../../scripts/apt-update-ubuntu-archive.sh). The script runs `apt-get update` with `Dir::Etc::sourcelist` set to `/etc/apt/sources.list.d/ubuntu.sources` and `Dir::Etc::sourceparts` set to `/dev/null`, so apt reads only the deb822 file that lists the Ubuntu archive. `-` is not a special value for `Dir::Etc::sourceparts`: apt reads it as the directory `/etc/apt/-/`, which works only while that directory does not exist. apt removes the cached indexes of the sources it does not read, so the `apt-get install` that follows in the same step resolves packages from the Ubuntu archive only. The script fails with a message when the file is missing, because apt only warns about a missing source file, refreshes nothing, and the later install then reports an unrelated missing package.

`wine-apt-cache` had no checkout; it now checks out only the script through a sparse checkout. Landlock Run and Sandbox list the script in their `pull_request` path filters, and Landlock Run also lists it under `push`, so a change to the script runs the jobs that use it. Landlock Run Release builds on the same runners that Landlock Run tests, through the same matrix generator, and installs the same package from the same archive, so the published prebuilds do not change.

[ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) reads every workflow and fails on a `run` step that calls `apt-get update` or `apt update`, with or without a command prefix such as `sudo -E` or an environment assignment, a path, or options before `update`, also inside quotes such as `sh -c '...'` or `"$(...)"`; only the text an `echo` or `printf` prints does not count. It fails on a call to the script when the last checkout into the workspace root (no `path`, or `.`, `./` or `${{ github.workspace }}`) does not contain it: that checkout must be of the workflow's own repository, and a sparse checkout must select the script, in cone mode through a listed directory and with `sparse-checkout-cone-mode: false` through the last entry that names the script or a directory above it. It fails when a `push` or `pull_request` `paths` filter does not select the script or a `paths-ignore` filter excludes it, with globs and `!` patterns applied in order as GitHub applies them. It also pins the list of jobs that run the script.

## Alternatives considered

**Inline the apt options in each workflow.** Five copies of the same three options would drift, and the missing-file check would need repeating in each one. The script is one place to change when the runner image changes its source layout.

**Remove the third-party source files before the update.** This deletes files that other steps of the image may use and has to name each source the image ships; a new source added to the image would reintroduce the failure.

**Let the update fail and continue.** `apt-get update || true` also hides a failure of the Ubuntu archive itself, which then shows up as a missing package in the install.

**Re-run the failed job.** The project forbids re-running a job to make it pass, and a re-run leaves the next 403 to fail another pull request.

## Consequences

A failing third-party source on the runner image no longer fails these jobs. The workflows depend on the runner image listing the Ubuntu archive in `/etc/apt/sources.list.d/ubuntu.sources`, the default layout since Ubuntu 24.04; an image that moves it fails the step with a message that names the file. A package that CI later needs from a third-party source requires a separate refresh of that source and a change to the spec's list of jobs.
