# Agent Note: The command picker opens on Enter and returns focus

Status: implemented

## Problem

The picker that `/model` and `/permission` open (`PopupSelectView` in `arx-client-ui-commands`) had two defects in the assembled Web composer ([issue #333](https://github.com/centurionarx/arx-harness/issues/333)):

- With the command menu closed, Enter on `/model` opened the picker and closed it at once. `SessionInputShell.submit()` dismissed the open popup after the machine dispatch, but adjudicating a bare `/model` opens the picker synchronously during that dispatch.
- Escape and a completed selection left focus on the page body. The controller called its `focusComposer` callback, which looked up a hook that only `CommandUiRuntime.bindComposerFocus` sets, and no production code called that method.

## Decision

- `submit()` dismisses the previous popup before the dispatch. The menu still freezes after it, once the phase is known.
- `PopupSelectView` records the focused control when the card opens, before the search input takes focus, and binds a callback that focuses that control again. `Modal` also returns focus to the control that opened it.

## Alternatives considered

**Bind the textarea from `InputBar`.** That needs a new composer-bar prop and a lookup of an optional service that may mount after the bar. The picker already mounts in the composer with the service in hand.

**Return focus from an effect cleanup and delete the hook.** That removes more code, but the controller could no longer distinguish Escape from an outside press, whose target takes the focus.

## Consequences

- Focus returns to the control that had it when the picker opened. In the shipped composer that is the message box, because the command menu and the send button do not take focus on a press.
- `apps/web/tests/command-picker-focus.e2e.ts` pins the picker, the focus, and the draft after each gesture.
