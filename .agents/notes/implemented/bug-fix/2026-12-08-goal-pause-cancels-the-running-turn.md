# Agent Note: Pausing a goal cancels the running turn

Status: implemented

## Problem

A human pauses a goal through the Web goal bar, the `goal.pause` API, or `/goal pause`. All three called `GoalService.pause`, which only wrote the `paused` phase and disarmed continuation. The running turn was untouched, so the work the human had just paused went on until that turn ended by itself.

In a direct human turn the pause could also be undone. The [goal tools](../feature/2026-07-19-model-facing-goal-tools.md) allow `update_goal` `resume` when the open turn holds a direct human message, and the message that opened the turn satisfies that rule although the human wrote it before pausing. With the real agent loop, a turn that created a goal and was paused through the Remote endpoint went on to call `get_goal` and `update_goal` `resume`, ended `completed`, left the goal `active` and `armed`, and the [round driver](../feature/2026-07-19-same-session-goal-round-driver.md) then admitted round 1. During an automatic goal round the model could not resume, because round authority covers only `complete` and `blocked` and the paused revision no longer matched, but the round still ran to its end.

## Decision

- [`GoalService.pause`](../../../../packages/goal/goal/src/index.ts) commits the pause and then, when the agent is `running` and is a runtime root, calls `agent.cancel({ kind: 'user' }, { keepInbox: true })`. The pause commits first, so a stale ref rejects without cancelling anything. The agent loop starts no tool call and no model request after the abort, and the turn ends `aborted` with the `user` cause.
- `GoalService.pauseKeepingTurn` is the phase-only transition, with the behavior `pause` had before this decision. Its two callers are the model's `update_goal` `pause`, which executes inside the turn that must report the result, and the round driver, which pauses a cancelled round at quiescence. A plugin outside this repository that calls `pause` from inside a running turn of a root agent now ends that turn; to pause and continue it calls `pauseKeepingTurn`.
- The cancellation records the `user` cause, so a caller of `pause` acts for a human control.
- The `goal/changed` notification of a cancelling pause carries the live-only flag `cancelsRunningTurn`. The [round driver](../../../../packages/goal/goal-round-driver/src/index.ts) otherwise answers an `aborted` turn by pausing the goal of a cancelled round, or by disarming, at the next idle edge. With the flag set it leaves that cancellation to the pause until the next idle edge. A human who pauses and then resumes while the cancelled turn is still ending therefore keeps an active, armed goal, and the driver reserves the next round.
- The cancelling verb keeps the name `pause` and the `@Remote('pause')` export. The Web goal bar, the API proxy's `goal.pause`, and `/goal pause` therefore receive the new behavior without a change to their own call sites, and a future caller that pauses on a human's behalf receives it by default.
- The cancellation targets whatever turn the root agent is running. That includes a human turn unrelated to the goal: the service cannot tell whether a turn is working toward the objective, and the turn that created the goal is a human turn. Pending inbox input stays queued, which matches the Web stop control.
- The Client [connection fixture](../../../../packages/client/connection/src/client/fixture.ts) used for standalone UI development mirrors the host: an accepted `goals/pause` interrupts its replayed turn.
- A live child agent keeps its turn, which its parent owns. The test is the live ownership graph (`ctx.agents.roots()`), the one the goal tools use for human authority. The Web cancel request applies a wider test: it also refuses a session whose header records a subagent origin, even when no live parent owns it.
- No durable marker records who paused. Once the running turn is cancelled, the existing rule is sufficient: the model can call `resume` only in a later turn that holds a direct human message, and that message was admitted after the pause.

## Testing

[`user-pause.spec.ts`](../../../../packages/goal/goal-round-driver/tests/user-pause.spec.ts) mounts the real agent loop, goal service, goal tools, `/goal` command, and round driver with only the model scripted. For both the Remote `pause` endpoint and `/goal pause` it proves that a pause during the human turn that created the goal aborts that turn before the scripted `get_goal` and `resume` calls run, and that a pause during an automatic round aborts the round and schedules no further one. It also proves that the model's own `pause` leaves its turn running, that a later direct human turn can still resume the goal, and that a human resume issued while the cancelled round or human turn is still ending stays in effect. The first four cases fail on the previous implementation. The goal service suite covers the idle, stale-ref, child-agent, and turn-keeping branches.

The keyless Web journey [`goal-pause-running-turn.e2e.ts`](../../../../apps/web/tests/goal-pause-running-turn.e2e.ts) boots the shipped Web composition, replays one model call that creates a goal and holds the next model call open, clicks the goal bar's pause control in a real browser, and pins the session log projection and the paused goal bar.

## Alternatives considered

- **Mark the pause as the user's in `goal/change` and make `resume` require a human message after it.** Rejected. The strict decoder accepts an exact field set, so a new field makes earlier builds refuse later logs and changes both SDK projections. After the cancellation the marker has no observable effect, because no tool call of the cancelled turn can run and every later human message follows the pause in the log. It would not cover a human message queued before the pause either; that message runs as its own later turn under either design.
- **Add a separate cancelling verb and keep `pause` phase-only.** Rejected. Every human entry point would need to switch to the new verb, and an entry point that kept calling `pause` would silently keep the defect.
- **Cancel only automatic goal rounds.** Rejected. The turn that creates a goal is a human turn, and it is the turn in which the model can resume.
- **Have the Web client send a pause and then a cancel.** Rejected. The two requests are not atomic, and each command adapter would repeat the sequence.
- **Clear the inbox with the cancellation.** Rejected. A goal pause would then discard messages the human queued for later turns.

## Consequences

- A human pause stops the agent's work at once on all three entry points, and the model cannot resume the goal in the turn that was running.
- A human turn unrelated to the goal is cancelled too when the goal is paused while it runs. Its queued follow-ups stay queued until the next waking input.
- Later requests carry what any user cancellation leaves: the interrupted assistant message and the recovery results of its unfinished tool calls.
- While the pause owns the cancellation, the driver ignores every `aborted` ending until the next idle edge. A stop request issued after a pause and a resume, while the cancelled turn is still ending, therefore does not disarm the goal: it stays active and armed and the next round starts. Telling that stop apart needs a signal the agent does not publish.
- The pause cancels only the root agent's own running turn. With the root idle and a background subagent still running, the pause cancels nothing.
- The meaning of `pause` changed for every caller: a plugin that pauses from inside a turn that must continue calls `pauseKeepingTurn`, because `pause` ends that turn.
- `complete`, `clear`, and `edit` from a human control still leave the running turn untouched. After a clear in a direct human turn the model can create a goal again. That behavior is outside this decision.
