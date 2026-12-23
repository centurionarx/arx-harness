# Agent Note: `cordis_run` asks for full access in a confined session

Status: implemented

## Problem

In a `read-only` or `workspace-write` session, the kernel refuses a shell command that changes a protected file. The Host half of a dynamic Cordis package had no such limit: the model wrote it, started it with `cordis_run`, and it ran in the harness process with every permission of the user. Only a Client half asked for approval.

## Decision

`cordis_run` resolves the session's file policy. When the policy confines and the package has a Host half, it asks through `ctx.approval` with the shared `approveEscalation` sequence, as an escalation to `danger-full-access`. The reason that the user reads states that the code runs inside the arx process with full access to the computer and that no sandbox limits it. The package name comes from the model, so it is quoted and follows that statement.

- Every activation asks, also a restart of the same package. A grant that lasted for a plugin would let the model replace the approved code.
- A refusal, a cancellation, a missing approval service, and a session in which nobody can answer fail the call. Headless runs therefore need `danger-full-access` to use Host code.
- The approval also covers the Client half, which has less access, so that one activation asks once. The Client-only approval card is unchanged.
- The user's own start from a card or from the panel does not ask again.

The check is in the tool, which owns the call id and the abort signal that the request needs, and not in a `tools/pre-execute` listener: an earlier listener can answer without calling the next one, and a later one can change the arguments.

## Alternatives considered

**Run Host code in a confined process**, as [`run_code`](../architecture/2026-12-23-run-code-runs-under-the-shell-barrier.md) does. The purpose of a Host half is to use and provide live services and event listeners of the harness, which cannot cross a process without a remote version of each service.

**Harden the `node:vm` realm.** It is not a security boundary, and the services that a package receives, such as `ctx.shell` and `ctx.fs`, already reach the files.

**Refuse Host code in confined sessions.** It removes the feature for the default modes; the user can judge one activation.

## Consequences

An approved package keeps running, with full access, until it stops, and can start other code. Approval is a decision about trust and not a limit on what the code does. An ACP client receives the request with the tool call and without the reason, as for a shell escalation; that server is for automation.

## Verification

`host-code-approval.spec.ts` covers both confined modes, repeated activation, each non-grant outcome, a missing approval service, full access, and packages with a Client half. The `cordis-host-code-rejected` ACP snapshot records the request and the refusal that the model reads, and `advanced-toolchain` starts Host code without a request under full access.
