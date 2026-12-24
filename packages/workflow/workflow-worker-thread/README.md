# @arx-ai/arx-workflow-worker-thread

This package implements `WorkflowEngine` with one Node worker thread per run. The worker executes the orchestration script; child agents remain on the host and are reached through `ctx.subagents` over a typed host/worker protocol.

The package root exports the default engine plugin and its `Config`; the worker protocol, runtime, and session modules stay private to the implementation. The operational `./worker` entry remains the engine's spawn target.

The worker keeps a synchronous script loop from blocking the harness event loop, and a script that ignores cancellation can be terminated with it. The worker is not a security sandbox; the file policy below supplies that part.

## Trust and isolation boundary

Workflow scripts are model-written and have the same trust premise as the model's existing bash access. `node:vm` inside a worker limits which names a script sees; it is not a security boundary. A script that leaves its vm context has the authority of the process that holds the worker.

That process follows the parent session's file policy, which the engine reads from `ctx.sandboxPolicy` once, when the run starts:

| Policy | Where the script runs |
|---|---|
| `read-only`, `workspace-write` | A worker inside a child process that `ctx.sandbox` confines, the same barrier as a shell command of that session ([`ConfinedWorker`](../../sandbox/sandbox/README.md#confined-workers)). |
| `danger-full-access` | A worker thread of the harness process. |
| no `ctx.sandboxPolicy` in the composition | A worker thread of the harness process. |

Under a confined policy the engine never falls back to a thread. `start()` throws `SANDBOX_UNAVAILABLE` when the sandbox or subprocess service is missing or no backend is usable, and the run settles as `error` with the same message when the runner cannot start the process.

The confined process has the limits of a confined shell command. The policy governs file writes. It does not prevent the script from reading files, using the network, or starting other programs, which inherit the barrier. Programs that the script leaves running in its process group stop with the run.

In every mode:

- Script CPU work and synchronous spins stay off the host event loop.
- `terminate()` gives disposal a real final stop.
- The worker starts with an empty environment and none of the host's loader flags. The confined process receives only the variables that its runner and Node need to start.
- A script that leaves its vm context can send any message to the host. The host validates each message, starts at most `maxTotalAgents` children and at most `maxConcurrentAgents` at a time, and accepts one `agent-start` per child it published. A message that the engine's own runtime never sends ends the run as `error`.

## Script contract

The workflow's `meta` is host-provided data, not evaluated script text. The engine validates its required `name` and `description`, rejects unknown fields, and parse-checks the body before returning a run.

Inside the worker, the script receives `args` and these hooks:

- `agent(prompt, { label, phase, schema, model })` starts one host-side subagent. With a schema it returns the structured value; otherwise it returns final text. An ordinary failed child yields `null`.
- `parallel(thunks)` runs thunks under the configured concurrency limit.
- `pipeline(items, ...stages)` passes `(previous, item, index)` without a cross-stage barrier.
- `phase(title)` and `log(message)` emit observer narration.

Unknown options, malformed arguments, unsupported schemas, tripped caps, provider-start failures, and infrastructure result failures are fatal workflow errors. No timers, filesystem API, or Node globals are intentionally injected, though the trust caveat above still applies.

## Run sequence

`start()` validates meta, parses the body, resolves a registered normalized provider route, and resolves any per-run total-child cap before creating a worker or publishing `workflow/start`. A requested `maxTotalAgents` must be a positive safe integer no greater than the engine's configured deployment ceiling. Built mode passes sibling `lib/worker.cjs` as a filesystem path because pkg's VFS hook expects CommonJS. Source mode bundles `src/worker.ts` and its workspace imports with esbuild when the engine loads, and each run spawns that bundle from a `data:` URL with no TypeScript loader hooks in the worker; a bundling failure fails the plugin load, and edits to worker sources take effect at the next engine load. Both work under ordinary Node. A ready/go handshake prevents a start-signal cancellation racing worker boot from executing the script's initial synchronous slice.

For each `agent()` call:

1. The worker sends `child-start` with a plain-data prompt and options.
2. The host calls the start request's provider override, or otherwise the configured provider, through async `SubagentRuntime.start`, passing the workflow's parent and one canonical per-run abort signal. Provider choice applies to every child in that run and is not visible to the script.
3. If start rejects, the host sends `child-start-error`; provider startup has already reached quiescence and no child lifecycle event is emitted.
4. If start fulfills while the workflow still admits work, the host records the run, observes `result`, then sends `child-started`. Even an already-settled result is forwarded afterward, preserving start-before-result order.
5. The worker emits paired `workflow/agent-start` and `workflow/agent-end` narration and requests child disposal after collection.

Provider starts are tracked separately from published children. If cancellation, worker death, or normal workflow settlement closes admission while a start is pending, the shared signal aborts it. A provider that nevertheless fulfills after closure is disposed by the host and never announced to the worker.

## Value boundary

Values leaving the script pass through `materializeFromRealm`, which accepts plain, lossless JSON data and rejects exotic prototypes, functions, symbols, cycles, sparse arrays, non-finite numbers, and nested `undefined`. The walk runs in the worker, and defines object keys as data properties so `__proto__` cannot mutate a prototype.

Child results are projected and snapshotted before crossing from the host to the worker. This is a real process-like serialization boundary; it is deliberately different from trusted same-process workflow and subagent event payloads, which are borrowed immutable values.

## Cancellation and disposal

`WorkflowRun.cancel()` records the first reason, tells the worker to cancel, aborts the one signal shared by every pending and published child, and arms the `disposeGraceMs` timer. Worker hooks then throw `CANCELLED` at their next await. If the run remains unsettled at the deadline, the host resolves it as cancelled, pairs stranded child lifecycle events, and terminates the worker.

The subagent seam has one cancellation channel: the request signal. There is no separate child-cancel RPC. Published child teardown uses `run.dispose()`; pending provider starts remain provider-owned until their promise rejects or fulfills.

Normal settlement also aborts pending starts and begins disposing any published fire-and-forget children before the result becomes externally settled. The host's quiescence condition includes both pending starts and published child disposals, so cleanup does not forget an async startup transaction.

`dispose()` is idempotent. It cancels the run, starts host-driven disposal immediately, waits for result plus child quiescence up to the same grace, terminates the worker unconditionally, and performs a final survivor sweep. Per-child disposal is memoized so worker RPC, host cancellation, death cleanup, and public disposal all join one operation.

## Outcome and event guarantees

Terminal outcome is first-wins at host claim points. An accepted external cancellation overrides a later non-cancelled worker result; a result or worker death that claims first cannot be rewritten by reentrant cleanup callbacks.

Worker error, message failure, or premature exit closes message admission before cleanup, then resolves `error` unless cancellation already owns the run. Late queued messages cannot create children or narrate after that logical boundary.

The host logs the complete stack of a script error, child start or result failure, or worker error at `error` level, which the log service retains by default; a script error that arrives after cancellation is not logged, nor is a child start failure that arrives after cancellation, settlement, or worker death. A runner that cannot start the process is reported only in `result.error`. A script error's stack is cut at 16,384 characters, and so are the message and stack of a confined worker's error. `result.error` and the `message` of a child failure that a script catches carry only the message and script frames.

The host keeps a ledger of forwarded child starts. A graceful worker supplies their ends; death or force termination synthesizes any missing end as cancelled. Every forwarded `workflow/agent-start` is therefore paired exactly once, although cleanup after an already-arrived workflow result may complete afterward.

## Config

| Key | Default | Meaning |
|---|---|---|
| `provider` | `spawn` | Host-side subagent provider used by `agent()`. |
| `maxConcurrentAgents` | `0` | Concurrent `agent()` ceiling; `0` resolves from available CPU parallelism. |
| `maxTotalAgents` | `1000` | Total `agent()` calls in one run. |
| `maxItemsPerCall` | `4096` | Items accepted by one `parallel()` or `pipeline()` call. |
| `syncTimeoutMs` | `5000` | VM timeout for the script's initial synchronous slice. |
| `disposeGraceMs` | `5000` | Bound before force-settlement/termination and for public disposal; also the time between the polite and the forced stop of a confined process. |
| `maxMessageBytes` | `4194304` | Longest message accepted from a confined worker, which bounds the script's result, one log entry, and one child request; a longer one ends the run as `error`. |

An owning consumer may set `WorkflowStartRequest.subagentProvider` and `WorkflowStartRequest.maxTotalAgents` for one run. These are engine-level policy, not script hooks or model-facing options; the ordinary `workflow` tool leaves both unset. A per-run total-child cap may lower but never raise the configured `maxTotalAgents` ceiling.

## Model Experience

### Child-agent requests

#### What the model sees

Every script `agent()` call sends its prompt verbatim and optional model or structured-output schema to a subagent provider. Each child sees that provider's own context; phase and log narration stays on observer events.

#### Token effect

Potentially many independent child contexts are paid, bounded by `maxConcurrentAgents`, `maxTotalAgents`, and `maxItemsPerCall`; they never join the parent history directly.

#### KV Cache effect

Independent of the parent request cache and of sibling children. Each child can reuse only a byte-identical prefix under its own provider, model, prompt, and schema; its later history grows append-only.

### Parent tool result, indirectly

#### What the model sees

Through [`arx-tool-workflow`](../tool-workflow/README.md), success exposes only the materialized final JSON value and child count in that consumer's wrapper. This engine supplies stable errors including `workflow script does not parse: <error>`, `invalid meta: <violations>`, `agent() requires a non-empty prompt string`, `agent() could not start a child: <error>`, `child agent run failed: <error>`, the [confinement error](../../sandbox/sandbox/README.md#model-experience), `workflow worker broke the engine protocol: <detail>`, `workflow worker failed: Error: confined worker sent a message over <maxMessageBytes> bytes, the limit for one result, log entry, or request`, `workflow worker failed: Error: confined worker <other violation>`, `workflow worker failed: Error: the worker sends messages faster than they are read`, and its exact `parallel()`, `pipeline()`, `phase()`, option, schema, and JSON-boundary validation messages. An error from a running script is the thrown value's name and message followed by the stack lines located in the script (`at <function> (workflow:<name>:<line>:<column>)`); engine, Node, and host frames go to the host log. A failure raised by the engine after an asynchronous step, such as a child start or result failure, has no script frame. Intermediate child outputs are available to the script but not the parent model.

#### Token effect

Zero direct parent tokens from this engine. Final result size is capped by the tool consumer and retained until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **The barrier covers file writes only** — a script that leaves `node:vm` can still read files, use the network, and start programs in every mode; under `danger-full-access`, or without `ctx.sandboxPolicy`, it also has the harness process's memory and authority. Hostile code needs an isolated environment.
- **One worker is paid per run** — there is no pool, warm runtime, or cross-run script cache; a confined run also pays for one process.
- **No ambient timers, filesystem, or network are injected, but escaped code can still reach Node** — the missing globals are portability API, not containment.
- **Termination can only report host-observed starts** — `agentsStarted` excludes worker-side calls still queued behind concurrency when a forced termination makes them unknowable.
- **Cross-realm errors fail `instanceof Error` inside scripts** — workflow authors must branch on stable fields such as `name` and `code`.
- **A caught hook error's `stack` and `cause` keep their engine frames** — a script that copies `error.stack` into its result or into a new message sends those lines, including the installed engine's path, to the model.
- **Source mode must not load the worker through TypeScript loader hooks** — on Windows with Node 24, terminating a worker shortly after tsx loaded its modules crashed the host process; the bundled worker has not reproduced it. See [the Agent Note](../../../.agents/notes/implemented/architecture/2026-10-01-source-workflow-worker-runs-a-bundle.md).
