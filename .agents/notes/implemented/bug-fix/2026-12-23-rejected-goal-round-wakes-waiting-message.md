# Agent Note: A rejected goal round wakes the message that waits with it

Status: implemented

## Problem

The goal round driver queues each round with `followup`, and its `agent/pre-step` listener rejects a round whose goal changed after the reservation. A rejection ends the agent's activity with `turn/end` reason `blocked`. That activity had already used the wake of every message in the inbox, so a user message that waited with the round got no answer until the user sent another one. Five sequences reached this state:

- The user sent a message while the round was in step admission, and the goal was then completed or blocked.
- The user sent or steered a message during maintenance such as compaction, and paused, cleared, or completed the goal.
- A round queued during maintenance stood behind a waiting message, and that message's turn was stopped, paused, cleared, or failed. The next message met the invalid round.
- A downstream listener rejected a valid round, and an observer of the blocked goal queued a user message.
- The user edited the goal, or paused and resumed it, during maintenance. The driver read its own rejection of the first round as a user cancel of the second one and paused the goal.

Three neighboring defects were in the same code. Editing a queued message while the agent was idle set a `competingQueued` flag that only an idle transition cleared, so a goal created afterwards did not start. The driver also queued a round, and thereby published `running`, while listeners were still receiving `idle`. Listeners registered after the driver, including the API proxy, received `running` first and `idle` last, so the browser showed a session as stopped while its goal round ran. A program stop that began just after the durability checkpoint settled refused the round's wake, and the driver recorded the goal as `blocked` with code `queue-failed`, so the next start found it blocked.

## Decision

- The driver records the round it rejected, including a round that a downstream listener rejected. When the agent is idle it starts the turn of what waits. For a queued message it queues the rejected round again and removes it at once: `followup` claims the head of the queue before it returns, so the message is claimed and the round only supplies the wake. A step claims all steered input together with the round, so the driver sends the last steered message again instead, which keeps the order.
- When another listener rejects the turn that the driver started for a waiting message, the driver puts the claimed input back in its original inbox positions if the goal is no longer armed. The message stays visible in the queue, as it did before this change, and starts with the next message. While the goal is armed, the next round's wake would claim the message again and a second rejection would discard it, so the driver leaves the first rejection in effect and the goal continues.
- A `turn/end` with any reason other than `blocked` clears the record. A user stop that overtakes the rejection leaves the inbox waiting, as every user stop does.
- A turn that ends as `blocked` releases a round that still waits behind the rejected input, whether the driver or another listener rejected it. The goal is not paused, because no one canceled that round, and the driver queues it again.
- Each idle transition removes the rounds that still wait. The activity that would have started them has ended, and the queue panel would show their prompt as a waiting message.
- `competingQueued` is removed. It kept a round from being queued behind a message sent during maintenance. Such a round is now queued, and its rejection wakes what waits.
- Each driver pass starts one microtask after its trigger, so every listener receives a status before the driver causes the next one.
- The driver starts no round while the root fiber unloads. A stopping program refuses agent wakes at once, while unloading reaches a plugin one microtask later for each bundle around it.

## Alternatives considered

**Wake the inbox after every `blocked` turn in the agent loop.** A listener that rejects a step for its own reason, such as an approval gate, relies on the pending input staying where it is. A goal round that such a listener rejects does wake the waiting message, because the round's goal is blocked at that point and starts no other turn; when the listener rejects that message too, the message returns to the queue.

**Disarm an armed goal and keep the rejected message.** One message that a prompt hook refuses would stop an unattended goal, and the next message would wait behind the refused one.

**Remove an invalid round as soon as its goal changes.** During step admission the round is already claimed, so there is nothing to remove. During maintenance the round can carry the only wake.

**Add an inbox wake method to `Agent`.** The driver is its only caller, and `followup` followed by `remove` has the same effect through the existing methods.

## Consequences

- The log gains an inserted and a removed `agent/inbox/spliced` event for each such wake. A steered message is removed and inserted again under the same id.
- A listener registered ahead of the driver that rejects a round without calling `next` hides that round from the driver, so the waiting message still waits and the goal is paused. Steered input from a source other than the user, such as a subagent report, waits as before.
- A listener that rejects a message which the user sent to an idle agent still discards it. That is the behavior of every rejected step, and this change does not alter it.
- The [goal round tests](../../../../packages/goal/goal-round-driver/tests/goal-round-driver.spec.ts) cover the five sequences, the edited queue, the order of steered input and of status events, a user stop that overtakes a rejection, and input that another listener rejects after the wake. The [assembled agent test](../../../../packages/examples/agent-spine-demo/tests/agent-core.spec.ts) stops a program at each microtask around the checkpoint and expects an active goal. The [browser scenario](../../../../apps/web/tests/queue-actions.e2e.ts) creates a goal over a restored message and shows the round that follows as running.
