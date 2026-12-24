# Agent Note: A scrollport resize is not reader input

Status: implemented

## Problem

The browser scenario of the resident question composer sometimes failed with a "Back to bottom" button that nobody caused and that never went away. The scenario shrinks the window from 900x520 to 900x440 and 900x380 while the transcript is pinned to its floor, then restores 1680x1000. With four parallel workers and a throttled CPU, 9 of 48 runs failed, always with the same positions.

The transcript was at 372 of 372. A message row re-wrapped and lost 24 px, so the browser clamped the position to the new floor of 348. Before that scroll event was delivered, the window shrank by 80 px, which moved the floor to 380. ChatView then received one scroll event with the position 348, the ledger at 372 and the floor at 380. [The observed-top ledger](2026-08-06-reader-scroll-attribution-observed-top-ledger.md) attributes every position other than `min(ledger, floor)` to the reader, and 348 is 32 px above the floor, beyond the follow threshold, so follow was released. At 1680x1000 the whole transcript fits, no further scroll event exists, and the button stays. The defect is in the product: a window resize, or a mobile keyboard, can stop a streaming transcript from following its tail.

## Decision

ChatView records the scrollport's client height in its `ResizeObserver` callback, and the observer now also observes the scrollport. A scroll event that arrives while the client height differs from the recorded one belongs to the resize, so it preserves the current ownership state. The browser delivers scroll events before resize observations in a rendering update, so the recorded height is still the old one at exactly those events. The observer callback that follows records the new height and moves a pinned transcript to its floor.

## Alternatives considered

- **Compare the width as well.** Opening or closing a pane animates the width for 0.3 s, so every scroll event in that time would belong to a resize, and a wheel turn or a PageUp made meanwhile would be lost. The misread position comes from a floor that a height change moves.
- **Compare the position with every floor seen since the last delivery.** The intermediate floor of 348 is never visible to the component: it exists only inside one layout pass of the browser.
- **Release follow only when overflow remains.** It hides the button at the final size but leaves the transcript unpinned, so the next streamed row does not follow.
- **Wait longer in the scenario.** The state does not recover, because no scroll event follows; a longer wait fails later.

## Consequences

A reader's own scroll that shares a rendering update with a height change does not release follow; the next scroll event at a settled height does. While the height changes on every frame, as when a mobile keyboard slides in, a pinned transcript keeps following. Reflows that shrink and regrow the content without a height change keep the accepted behavior of the ledger note.

## Verification

A unit case in [chat-view.client.spec.tsx](../../../../packages/client/ui-conversation/tests/chat-view.client.spec.tsx) delivers the recorded positions with a changed client height, and fails against the previous attribution. It also proves that the next scroll event at the settled height is attributed to the reader again. A second case proves that a reader scroll during a width change releases follow. Under the load that produced 9 failures in 48 runs, the scenario passed 53 of 53 runs with the change. The [browser scenario](../../../../apps/web/tests/question-composer.e2e.ts) now asserts after each resize that the transcript is at its floor without the button. The overlap of the two layouts within one update cannot be forced from the browser test, so the unit case is the deterministic regression.
