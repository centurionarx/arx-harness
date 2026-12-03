/**
 * One Vitest budget for setups that build the identity, storage and native supervisor test fixtures; the Host and
 * Client test programs share it.
 */
import { COVERAGE_TEST_TIMEOUT_ENV, coverageTestTimeoutOptions } from '../../../scripts/coverage-partitions.ts'

/**
 * Budget for a Vitest case or hook that builds an identity fixture with password hashing or a seeded copy of one
 * (`identityHarness`, `storageHarness`, the browser fixture over a child-process server) or starts the native
 * supervisor fixture of `isolated-project-runtime`: the larger of the lane's `ARX_COVERAGE_TEST_TIMEOUT_MS` and 90 s,
 * so a contended lane can raise it and nothing lowers it. Such a setup takes a few seconds on an idle host and more
 * than 30 s under twelvefold CPU oversubscription. The policy is in
 * [one lane budget](../../../.agents/notes/implemented/testing/2026-09-05-one-budget-covers-a-case-its-polling-and-its-hooks.md).
 */
export const HARNESS_SETUP_TIMEOUT_MS = Math.max(
  coverageTestTimeoutOptions(process.env[COVERAGE_TEST_TIMEOUT_ENV]).testTimeout ?? 0, 90_000)
