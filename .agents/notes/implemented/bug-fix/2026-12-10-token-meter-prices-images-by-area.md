# Agent Note: The token meter prices images by area

Status: implemented

## Problem

[`estimateContent`](../../../../packages/llm/token-meter/src/estimate.ts) had no case for `image` blocks, so an image fell through to the branch for unknown merge-extended blocks and cost `BLOCK_OVERHEAD + ceil(JSON.stringify(block).length / 4)`. The serialized block is the durable attachment reference, not the pixels, so every image cost about 60 tokens: 59 for a 64x64 image and 61 for 1568x1568 or 4000x3000, varying only with the length of the id and file name. A provider bills a 1568x1568 image at about 1,600 tokens. `measure()` before the first provider usage anchor, signed surface deltas after it, `contextPressure.projectedTokens`, `contextBreakdown.messageTokens`, and the compaction shadow prices all underpriced image content by more than an order of magnitude ([issue #247](https://github.com/centurionarx/arx-harness/issues/247)).

## Decision

- `estimateContent` prices `image` blocks explicitly, including images nested in `tool-result` content: `min(ceil(width / patchPixels) * ceil(height / patchPixels), maxTokens) + BLOCK_OVERHEAD`, from the attachment's intrinsic `width` and `height`.
- The two numbers are `TokenMeterConfig` fields, `imagePatchPixels` (default 28) and `imageMaxTokens` (default 1568), validated by [`resolveConfig`](../../../../packages/llm/token-meter/src/config.ts) as positive integers. Unknown keys still fail at load. The defaults are the standard-resolution figures of the [Claude vision documentation](https://platform.claude.com/docs/en/build-with-claude/vision): one token per 28x28 patch, capped at 1568 tokens.
- The service resolves the pricing once in a private field. The same value prices `measure()`, `estimateMessage()`, and the two surface-folding projection units, which are now built per service instance by `createContextPressureProjectionDefinition(pricing)` and `createContextBreakdownProjectionDefinition(pricing)`. Compaction producers already price shadowed ranges through the service, so their logged shadow prices use the same pricing.
- `contextPressure` moves to state version 5 and `contextBreakdown` to version 3, so persisted checkpoints that folded images at the old price are discarded and refolded from the log. The refold reprices appended images but not the shadow prices already logged by compaction.
- A replacement subtracts the logged shadow price, which can exceed the current price of the replaced range when the pricing changed after it was logged. `addSurfaceDelta` in [`surface-projection.ts`](../../../../packages/llm/token-meter/src/surface-projection.ts) stops both projected surface totals at zero, so the non-negative state and view schemas keep validating in `snapshot()` and checkpoint restore.

## Alternatives considered

**One fixed token count per image.** It needs one configuration field, but a small icon would cost as much as a full screenshot. Area pricing with a cap is as cheap to compute and follows how current providers bill.

**Price from the request version's dimensions.** Adapters downscale images to their route's `ImageRequestPolicy` when they build a request, so the request version is the exact input. The meter has no model route and sees only the durable master reference; the cap approximates the downscaling without coupling the meter to adapters.

**Per-route pricing tables (patch size for one provider, 512-pixel tiles for another).** The meter is deliberately route-independent, and a provider usage anchor replaces the estimate once a request reports usage. A table would add a provider dependency for the interval before that anchor only. A deployment that targets another provider sets the two values in `cordis.yml`.

**Keep the meter configuration-free and hard-code the price.** The repository forbids hard-coded tunables in plugins: the right values depend on the deployment's provider and model tier, such as a high-resolution tier that allows more than 1568 tokens per image.

## Consequences

- Image content now dominates the heuristic the way it dominates the provider bill, so automatic compaction sees image-heavy sessions before the next provider usage report instead of after an overflow.
- Pricing stays approximate: a provider that tiles differently, or a text-only route that replaces each image with a short text placeholder, differs from the estimate until the next usage anchor.
- Recorded figures keep their pricing. Shadow prices logged before this change priced each image at about 60 tokens, and those logged under other configured pricing keep that pricing. For sessions with compacted or pruned images, the projections' message figures differ from `measure()` by the price difference of those images, higher for large images and lower for small ones, with the totals stopped at zero; `measure()` reprices from the log.
- A text-only route replaces each image with a short text placeholder, so the default pricing overestimates it until the next usage anchor. The adapter's request-image handle text beside each image is not priced.
- The [package tests](../../../../packages/llm/token-meter/tests/token-meter.spec.ts) pin default, configured, capped, and invalid pricing; the [projection tests](../../../../packages/llm/token-meter/tests/context-breakdown-projection.spec.ts) pin that the projection and `measure()` agree on configured image prices, including a nested image, and that a shadow price above the current price leaves zero totals that `snapshot()` and checkpoint restore accept; the [Loader test](../../../../packages/llm/token-meter/tests/loader-composition.spec.ts) loads the pricing from YAML.
