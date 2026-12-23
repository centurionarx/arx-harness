# Agent Note: The release publish waits out the registry rate limit

Status: implemented

## Problem

The first npm publication of the `@arx-ai` scope created 3 native packages, 9 vendor packages, and then arx family packages in one account within about 35 minutes. After the 13th arx package, the registry answered every `npm publish` with `E429 Too Many Requests` and the message `rate limited exceeded`. `scripts/release/publish.ts` treated `E429` like `E409`: four attempts with backoffs of 2, 4, and 8 seconds. The four attempts spanned about four minutes, the limit outlasted them, and the run failed with 13 of 258 arx packages published. The registry does not publish the size or length of its window. Each recovery needed a person to dispatch the workflow again, and a family of 258 new packages can need several windows.

## Decision

**`E429` is classified apart from the short transient failures and is waited out until a per-run deadline.** `classifyPublishFailure` returns `rate-limited` for `E429`, `transient` for the codes that answer an uncommitted write, and `rejected` otherwise. A rate-limited write sleeps `--rate-limit-wait-minutes` and retries without consuming one of the four transient attempts. An `npm view` answered with `E429` waits under the same options and the same deadline, because the run reads the registry before every package and after every failed write; any other failed read except a missing version fails the run. `RateLimitDeadline` counts wall-clock time from the start of the run, so registry reads, rejected attempts, and publishes use it up as well as the waits. When the next wait would end after `--rate-limit-deadline-minutes`, the run fails with the counts published and skipped so far and states that a new dispatch skips published versions. Both options are required whole minutes, and the wait may not exceed the deadline. `release-publish.yml` and `release-vendor-publish.yml` pass 15 and 240 and set the publish job's `timeout-minutes: 360` explicitly; 360 minutes is the hosted-runner maximum, and the remaining 120 minutes cover setup and the publishes that follow the last wait. The publish time per package was estimated at about seven seconds, not measured; at 20 seconds per package the whole arx family still fits. [publish.spec.ts](../../../../scripts/release/publish.spec.ts) covers the classification, the deadline, and the retry loop of one tarball with the registry and the sleeps replaced.

## Alternatives considered

**Keep exponential backoff with more attempts.** Doubling from 2 seconds needs about 13 attempts to reach a two-hour wait and spends most of them inside the window. A fixed wait checks the registry at a predictable interval and makes the total cost readable from the two options.

**Bound the summed waits instead of wall-clock time.** Each rejected attempt takes about a minute because npm retries internally, and the publishes between waits take time too, so a sum of waits does not bound the job's duration. The job would reach the 360-minute runner limit and be cancelled during an `npm publish`, without the message that says how far the run got.

**Read `Retry-After`.** `npm publish` does not print the response headers, so the script would need its own registry client to read them. The publish path stays on the npm CLI, which owns authentication and the tarball upload.

**Leave the retry to a person dispatching the workflow again.** The publish step is already safe to repeat, but each window would need someone to notice the failure and dispatch again. One run that waits covers several windows without supervision.

**Apply the same change to `native/landlock-run/scripts/publish-release.mjs`.** The native family has three packages, which stay under any limit the registry showed. Its retry loop is unchanged.

## Consequences

- One dispatch can publish a family larger than one rate-limit window, waiting for up to 240 minutes.
- A run that reaches the deadline fails with a message that names how far it got; dispatching again resumes from the first unpublished version.
- A waiting arx publish holds the `Release-publish` concurrency group that the vendor publish shares, so a vendor dispatch waits for it, and GitHub keeps only one pending run per group: a third dispatch cancels the pending one.
- A permanent `E429`, such as a blocked account, now fails after up to 240 minutes instead of four.
- The registry reads were not rate limited in the observed incident, so the wait for a read is covered by tests with a replaced registry, not by an observed run.
