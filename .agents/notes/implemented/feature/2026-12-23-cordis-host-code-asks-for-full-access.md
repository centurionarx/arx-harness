# Agent Note: `cordis_run` asks for full access in a confined session

Status: implemented

## Problem

In a `read-only` or `workspace-write` session, the kernel refuses a shell command that changes a protected file. The Host half of a dynamic Cordis package had no such limit: the model wrote it, started it with `cordis_run`, and it ran in the harness process with every permission of the user. Only a Client half asked for approval, on a card that said nothing about access to the computer. Client code runs in the page with every control of the user, and could itself start a Host half, also one that the user had just refused.

## Decision

`cordis_run` resolves the session's file policy. When the policy confines, it asks through `ctx.approval` with the shared `approveEscalation` sequence, as an escalation to `danger-full-access`. The reason that the user reads states that the code runs inside arx with full access to the computer and that no sandbox limits it. The package name comes from the model, so it follows that statement, quoted, shortened, and without control or format characters. The request comes after the checks that the activation is possible, which run again after the answer. The web approval card shows a call's `command` argument only when the tool uses it as the call's title or, as MCP tools do, presents no title of its own: `cordis_run` has a title and declares no such argument, and the card would otherwise show any sentence that the model writes there below the reason.

- Every activation asks, also a restart of the same package. A grant that lasted for a plugin would let the model replace the approved code.
- A refusal, a cancellation, a missing approval service, and a session in which nobody can answer fail the call. Headless runs therefore need `danger-full-access` to use Host code.
- A package with only a Client half asks in the same way, because its code can use the page's controls to start Host code. The approval replaces the Client approval card, so that one activation asks once. The card remains under full access, and its grant for future versions does not count in a confined session.
- The user's own start from the Cordis panel does not ask again.

The check is in the tool, which owns the call id and the abort signal that the request needs, and not in a `tools/pre-execute` listener: an earlier listener can answer without calling the next one, and a later one can change the arguments.

## Alternatives considered

**Run Host code in a confined process**, as [`run_code`](../architecture/2026-12-23-run-code-runs-under-the-shell-barrier.md) does. The purpose of a Host half is to use and provide live services and event listeners of the harness, which cannot cross a process without a remote version of each service.

**Harden the `node:vm` realm.** It is not a security boundary, and the services that a package receives, such as `ctx.shell` and `ctx.fs`, already reach the files.

**Refuse Host code in confined sessions.** It removes the feature for the default modes; the user can judge one activation.

**Check the file policy in the RPC that starts a Host half.** Client code shares the page with the user interface, so the host cannot tell its calls and clicks from the user's.

## Consequences

An approved package keeps running, with full access, until it stops, and can start other code. Approval is a decision about trust and not a limit on what the code does. A plugin that was started under full access keeps running after the session changes to a confined mode, and an activation that was requested under full access can still be approved on its card or complete under an earlier grant. An ACP client now receives the reason of every approval request as the tool call's title.

## Verification

`host-code-approval.spec.ts` covers both confined modes, a mode chosen for one session, repeated activation, each non-grant outcome, a missing approval service, full access, Client-only packages, activations that cannot start, a removal during the request, and misleading names. `cordis-tool-round.e2e.ts` compares the web card for a call with a misleading `command` argument. The `cordis-host-code-rejected` ACP snapshot records the request and the refusal that the model reads, and `advanced-toolchain` starts Host code without a request under full access.
