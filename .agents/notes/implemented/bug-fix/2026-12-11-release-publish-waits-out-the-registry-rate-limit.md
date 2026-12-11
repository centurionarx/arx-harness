# Agent Note: The release publish waits out the registry rate limit

Status: implemented

## Problem

The first npm publication of the `@arx-ai` scope created 3 native packages, 9 vendor packages, and then arx family packages in one account within about 35 minutes. After the 13th arx package, the registry answered every `npm publish` with `E429 Too Many Requests` and the message `rate limited exceeded`. `scripts/release/publish.ts` treated `E429` like `E409`: four attempts with backoffs of 2, 4, and 8 seconds. The four attempts spanned about four minutes, the limit outlasted them, and the run failed with 13 of 258 arx packages published. The registry does not publish the size or length of its window. Each recovery needed a person to dispatch the workflow again, and a family of 258 new packages can need several windows.

## Decision

**`E429` is classified apart from the short transient failures and is waited out against a per-run budget.** `classifyPublishFailure` returns `rate-limited` for `E429`, `transient` for the codes that answer an uncommitted write, and `rejected` otherwise. A rate-limited write sleeps `--rate-limit-wait-minutes` and retries without consuming one of the four transient attempts. `RateLimitBudget` charges every wait in the run against `--rate-limit-budget-minutes`; when the next wait would pass the budget, the run fails with the counts published and skipped so far and states that a new dispatch skips published versions. Both options are required whole minutes, and the wait may not exceed the budget. `release-publish.yml` and `release-vendor-publish.yml` pass 15 and 300 and set the publish job's `timeout-minutes: 360` explicitly, so the budget stays inside the job limit with time left for setup.

## Alternatives considered

**Keep exponential backoff with more attempts.** Doubling from 2 seconds needs about 13 attempts to reach a two-hour wait and spends most of them inside the window. A fixed wait checks the registry at a predictable interval and makes the total cost readable from the two options.

**Read `Retry-After`.** `npm publish` does not print the response headers, so the script would need its own registry client to read them. The publish path stays on the npm CLI, which owns authentication and the tarball upload.

**Leave the retry to a person dispatching the workflow again.** The publish step is already safe to repeat, but each window would need someone to notice the failure and dispatch again. One run that waits covers several windows without supervision.

**Apply the same change to `native/landlock-run/scripts/publish-release.mjs`.** The native family has three packages, which stay under any limit the registry showed. Its retry loop is unchanged.

## Consequences

- One dispatch can publish a family larger than one rate-limit window, for up to 300 minutes of waiting.
- A run that reaches the budget fails with a message that names how far it got; dispatching again resumes from the first unpublished version.
- A publish job can occupy a runner for up to six hours while it waits.
- A permanent `E429`, such as a blocked account, now fails after 300 minutes instead of four.
