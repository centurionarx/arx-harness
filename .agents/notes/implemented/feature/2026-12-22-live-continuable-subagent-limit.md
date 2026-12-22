# Agent Note: Live continuable subagent limit

Status: implemented

## Problem

The shipped `subagent` tool starts continuable background children by default and returns as soon as the child accepts its prompt. The agent loop's `maxParallelToolCalls` therefore releases the call immediately, the job registry's [per-owner limit](../bug-fix/2026-08-11-bounded-background-job-admission.md) does not see the child because it is not a job, and `maxDepth` limits nesting but not quantity. One agent could keep any number of children running, each spending model requests.

## Decision

`SubagentRuntime` has the config field `maxLiveContinuablesPerRoot`: a positive safe integer, default `10`. The continuation manager checks it in `materialize()`, the one operation that both a fresh start and a cold resume pass through, before any child Agent exists.

- **Counted per root agent.** The root is the topmost live agent in the caller's lineage, recorded on each child at admission and inherited by its children. Recomputing it from live agents on every start would give the descendants of a finished one-shot subagent a new limit each, which reached 100 live children at the default of 10. A limit per direct parent would multiply with depth: at the default of 10 and the shipped `maxDepth` of 3 it would allow 1,110 children.
- **Counted from admission until disposal settles.** The count comes from the manager's existing Activation and materialization records, so no second counter can disagree with them. Checking and registering happen without yielding, so concurrent starts cannot share the last place.
- **Refused, not queued.** The caller receives `SubagentError` code `LIVE_LIMIT`, whose text states that nothing was started or delivered, that live children keep working, and what to do next. A nested child at the limit is told it can do the work itself, because only a direct parent receives a child's settlement notice.
- **Messages to live children stay admitted.** They add no child, and an interrupted child with queued messages can only finish and release its place after such a message.

The default matches the ten active jobs per owner that background shell commands and one-shot background subagents already have. The experimental agent team starts its members as continuable children, so its default of eight members leaves two places for other children. A deployment that runs wider fan-outs raises the field in `cordis.yml`.

## Verification

The continuation suite covers concurrent starts at the exact limit, completion of the admitted children, nested children counted against the root, descendants of a finished one-shot subagent, independence of another root, a refused cold resume that leaves the stored child unchanged, a follow-up to a live child at the limit, and admission after settlement. The keyless ACP scenario `subagent-live-limit` boots the Loader composition with a limit of one and pins the refusal the model reads, followed by the first child's settlement notice.

## Alternatives considered

**Queue a start until a place is free.** Rejected because a parent that waits for its own children could wait for a place that only its own completion releases, and the model would not learn that the work has not begun.

**Stop the oldest child to make room.** Rejected because it discards work in progress that nobody asked to stop.

**Count children per direct parent, as jobs do.** Rejected because delegation nests and jobs do not, so the total would still grow with depth.

**Register continuable children as jobs to reuse the job limit.** Rejected because a continuable child has no single result or completion that a job could represent.

## Consequences

One session's live background children, and the model requests they can make at the same time, have an upper bound that a deployment can change. The limit does not bound total spending: children that finish release their places, and new ones can start. A large task that needs more than ten simultaneous children sees refusals until the deployment raises the field. A child that only waits for its own children still holds a place, so deep delegation trees reach the limit with fewer working children.
