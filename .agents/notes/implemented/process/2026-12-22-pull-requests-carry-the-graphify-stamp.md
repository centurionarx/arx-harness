# Agent Note: Pull requests carry the Graphify stamp

Status: implemented

## Problem

The [mandatory lifecycle](2026-10-03-mandatory-graphify-task-refresh.md) is an instruction to agents. Nothing outside the agent's own report shows whether the refresh ran after the last code change, so a pull request can enter review with an architecture graph of older code.

## Decision

A successful refresh prints a [stamp](../../../../.arx/integrations/graphify/stamp.mjs): a hash of the paths and Git blob ids of the code files that the branch changes against its merge base with `origin/master`. The author pastes it into the pull request body. [Issue policy](../../../../.github/issue-management/policy.mjs) computes the stamp from GitHub's list of changed files and fails a ready human pull request to the default branch whose body lacks it.

The refresh reads the stamp before the extraction starts and prints none while code is uncommitted, so the stamp always names code that the graph includes. A clone that cannot compare with `origin/master` still refreshes and prints the reason instead of a stamp.

Issue policy already runs on every body edit, needs no dependency installation, and takes its code from the default branch, so a pull request cannot weaken the check that judges it.

## Alternatives considered

**Regenerate the graph in CI.** Rejected because `.artifacts` is not versioned: CI would refresh its own graph and pass for an author who never ran the refresh.

**Version the graph or a stamp file.** Rejected because every open code pull request would conflict with every other one, and the repository keeps no generated architecture graph.

**Hash all code in the repository.** Rejected because each merge of master would invalidate the stamp of every open pull request although its own files did not change.

**Stamp a stacked pull request against its own base.** Rejected because the refresh would need the base branch as an input. The check applies from the first event after the base becomes `master`, and the upper pull request brings the new master before it lands.

## Consequences

An author refreshes and updates the body after each push that changes the pull request's code. The check needs seconds and adds no job. Pull requests that were open when this rule landed need a stamp at their next event.

The stamp proves that a refresh finished for the changed code. It does not prove that anyone consulted the graph, and an author can compute the hash without a refresh: the check catches omission, not deception. GitHub lists at most 3,000 changed files, so a larger pull request cannot match its stamp and must be split. `gh stack merge` lands the layers of a stack together, so an upper layer that never had `master` as its base is not checked. JSON is not stamped, because a version bump rewrites every package manifest.

## Verification

The [policy tests](../../../../.github/issue-management/policy.test.mjs) reject a missing stamp and the stamp of an earlier commit, accept the current one, and keep drafts, bots, stacked pull requests, and changes without code exempt. One test runs the pull request snapshot and all its validations against a stubbed API with two pages of files. A temporary Git repository checks that the local stamp equals the one computed from GitHub's file entries for added, changed, renamed, and deleted files, survives a merge of master, and changes with the next commit. For 23 open pull requests, the stamp computed from a checkout equaled the stamp computed from the GitHub API.
