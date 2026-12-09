# Agent Note: The background child pid is read from scrollback

Status: implemented

## Problem

The macOS seatbelt lane failed [local.spec.ts](../../../../packages/terminal/terminal-bash/tests/local.spec.ts) in `signals a foreground command and kills a TERM-ignoring background descendant` with `expected undefined to be defined`: the viewport of the send that starts the background child held no `CHILD=<pid>` line ([issue #240](https://github.com/centurionarx/arx-harness/issues/240)).

The case interrupts `sleep 60` with SIGINT, accepts that send settling on silence, and then reads the child pid from the viewport of the next send. A bash `PROMPT_COMMAND` prefix that blocks once for 0.6 seconds on a builtin `read` from an idle FIFO delays the post-SIGINT prompt without starting a foreground child. With that delay on Linux, both sends settle as `inferred_idle`: the second send's silence bound expires while bash is still producing the delayed prompt, before it reads the queued line. The viewport lacks `CHILD=` and the case fails with the CI assertion in 6 of 6 runs, while the scrollback read 1.5 seconds later holds `CHILD=<pid>` in 6 of 6 runs. Without the delay, 6 of 6 runs settle as `stdin_read` with `CHILD=` in the viewport. The CI log does not show the timing on macOS; a slow runner that delays bash's return to its prompt past the silence bound is the inferred cause, since it produces the same order of events.

## Decision

The case reads the child pid from the session's retained scrollback through `waitForScrollback`, which now accepts a regular expression, with a 5-second deadline, and no longer from the viewport of the send that started the child. A second case runs the same steps with the 0.6-second post-SIGINT prompt delay. It fails with the CI assertion when the pid is read from the viewport and passes with the scrollback read.

## Alternatives considered

- **Raise the silence bound or the case timeout.** A longer bound narrows the window but cannot exclude a runner that is slower than the bound, and no measurement ties the failure to a specific duration.
- **Define a prompt-marker generation boundary in the session**, the `TODO(pty-delayed-signal-prompt)` in [session.ts](../../../../packages/terminal/terminal-bash/src/session.ts), so that a send's readiness only accepts evidence produced after its own write. It changes product readiness and is tracked as a follow-up to issue #240.

## Consequences

Both cases pass on Linux in 5 of 5 runs. A send that settles on silence before bash runs its line still returns a viewport without that line's output; callers that need the output read the scrollback, as this case does. The seatbelt job's `timeout-minutes` stays unchanged until a measurement justifies a different value.
