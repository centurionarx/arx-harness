/**
 * One Vitest budget for setups that build the identity, storage and native supervisor test fixtures; the Host and
 * Client test programs share it.
 */
import { COVERAGE_TEST_TIMEOUT_ENV, coverageTestTimeoutOptions } from '../../../scripts/coverage-partitions.ts'

/**
 * Budget for a Vitest case or hook that builds an identity fixture with password hashing (`identityHarness`, or
 * `storageHarness` without a seeded root), starts the browser fixture's child-process server over the global identity
 * seed, or starts the native supervisor fixture of `isolated-project-runtime`: the larger of the lane's
 * `ARX_COVERAGE_TEST_TIMEOUT_MS` and 90 s, so a contended lane can raise it and nothing lowers it. A case that only
 * copies a seeded `storageHarness` root keeps the lane's budget. Such a setup takes a few seconds on an idle host and
 * more than 30 s under twelvefold CPU oversubscription. The policy is in
 * [one lane budget](../../../.agents/notes/implemented/testing/2026-09-05-one-budget-covers-a-case-its-polling-and-its-hooks.md).
 */
export const HARNESS_SETUP_TIMEOUT_MS = Math.max(
  coverageTestTimeoutOptions(process.env[COVERAGE_TEST_TIMEOUT_ENV]).testTimeout ?? 0, 90_000)
