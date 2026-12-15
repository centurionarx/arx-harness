#!/usr/bin/env bash
set -euo pipefail

# Refreshes only the Ubuntu archive indexes on a GitHub-hosted Ubuntu runner.
# A plain `apt-get update` also refreshes every third-party source the runner
# image ships, such as packages.microsoft.com, and an error from any of them
# fails the step, although every package CI installs comes from the Ubuntu
# archive. apt drops the cached indexes of the sources it skips, so a later
# `apt-get install` in the same job resolves packages from the Ubuntu archive
# only. Rationale: .agents/notes/implemented/process/2026-12-11-ci-apt-refreshes-only-the-ubuntu-archive.md
readonly UBUNTU_SOURCES='/etc/apt/sources.list.d/ubuntu.sources'

# apt only warns about a missing source file and then refreshes nothing, which
# surfaces later as an unrelated "Unable to locate package" error.
if [[ ! -f "$UBUNTU_SOURCES" ]]; then
  echo "apt-update-ubuntu-archive: ${UBUNTU_SOURCES} is missing; this runner image does not list the Ubuntu archive in the deb822 file this script reads" >&2
  exit 1
fi

sudo apt-get update -q \
  -o Dir::Etc::sourcelist="$UBUNTU_SOURCES" \
  -o Dir::Etc::sourceparts=/dev/null
