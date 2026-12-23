# Agent Note: The command picker opens on Enter and returns focus

Status: implemented

## Problem

The picker that `/model` and `/permission` open (`PopupSelectView` in `arx-client-ui-commands`) had two defects in the assembled Web composer ([issue #333](https://github.com/centurionarx/arx-harness/issues/333)):

- With the command menu closed, Enter on `/model` opened the picker and closed it at once. `SessionInputShell.submit()` dismissed the open popup after the machine dispatch, but adjudicating a bare `/model` opens the picker synchronously during that dispatch.
- Escape and a completed selection left focus on the page body. The controller called its `focusComposer` callback, which looked up a hook that only `CommandUiRuntime.bindComposerFocus` sets, and no production code called that method.

## Decision

- `submit()` dismisses the previous popup before the dispatch. The menu still freezes after it, once the phase is known.
- When the picker opens, `PopupSelectView` finds the textarea of the enclosing `[data-composer-card]`, the attribute that the command menu uses to recognize presses inside the composer, and binds a callback that focuses it. The lookup starts from a wrapper around the card and the risk confirmation, because the confirmation replaces the card, also when the view mounts again after a session switch.

## Alternatives considered

**Bind the textarea from `InputBar`.** That needs a new composer-bar prop and a lookup of an optional service that may mount after the bar. The picker already mounts in the composer with the service in hand.

**Return focus to the control that had it when the picker opened.** Enter on the Send button also opens the picker. A selection then clears the draft, which disables Send, and focus goes to the page body.

**Return focus from an effect cleanup and delete the hook.** That removes more code, but the controller could no longer distinguish Escape from an outside press, whose target takes the focus.

## Consequences

- Escape and a completed selection focus the message box, whichever control opened the picker. An outside press still leaves focus on its own target.
- `apps/web/tests/command-picker-focus.e2e.ts` pins the picker, the focus, and the draft after each gesture.
