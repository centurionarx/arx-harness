# Agent Note: Switching workspace keeps every draft

Status: implemented

## Problem

Picking a workspace in the blank-session composer moves its draft and images to the target session ([issue #358](https://github.com/centurionarx/arx-harness/issues/358)). `selectWorkspace` in `arx-client-ui-conversation` moved them without checking either side:

- When Enter started a send while the new session was still being created, the target received a copy of the content being sent. After a failed send the images were in both sessions and the source had lost its text.
- A target that already held a draft lost it. A draft stored by an earlier page was lost too, because the composer reads the stored draft only when its view mounts.
- A reference in the draft arrived as its visible label, without its identity, and would have been sent as plain text.
- A draft moved to a session whose view had not mounted was not stored until its next edit, so a page reload erased it.

## Decision

- The first pick that meets a send in flight is refused: the composer shows a notice, the view restores the workspace label, and the sending session stays open, where the result of the send appears. `selectWorkspace` reads the send after the connection, because Enter can start it while the connection is pending.
- The refusal lasts for one pick. A later pick during the same send opens the target and leaves the content in the sending session. A send that fails, is cancelled, or succeeds also ends the refusal and withdraws its notice, because the composer shows its latest notice again each time its view mounts.
- Only the latest pick acts. A pick superseded while its connection is pending neither opens its session nor counts as the later pick.
- The composer view writes the current draft to the store when it mounts, and the store keeps following the input machine after the view unmounts. A moved draft is therefore stored, and a send that succeeds after the user left clears its stored text. The input machine exposes the attempt in flight, whose identity tells one send from the next.
- The draft and images move only to a session with no draft, no stored draft, and no images. Otherwise each session keeps its own. A reference moves as the text that the store keeps for it, which still sends as a reference.

## Alternatives considered

**Open the target and leave the content behind.** A failed send then shows no error and no content in the open session.

**Release the refusal after a time limit.** A prompt request already ends at the RPC client's timeout. A command such as `/goal` can run for minutes, and a limit would add a setting for a case that a second pick covers.

**Append the source draft to the target's.** Two unrelated drafts would become one message.

## Consequences

- A switch to a session that holds a draft no longer carries the current text; it stays in the session that was left.
- The workspace button belongs to the blank conversation, so it is gone once an ordinary message is sent, also when that send fails. A later pick is therefore possible only while a slash command is recognized or runs; after an ordinary message the user leaves through the sidebar, which moves no draft.
- `apps/web/tests/workspace-switch-during-send.e2e.ts` pins the composers, the notice, a reload after a move, and a command that succeeds after the user left. The package tests cover a send that fails, is cancelled, succeeds, or does not settle, a claimed command, and the three kinds of occupied target.
