# Agent Note: pwsh startup accepts the prompt only as a whole line

Status: implemented

## Problem

The `node 24 / coverage` lane failed the real pwsh case of [terminal-bash](../../../../packages/terminal/terminal-bash/src/index.ts) with a `motd` that held no prompt: `expected 'PS /tmp/arx-pty-local-…> > [Cons…' to contain 'arx> '` ([issue #236](https://github.com/centurionarx/arx-harness/issues/236)).

The pwsh bootstrap writes a setup line whose `function prompt` returns the literal `'arx> '`, then loops over sends until the rendered output ends with the controlled prompt. That check trimmed trailing whitespace on both sides, so any output ending in `arx>` passed. PSReadLine renders submitted input back progressively and in place. When the redraw stalls longer than the silence bound, the send settles with the echo cut wherever the redraw stopped, and an echo cut at the quoted prompt literal ends in `'arx>`. Startup then returned before the shell ran the setup, and the real prompt fell into the first user send.

Measured: the `motd` from CI job 147571843359 is 1,985 characters, holds six redrawn copies of the setup line that each span several 160-column rows, contains no CR or LF, ends in `'arx>`, contains no `arx> `, and the old check returns true for it. A stand-in shell that echoes the setup line up to `'arx>` and prints the marker prompt one second later made the unchanged `startupSession` declare readiness on the echo in every run.

## Decision

Startup accepts the prompt only when the session's retained scrollback satisfies two conditions. The last line, without trailing whitespace, is exactly the controlled prompt. The text before that line, with its line breaks removed, does not end with the setup source that leads into the prompt literal (the part of `PWSH_PROMPT_SETUP` up to its opening quote). The first condition rejects an echo cut mid-line, which is how PSReadLine wraps on the measured host. The second rejects an echo whose cut falls on a CR or LF row break right before the prompt text, which a renderer that breaks rows explicitly would produce. The shell prints its real prompt after the whole setup line, so neither condition rejects it. The check reads the scrollback, never one send's viewport: a viewport holds only that send's output, so when the echo spans sends it can begin inside the setup source and hide the second condition, while the scrollback holds every viewport and any output that arrived between sends, within its configured bounds. The check reads the scrollback's last 20 lines, cut to `maxReadBytes`, so it needs that tail to hold the prompt line and the setup source before the literal (about 95 characters); the configuration does not enforce that minimum, and a schema minimum for `maxReadBytes` and `scrollbackMaxBytes` derived from that length is the natural follow-up.

The check does not require the OSC `133;D` marker. The Windows read-only sandbox runs pwsh in ConstrainedLanguage, which denies the `[Console]::Write` that emits the marker, and the [package README](../../../../packages/terminal/terminal-bash/README.md) keeps that host on the printable prompt and silence tier.

Removing the false positive exposed that nothing bounded the loop: each follow-up send settles on silence and starts the next. No follow-up send now starts once `timeoutMs` has passed since the first send, so startup ends within about one more send after that. A flag rather than an empty viewport decides that only the first send writes the setup line, so a quiet shell never receives the setup twice.

## Alternatives considered

- **Require the OSC `133;D` marker.** It also rejects the echo, because the echo carries the marker only as printable source, but it turns the marker-less ConstrainedLanguage host into a startup timeout.
- **Accept the marker or a whole-line prompt.** The marker branch rejects nothing the whole-line check accepts; it only accepts a prompt that follows earlier text on the same rendered line. No measured host renders the startup prompt that way. Windows ConPTY rendering is measured only by the `tool-pwsh-persistent` case named below; if ConPTY places the prompt after earlier text on the same line, accepting the marker as well is the change that restores startup there.
- **Raise the silence bound or the test timeout.** A longer bound narrows the window but does not remove it; the stall length is set by runner load.

## Consequences

Unit cases in `index.spec.ts` pin the stalled echo, the CR or LF row break before the prompt text, an echo split across sends, the follow-up send, the deadline, and the single setup write; their session stub retains every viewport as scrollback, as a real session does. Three real-PTY cases in `local.spec.ts` run a stand-in shell through `node -e`. Each fails before the change and passes after: a plain stall, and a PTY width that breaks the row exactly between the quote and the prompt text, once by cursor positioning and once by CR LF. The CR LF case fails with the whole-line check alone and passes with the source check. Per-file coverage of the package stays at 100%.

The root Vitest configuration excludes this package on Windows, so none of these cases run there. The Windows evidence for the whole-line check with real pwsh under ConPTY comes from the `tool-pwsh-persistent` loader-composition case on the native Windows lane.
