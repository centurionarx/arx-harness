# Agent Note: Workflow errors show only script frames

Status: implemented

## Problem

When a workflow script failed, `arx-workflow-worker-thread` returned the thrown value's complete `stack` as `WorkflowResult.error` ([issue #316](https://github.com/centurionarx/arx-harness/issues/316)), and the `workflow` and `ralph` tools sent it to the model. The stack listed engine, Node, and host frames that the model cannot act on, with absolute paths of the machine. Source mode spawns the worker from a `data:` URL that holds the bundled source, and V8 repeats that URL in every engine frame: `throw new Error('boom')` produced 811 022 characters, and a return value whose getter threw produced 3 649 392. Child failures nested one complete stack inside another.

## Decision

- `renderFailure` in `src/realm.ts` renders a thrown value for the workflow's caller: its name and message, then only the stack lines located in the script, whose vm filename is `workflow:<meta.name>` with whitespace runs collapsed to one space, so a line break in the name cannot split a frame. The engine uses it for `WorkflowResult.error`, for the child failures it reports to the script, and for a throwing read of a script value.
- `renderThrown` keeps the complete stack and is used only for the host log. The worker sends the complete stack beside the result as `diagnostic`, and the host logs it, cut at 16,384 characters, when that result settles the run. The host also logs child start failures, child result failures, and worker errors with their stacks. These records use `error`: they are the only copy of the stack, and the log service drops `warn` unless an exporter raises its level.
- The source-mode bundle ends with a `sourceURL` comment, so V8 names its frames `arx-workflow-worker.bundle.mjs` instead of the `data:` URL.

## Alternatives considered

**Return the message without any frame.** The line and column inside the script are what the model needs to correct it, and the script is the model's own text.

**Filter the stack in `tool-workflow`.** The `ralph` tool, `workflow/end` observers, and the message of a child failure that a script catches would still carry host frames, and each consumer would need to know the engine's stack format.

**Only shorten the `data:` URL.** Installed packages have no `data:` URL and would still send host paths.

**Cap the error text.** A cap bounds the size but keeps host paths and can cut the script frames.

## Consequences

- The `boom` error is 55 characters. A failure with no script frame on its stack, such as the initial-slice timeout or a failed child start, is its name and message alone.
- A thrown object that has a `stack` but no `message` renders as `String(error)`, usually `[object Object]`. Its `stack` can be one copied from an engine error, so the engine returns only the lines that look like script frames; the host log keeps the rest.
- Diagnosing an engine fault now needs the host log; the tool result no longer carries the engine stack. The log service keeps its last 1 000 messages in memory and writes them out only through a mounted exporter.
- A hook error that the script catches keeps its engine frames in `stack` and `cause`. A script that copies `error.stack` into its result or a new message sends those lines to the model. They are few and no longer contain the bundle text, so the engine does not rewrite the error.
- Text that the script puts in an error message still reaches the model unchanged, bounded only by the tool-output limits that apply to every tool.
- The ACP snapshot `workflow-script-error` pins the tool results of a throwing script and a misused hook. Worker tests pin the logged stack in source mode.
