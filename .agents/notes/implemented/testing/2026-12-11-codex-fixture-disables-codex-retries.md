# Agent Note: The Codex real-product fixture disables Codex retries

Status: implemented

## Problem

The `windows node 24 / native complete` lane failed [real-product.spec.ts](../../../../packages/subagent/subagent-codex/tests/real-product.spec.ts) in `reports a real service failure and an early app-server exit safely`: the case ran 76.3 s against its 60 s budget, on a pull request that does not touch the package ([issue #259](https://github.com/centurionarx/arx-harness/issues/259)). In the same run the dangerous-bypass case took 20.7 s, against 2.0–3.7 s in the 12 earlier native Windows runs measured for [pull request #198](https://github.com/centurionarx/arx-harness/pull/198), so the runner was slow, but the service-failure case had only about twice its normal duration as headroom.

The case scripted one HTTP 503 response. Codex 0.147.0 retries a failed Responses request four times inside one stream attempt and repeats the stream attempt five times, with a growing backoff before every retried request. Measured on Linux with request timestamps from the fixture, the case sent 30 requests over 24.5 s: 6 groups of 5. The fixture answers every request after the end of its script with HTTP 500 `fixture script exhausted`, so 29 of the 30 responses came from that fallback, and the `internalServerError` category the case asserts came from the fallback rather than from the scripted failure. With retries disabled, the scripted 503 alone reaches the diagnostic as `other`.

## Decision

The Codex configuration that the fixture writes sets `request_max_retries = 0` and `stream_max_retries = 0` on the fixture provider, for every case in the file. The fixture answers each request with its next scripted behavior and answers a request after the last one with HTTP 500, so a retry would consume an answer the script holds for a later request. The fixture's `close()` rejects when any such request arrived and names it, so the test fails even when Codex hides the extra request. The service-failure case scripts HTTP 500, which Codex reports as `internalServerError`, and asserts that the fixture received exactly one request, so the asserted category comes from the scripted response, which also carries the secret that the sanitization assertions look for.

The case keeps its 60 s budget. Re-enabling the retries fails the request-count assertion (`got 30`). The other six cases in the file consume the same scripted behaviors with and without retries, because none of them reaches the end of its script.

## Alternatives considered

- **Raise the case budget.** The earlier proposal in [pull request #198](https://github.com/centurionarx/arx-harness/pull/198) measured 150 s floors and was closed without merging; a larger budget keeps 25 s of backoff that the case does not assert and leaves the category tied to the fallback response.
- **Keep the 503 and assert `other`.** `other` is Codex's catch-all category, so the assertion would not show that a named category crosses the app-server and the Provider; HTTP 500 produces the named `internalServerError`.
- **Disable retries only for the service-failure case.** The other cases do not exhaust their scripts today, but a future case that does would again replace its failure with the fallback after the backoff; one configuration for the file removes retry-driven requests beyond the script in every case.

## Consequences

The service-failure case takes about 0.3 s on an idle 4-core Linux host, 0.9–1.6 s with 48 busy loops on the same host, and 1.8 s on the native Windows lane, against 27.4–29.1 s on that lane before. The real-product tier no longer exercises Codex's retry loop. Codex owns that behavior, and the Provider only reads the failed turn's `codexErrorInfo`, which the package tests pin for every variant. With Codex's default retries, a script of 40 HTTP 503 responses, standing in for a persistent service failure, produced 30 requests over 24.9 s and the category `other`. A case that needs a retry would have to script the retried responses and set its own retry count. A future case whose Codex sends more requests than it scripts still receives the fixture's HTTP 500 fallback, which Codex reports as `internalServerError`, and the fixture then fails the test at close.

## Related

[Windows-lane tests shed measured work instead of raising budgets](2026-09-30-windows-lane-tests-shed-measured-work.md) records the same approach for the dangerous-bypass case in this file. [Product subagent failure facts](../feature/2026-08-18-product-subagent-failure-facts.md) owns the diagnostic categories this case asserts.
