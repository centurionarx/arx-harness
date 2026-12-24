# Agent Note: The command picker closes when focus leaves it

Status: implemented

## Problem

The card that `/model` and `/permission` open (`PopupSelectView` in `arx-client-ui-commands`) handled Escape in its own key handler and closed only on Escape, on a selection, or on a pointer press outside it. Any other way of losing focus left the card open without a working Escape: Tab moved focus to the composer, a press on a row or on the card's padding moved it to the page body, and the Retry button took focus with it when it unmounted.

## Decision

- A control outside the card that takes focus dismisses the card and keeps focus, as an outside pointer press already did. The composer's model menu (`ModelSelect`) also closes when focus leaves it.
- The rule reads `focusin` on the document, so it holds when focus reaches that control from the page body after a press on card content. Losing focus without a new target, such as a window losing focus, keeps the card open.
- Escape listens on the document while the card is open, as `Menu` and `Modal` do. The listener is absent while a risk confirmation replaces the card, because the confirmation dialog owns Escape then.
- The search input takes focus again when the options load changes state, which covers the Retry button that unmounts when the load restarts.

## Alternatives considered

**Trap Tab inside the card.** The card is not a modal dialog: it has no mask, and a pointer press outside already closes it. A trap would give the keyboard a different rule from the pointer.

**Close on the Tab key.** A key handler would close the card before Tab could reach the Retry button, and would miss focus moved by assistive technology.

**Handle `blur` on the card.** After a press on a row or on plain card text, focus is already on the page body. The next Tab gives the card no blur event, so the card would stay open.

## Consequences

- Tab during a selection that is still being applied closes the card, as an outside press does: the command token stays in the draft, and a late failure is reported only in the console.
- `apps/web/tests/model-command-popup.e2e.ts` pins the picker state and the focus after each gesture in the shipped composition.
