# Agent Note: pwsh startup needs a prompt marker or a whole-line prompt

Status: implemented

## Problem

The `node 24 / coverage` lane failed the real pwsh case of [terminal-bash](../../../../packages/terminal/terminal-bash/src/index.ts) with a `motd` that held no prompt: `expected 'PS /tmp/arx-pty-local-…> > [Cons…' to contain 'arx> '` ([issue #236](https://github.com/centurionarx/arx-harness/issues/236)).

The pwsh bootstrap writes a setup line whose `function prompt` returns the literal `'arx> '`, then loops over sends until the rendered output ends with the controlled prompt. That check trimmed trailing whitespace on both sides, so any output ending in `arx>` passed. PSReadLine renders submitted input back progressively and in place. When the redraw stalls longer than the silence bound, the send settles with the echo cut wherever the redraw stopped, and an echo cut at the quoted prompt literal ends in `'arx>`. Startup then returned before the shell ran the setup, and the real prompt fell into the first user send.

Measured: the `motd` from CI job 147571843359 is 1,985 characters, holds six redrawn copies of the setup line that each span several 160-column rows, contains no CR or LF, ends in `'arx>`, contains no `arx> `, and the old check returns true for it.

## Decision

Startup reads the session's retained scrollback, never one send's viewport, and accepts the prompt when that text, without trailing whitespace, ends with the controlled prompt and one of two proofs holds:

- **A prompt marker arrived after the setup write.** The session counts output chunks that carry the private OSC `133;D;…` marker as control bytes, and startup compares the count with its value when it wrote the setup line. Only the installed prompt function writes the marker; the echo carries it as printable source (`[char]27 + ']133;D;'`), which never counts. On Linux, PSReadLine prints the real prompt right after the echo with no line break, moving the cursor instead, so this proof is the normal path there.
- **Without a marker, a whole-line prompt.** A host that denies `[Console]::` (the Windows read-only sandbox, in ConstrainedLanguage) prints the prompt without the marker, and its console breaks rows with CR LF. There the last line must be exactly the controlled prompt, and the text before it, with line breaks removed, must not end with the setup source that leads into the prompt literal, so an echo cut by a row break right before the prompt text is rejected.

The scrollback holds every viewport and any output that arrived between sends; a single viewport can begin inside the echoed source when the echo spans sends. The check reads the last 20 lines cut to `maxReadBytes`, so the marker-less proof needs that tail to hold the prompt line and the setup source before the literal (about 95 characters); the configuration does not enforce that minimum, and a schema minimum for `maxReadBytes` and `scrollbackMaxBytes` derived from that length is the natural follow-up.

Removing the false positive exposed that nothing bounded the loop: each follow-up send settles on silence and starts the next. No follow-up send now starts once `timeoutMs` has passed since the first send, so startup ends within about one more send after that. A flag rather than an empty viewport decides that only the first send writes the setup line, so a quiet shell never receives the setup twice.

## Alternatives considered

- **Require the marker.** It rejects the echo, but it turns the marker-less ConstrainedLanguage host into a startup timeout.
- **Require a whole-line prompt.** It rejects the echo on every host, but on Linux the real prompt follows the echo on the same rendered line, so every real pwsh startup timed out: CI job 147815379655 failed the real pwsh cases and `tool-pwsh-persistent` with `PTY shell did not reach readiness before startup timeout`, while the native Windows lane, whose console breaks rows with CR LF, passed.
- **Raise the silence bound or the test timeout.** A longer bound narrows the window but does not remove it; the stall length is set by runner load.

## Consequences

A stand-in shell run through `node -e` in `local.spec.ts` stalls its echo at the prompt literal and then prints the real prompt. Three cases print it glued to the echo after the marker, with no row break, a cursor-positioned row break, or a CR LF row break right before the prompt text; they fail with the whole-line rule alone and pass now. A case with a CR LF row break and no prompt must time out, which the original suffix check failed, and a case with a marker-less prompt on its own line must be accepted. Unit cases in `index.spec.ts` pin the glued prompt with and without a marker, a marker that predates the setup write, an echo split across sends, the deadline, and the single setup write; their session stub retains every viewport as scrollback and counts markers, as a real session does. Per-file coverage of the package stays at 100%.

The root Vitest configuration excludes this package on Windows. The Windows evidence for the whole-line proof under ConPTY comes from the `tool-pwsh-persistent` loader-composition case on the native Windows lane, and the Linux evidence for the marker proof comes from the real pwsh cases on the coverage lane.
