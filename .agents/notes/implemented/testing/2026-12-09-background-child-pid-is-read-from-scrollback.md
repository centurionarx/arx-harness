# Agent Note: The background child pid is read from scrollback

Status: implemented

## Problem

The macOS seatbelt lane failed [local.spec.ts](../../../../packages/terminal/terminal-bash/tests/local.spec.ts) in `signals a foreground command and kills a TERM-ignoring background descendant` with `expected undefined to be defined`: the viewport of the send that starts the background child held no `CHILD=<pid>` line ([issue #240](https://github.com/centurionarx/arx-harness/issues/240)).

The case interrupts `sleep 60` with SIGINT, accepts that send settling on silence, and then reads the child pid from the viewport of the next send. A bash `PROMPT_COMMAND` prefix that blocks on a builtin `read -t` from an idle FIFO when the previous command exited with status 130 delays the post-SIGINT prompt without starting a foreground child. Measured on Linux with a 0.6-second delay, triggered then by a one-shot variable set on the interrupted line instead of status 130: in 6 of 6 runs both sends settled as `inferred_idle`, the viewport lacked `CHILD=`, the case failed with the CI assertion, and the scrollback read 1.5 seconds later held `CHILD=<pid>`. Without the delay, 6 of 6 runs settled as `stdin_read` with `CHILD=` in the viewport. With the shipped status-130 trigger and a 1-second delay, the viewport read failed with the same assertion in 3 of 3 runs.

The explanation drawn from these measurements is that the second send's silence bound expires while bash is still inside the delayed prompt, before it reads the queued line. The CI log does not show the timing on macOS; a slow runner that delays bash's return to its prompt past the silence bound is the inferred cause, since it produces the same order of events.

## Decision

The case reads the child pid from the session's retained scrollback through `waitForScrollback`, which now accepts a regular expression, with a 5-second deadline, and requires the end of the `CHILD=<pid>` line so a partly printed pid cannot match. A second case runs the same steps with a 1-second post-SIGINT prompt delay and asserts that the background send settles as `inferred_idle`, so a delay that has no effect fails the case. The delay keys on the interrupted command's status 130, so the interrupted line stays the plain `sleep 60` of the first case and carries no setup of its own. The delay is a whole number of seconds because macOS bash 3.2, the harness shell there, rejects a fractional `read -t`. When an assertion fails after the pid is known, the case sends SIGKILL to the TERM-ignoring child before rethrowing.

## Alternatives considered

- **Raise the silence bound or the case timeout.** A longer bound narrows the window but cannot exclude a runner that is slower than the bound, and no measurement ties the failure to a specific duration.
- **Define a prompt-marker generation boundary in the session**, the `TODO(pty-delayed-signal-prompt)` in [session.ts](../../../../packages/terminal/terminal-bash/src/session.ts), so that a send's readiness only accepts evidence produced after its own write. It changes product readiness and is tracked as a follow-up to issue #240.

## Consequences

Both cases pass on Linux in 5 of 5 runs. A send that settles on silence before bash runs its line still returns a viewport without that line's output; callers that need the output read the scrollback, as this case does. The seatbelt job's `timeout-minutes` stays unchanged until a measurement justifies a different value.
