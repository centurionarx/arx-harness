# Agent Note: A restart keeps and shows the message queue

Status: implemented

## Problem

A message queued behind a running turn is durable: the session log holds it as an `agent/inbox/spliced` event, and the resumed agent's `Inbox` restores it from the log. A user still lost the queue on every restart, for two reasons.

After a crash or a kill, the log held the queue but the browser did not show it. The API proxy sent `session/queue` in two cases only: when a mux stream opened, for agents already live, and after each later splice. A session opened after a restart resumes its agent while the stream is already open, and restoring the inbox appends no splice. The next message the user sent started a turn for the older, invisible one first.

After Ctrl+C or SIGTERM, the log no longer held the queue. The launcher disposes the root context, which disposes every agent, and disposal canceled each agent without `keepInbox`. The log of a real `arx web` process that received SIGINT ended with a canceled splice for the queued message, both during a turn and while idle.

## Decision

- The mux stream's `session/created` listener sends the session's pending inbox after its `session/subscribed` frame, through the same function that builds the baseline of a new stream. The agent loop enters the agent in its registry before it announces the session, so the listener finds the agent and its restored inbox. A session with nothing pending sends no frame, as in the baseline.
- Agent disposal passes `keepInbox` when the root fiber is unloading. The root fiber unloads only when the whole program stops. Archiving a session, closing one agent, and reloading a plugin leave the root fiber active, so they clear the queue as before.
- A session whose header has `origin: 'subagent'` is cleared in every case. Its pending input belongs to its parent, and the continuation manager reports an ended child from what its log canceled.
- A `disposed` cancel drops a latched wake even when it keeps the inbox. Without that, the driver tries to start a turn for the preserved input during teardown, the agent registry refuses it, and the agent never becomes idle.
- The goal round driver cancels its own running round when it unloads. It passes `keepInbox` under the same root-fiber condition, because it unloads before the agent does and its cancel would otherwise clear the messages queued behind the round.
- Only the goal round driver's current reservation may wait in the inbox. The driver removes every other pending round when a session starts and whenever a message enters the inbox, before that message can start a turn. Step entry rejects a round without a reservation, and the rejection ended the turn that the user's message had started, without a model request. A round can lose its reservation through a restart, a reload of the plugin, or a stop, pause, or provider error while it waits behind another message. A preserved queue makes these cases reachable after a program stop; a crash or a stop within one process already reached them.
- A restored queue does not start by itself. It waits for the next input that starts a turn, such as a message the user sends or a schedule that falls due; editing or removing a queued message starts nothing.
- `packages/host/apiproxy/src/api-proxy.ts` and `packages/core/agent-loop/src/index.ts` are frozen for the GL4-04 calibration; the owner released each of them for this defect.

## Alternatives considered

**Send the queue from an `agent/created` listener.** It fires after `session/created`, so the order would hold. It would be a second subscription for a fact the existing listener can already read, and an exception thrown there refuses the agent's publication.

**Read the queue from session history in the client.** The client would fold `agent/inbox/spliced` events beside the Host's projection of the same events, and a history page can start after the splice that queued the message.

**Keep the inbox on every disposal.** Archiving a session would then leave messages that a later unarchive runs, and an ended subagent would report `completed` with work it never ran.

**Tell the agent loop about the stop from the launcher.** A new service or event would carry a fact the root fiber's state already states, and every other launcher would have to send it.

**Remove a goal round where each path drops its reservation.** Stop, pause, provider error, reload, and restart are separate paths, and a missed one leaves the next message unanswered. The insertion of that message is the one point they share.

**Start the restored messages without a user action.** A restart would then call the model with no one present.

## Consequences

- The restored queue appears when the session is opened, because opening it resumes the agent. A session that is not opened shows nothing about its queue.
- Steering and injected context that no step had claimed are preserved with the queue and enter the next turn. The browser shows restored steering as pending messages in the conversation; it does not show injected context before that turn.
- A message that a turn claimed but had not yet recorded when the program stopped is not restored, as after a stop.
- The rule applies wherever the stop itself disposes the agents. Two surfaces close their sessions first and still clear the queue: the ACP server cancels each session when its connection closes or its plugin unloads, and the SDK server's `shutdown` request disposes each session while the root fiber is active.
- The [proxy test](../../../../packages/host/apiproxy/tests/api-proxy-queue.spec.ts) covers the frame order, both placements, and a session with nothing pending. The [cancellation tests](../../../../packages/core/agent-loop/tests/cancel.spec.ts) cover a program stop, one agent's disposal, an unloaded agent loop, a subagent, and a latched wake. The [goal round tests](../../../../packages/goal/goal-round-driver/tests/goal-round-driver.spec.ts) cover a message queued behind a round, for a program stop and for an unload of the driver alone, and a message sent after a round lost its reservation through a program stop, a crash, a reload of the plugin, a user stop, and a goal pause. The [terminal test](../../../../apps/cli/tests/ctrl-c-queue.spec.ts) presses Ctrl+C in a pseudo-terminal running the shipped web composition, on Linux and Windows, and reads the queue from the next process. The [browser scenario](../../../../apps/web/tests/queue-actions.e2e.ts) opens a stored session with a queued message, shows it, and removes it.
