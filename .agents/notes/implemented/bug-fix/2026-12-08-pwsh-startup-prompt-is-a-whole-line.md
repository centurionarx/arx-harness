# Agent Note: pwsh startup accepts the prompt only as a whole line

Status: implemented

## Problem

The `node 24 / coverage` lane failed the real pwsh case of [terminal-bash](../../../../packages/terminal/terminal-bash/src/index.ts) with a `motd` that held no prompt: `expected 'PS /tmp/arx-pty-local-…> > [Cons…' to contain 'arx> '` ([issue #236](https://github.com/centurionarx/arx-harness/issues/236)).

The pwsh bootstrap writes a setup line whose `function prompt` returns the literal `'arx> '`, then loops over sends until the rendered output ends with the controlled prompt. That check trimmed trailing whitespace on both sides, so any output ending in `arx>` passed. PSReadLine renders submitted input back progressively and in place, with cursor movement rather than line breaks. When the redraw stalls longer than the silence bound, the send settles with the echo cut wherever the redraw stopped, and an echo cut at the quoted prompt literal ends in `'arx>`. Startup then returned before the shell ran the setup, and the real prompt fell into the first user send.

Measured: the `motd` from CI job 147571843359 is 1,985 characters, holds six redrawn copies of the setup line, ends in `'arx>`, contains no `arx> `, and the old check returns true for it. A stand-in shell that echoes the setup line up to `'arx>` and prints the marker prompt one second later made the unchanged `startupSession` declare readiness on the echo in every run.

## Decision

Startup accepts the prompt only when the last rendered line, without trailing whitespace, is exactly the controlled prompt. The echoed literal is always preceded by the rest of the echoed line, and the shell prints its real prompt at the start of a line, so the echo cannot satisfy the check at any cut point.

The check does not require the OSC `133;D` marker. The Windows read-only sandbox runs pwsh in ConstrainedLanguage, which denies the `[Console]::Write` that emits the marker, and the [package README](../../../../packages/terminal/terminal-bash/README.md) keeps that host on the printable prompt and silence tier.

Removing the false positive exposed that nothing bounded the loop as a whole: each follow-up send settles on silence and starts the next. `timeoutMs` now bounds the entire startup wait, and a flag rather than an empty viewport decides that only the first send writes the setup line, so a quiet shell never receives the setup twice.

## Alternatives considered

- **Require the OSC `133;D` marker.** It also rejects the echo, because the echo carries the marker only as printable source, but it turns the marker-less ConstrainedLanguage host into a startup timeout.
- **Accept the marker or a whole-line prompt.** The marker branch rejects nothing the whole-line check accepts; it only accepts a prompt glued to unterminated output on the same line, which startup never produces.
- **Raise the silence bound or the test timeout.** A longer bound narrows the window but does not remove it; the stall length is set by runner load.

## Consequences

A unit case pins the stalled echo and the follow-up send, another pins the total bound and the single setup write, and two real-PTY cases in `local.spec.ts` run the stand-in shell through `node -e`; both fail before the change and pass after. The second sets the PTY width so a terminal row breaks exactly between the quote and the prompt text, and the stand-in moves to the next row by cursor positioning, as PSReadLine does: the failed CI `motd` spans several 160-column rows per copy and holds no CR or LF. A renderer that broke rows with CR or LF at that exact column would make the echo's last line the bare prompt text again; the measured Linux host does not, and the Windows ConPTY rendering is unmeasured. Per-file coverage of the package stays at 100%. The real pwsh case still runs only where pwsh is installed.
