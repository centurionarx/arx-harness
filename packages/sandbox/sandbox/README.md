# @arx-ai/arx-sandbox

Process-sandbox Service Definition. Owns the `ctx.sandbox` service contract ([`SandboxProvider`](src/index.ts)) and the confinement vocabulary the harness shares: `SandboxMode` (`read-only` / `workspace-write` / `danger-full-access`, file effects only), `SandboxEnforcement` (`full` / `partial`, per kernel ABI), `SandboxExecutionPolicy` (the complete per-call mode + workspace root), `SandboxPolicy` (its confined subset), and the fail-closed `SANDBOX_UNAVAILABLE` error. As the Service Definition role of the [capability-seam split](../../../.agents/notes/implemented/architecture/2026-06-13-capability-seams.md), it depends only on cordis, the harness error base, and the `ctx.subprocess` service types, never on a backend.

The contract in one line: `ctx.sandbox.confine(argv, policy)` returns the argv to spawn INSTEAD of your own — wrapped so the process (and everything it spawns) runs confined — plus the selected backend's enforcement completeness, denial dialect (`denialSignatures`), and structured runner-failure evidence (`runnerFailureRules`); when no backend is usable it throws rather than passing the argv through unconfined. The [core type catalog](../../../docs/subsystems/sandbox.md#wrapped-argv-and-classification-dialects) owns the exact classifier shape.

Policy rides the call, not the provider: two consumers may confine under different policies at the same instant (bash under `read-only` while a confined child agent keeps its state directory writable), and an approved escalated retry is just a new call with a wider policy.

**Same-world confinement only.** A backend shares the host's filesystem and kernel (`bwrap`, Landlock, Seatbelt); `workspaceRoot` names the filesystem-canonical real host directory. Workspace identity is resolved before lexical normalization, so a valid cwd containing `symlink/..` grants the directory where `chdir` actually lands rather than an unrelated lexical parent. Containers, microVMs, and remote executors are NOT backends of this seam — they replace the Service Providers for whole capability seams (`ctx.shell`, `ctx.fs`) as environment-coherent groups. The boundary and its rationale: [the sandbox Agent Note](../../../.agents/notes/implemented/feature/2026-07-06-sandbox.md).

Implementations: [`@arx-ai/arx-sandbox-local`](../sandbox-local/) (Linux: `bwrap`, else the per-platform Landlock launcher; macOS: `sandbox-exec`/Seatbelt). Consumers: [`@arx-ai/arx-bash-sandbox`](../../shell/bash-sandbox/) (wraps `['bash', '-c', command]`) and [`@arx-ai/arx-workflow-worker-thread`](../../workflow/workflow-worker-thread/) (through `ConfinedWorker`).

## Confined workers

A worker thread shares its process's file access, so an engine that runs model-written code in a worker needs another process to apply a file policy. [`ConfinedWorker`](src/confined-worker.ts) starts Node under `ctx.sandbox`, runs the engine's unchanged worker entry in a thread of that child, and offers the `Worker` members that both locations share (`WorkerHandle`). The child runs `./confined-worker-relay`, which copies messages between the worker and JSON lines on stdin and stdout; the Windows runner passes only the three standard handles, so no other channel is available.

- The child is not trusted. `maxMessageBytes` limits each message it sends, a worker that sends messages faster than the host reads them ends with an `error` event when an estimated 256 MiB waits, processing its output takes about half of the host's time at most, messages that it leaves unread may hold 256 MiB, the message and stack of its `error` event are cut at 16,384 characters, and `message` delivers `unknown`: the consumer validates it. Programs that the worker starts can share the child's stdout, so a message crosses as lines of at most 2 KiB, which the system does not interleave with other output, and all other lines are dropped. A damaged message, a violated limit, or a `message` listener that throws stops the worker with an `error` event.
- `confine()` throws when no backend is usable. A runner that exits before the relay answers emits `error` with a `SandboxUnavailableError` that carries the runner's diagnostics. There is no unconfined fallback.
- The child starts in the policy's workspace root and receives only the environment variables that a runner and Node need to start. The worker itself sees an empty environment.
- The end of the worker stops the programs left in the child's process group, which is what `bash` does too. A program that started its own session survives under backends without a process namespace (Landlock, Seatbelt); it stays confined, and the host closes its own ends of the pipes, so it cannot keep the host waiting. The child exits when its host closes stdin.
- `workerData` and messages are JSON values, not structured clones: `-0`, `undefined` members, and non-JSON types are not preserved.

## Model Experience

### Confinement error, indirectly

#### What the model sees

Through [`arx-bash-sandbox`](../../shell/bash-sandbox/README.md) and [`arx-tool-bash`](../../shell/tool-bash/README.md), failure to enforce a requested mode produces code `SANDBOX_UNAVAILABLE` and the exact error below. An execution-time runner failure adds ` Runner failure: <detail>`.

##### Exact error

```markdown
sandbox mode "<mode>" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. Install bubblewrap or run a Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), or ensure the ACL restricted-token runner can start (Windows) — otherwise switch the consumer to danger-full-access.
```

#### Token effect

Conditional error text is visible for that call and retained in history until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **File effects are the whole policy vocabulary** — the seam expresses no network, process, syscall, device, or credential restrictions.
- **Same-world confinement only** — containers, microVMs, and remote execution require replacing capability implementations rather than adding a provider here.
- **Denial reporting is a stderr dialect** — the seam returns backend signatures instead of a typed runtime denial channel, so consumers that need classification must infer it from the child process's output.
- **Runner diagnostics are in-band** — exit status plus stderr evidence cannot prove which process wrote a matching line, so a confined child that deliberately mimics its runner can cause an availability/diagnostic false attribution. This cannot bypass confinement; an out-of-band runner-status channel is deferred.
- **A confined program can exhaust the machine's memory** — no backend limits memory, as for a shell command. The child counts unwritten messages only when Node hands them over, so an endless synchronous loop of large `postMessage` calls reached 13 GB in the child before the kernel stopped it; the host stayed responsive.
- **One provider per context** — composing different sandbox mechanisms simultaneously requires a provider-level ladder or separate Cordis contexts; callers choose policy per call, not backend identity.
