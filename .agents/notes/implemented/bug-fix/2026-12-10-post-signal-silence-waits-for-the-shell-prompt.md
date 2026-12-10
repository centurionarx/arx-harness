# Agent Note: Post-signal silence waits for the shell prompt

Status: implemented

## Problem

After a foreground signal, bash prints its next prompt only after `PROMPT_COMMAND` and the commands it starts have run. [`LocalPtySession`](../../../../packages/terminal/terminal-bash/src/session.ts) settled a send as `inferred_idle` once output stayed silent for `idleSilenceMs`, so a prompt delayed past that bound split one interruption across two sends: the interrupted send settled without the prompt, and the next send settled before bash read its line, whose output then appeared only in the scrollback ([issue #242](https://github.com/centurionarx/arx-harness/issues/242)).

The [testing note on the background child pid](../testing/2026-12-09-background-child-pid-is-read-from-scrollback.md) holds the reproducer: a `PROMPT_COMMAND` prefix that blocks on a builtin `read -t` from an idle FIFO when the previous status is 130. Measured on Linux with real bash before this change, with the harness bounds (250 ms of silence) and a delay of 0.6 or 1 second, both sends settled as `inferred_idle` and the second viewport lacked `CHILD=<pid>`. With the default bounds (3 seconds of silence), the same steps failed only when the delay exceeded 3 seconds. A Ctrl-C character written by `terminal_send` with `submit: false` failed the same way, because the line discipline, not the session, delivers that SIGINT.

## Decision

In the bash dialect, the session records an owed prompt when `signal` or send cancellation requests a foreground signal, and when a send writes text containing Ctrl-C, Ctrl-Z, or Ctrl-\\, the characters the default line discipline turns into SIGINT, SIGTSTP, and SIGQUIT. The record keeps the process groups the session observed in the foreground since the latest prompt marker, through pre-write inspection and readiness polling, plus the signalled group: the provider's reported target for a requested signal, or the foreground group inspected before the write for a typed character. The next prompt marker clears the record. A signal that reaches the shell's own group owes no prompt of its own, because interactive bash ignores SIGTERM, SIGTSTP, and SIGQUIT at its prompt and redraws the prompt itself after SIGINT; a request the provider rejects likewise restores the previous record.

While a prompt is owed, readiness polling does not settle on silence when the foreground group is the shell's, or a group not observed before the signal. Bash runs `PROMPT_COMMAND` commands in their own process groups under job control, so a check for the shell's group alone did not hold for a prompt command that starts a program; that case was measured with the FIFO reproducer, whose `(exit $status)` subshell briefly owns the foreground. The prompt marker or the absolute `timeoutMs` settles the send. A group observed before the signal keeps the silence fallback: a surviving signalled child, such as a program that ignores SIGINT or reads Ctrl-C as data in raw mode, and an enclosing nested shell such as `dash -i`, which regains the foreground after the interrupted command and prints no prompt marker. An unknown foreground keeps the fallback too.

The pwsh dialect is unchanged: the rule relies on bash job control giving each foreground command its own process group.

## Alternatives considered

- **Hold silence whenever the previous send settled without a prompt.** It also covers a slow `PROMPT_COMMAND` without a signal, but a send after `while :; do :; done` or `sleep 100 & wait`, which settle on silence while the shell owns the foreground, would then wait for the absolute timeout instead of the silence bound.
- **Raise `idleSilenceMs`.** A longer bound narrows the window but cannot exclude a prompt delayed past it, and it slows every send that ends on silence.
- **Count prompt markers per send and require one after the owed one.** Without a signal, the session cannot tell whether an earlier send left a prompt outstanding, so the count has no reliable baseline.

## Consequences

The interrupted send now settles on its delayed prompt, and the next send returns its own line's output; the real-bash case in [local.spec.ts](../../../../packages/terminal/terminal-bash/tests/local.spec.ts) asserts `CHILD=<pid>` in the viewport with a 3-second delay and a 1-second silence bound, and fails before this change. Session unit tests cover the requested, canceled, and typed signal paths. No transcript snapshot covers the rule: the ACP and headless PTY snapshots replace this backend with the deterministic [`pty-snapshot-backend.mjs`](../../../../examples/acp-agent/pty-snapshot-backend.mjs), which has no readiness timing, so the real-bash case is the assembled evidence. An interrupted builtin loop, whose signal reaches the shell's own group, owes no prompt, so a prompt delayed past the silence bound after it still settles on silence; a `PROMPT_COMMAND` program reusing the process group id of a group observed before the signal would do the same. The exact stdin-wait tier can still settle a send as bash's line editor starts reading, before the prompt text reaches the session; that text then opens the next send's viewport. That race predates this change and is not addressed here.
