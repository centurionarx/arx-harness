# Agent Note: pwsh startup needs a prompt marker or a whole-line prompt

Status: implemented

## Problem

The `node 24 / coverage` lane failed the real pwsh case of [terminal-bash](../../../../packages/terminal/terminal-bash/src/index.ts) with a `motd` that held no prompt: `expected 'PS /tmp/arx-pty-local-…> > [Cons…' to contain 'arx> '` ([issue #236](https://github.com/centurionarx/arx-harness/issues/236)).

The pwsh bootstrap writes a setup line whose `function prompt` returns the literal `'arx> '`, then loops over sends until the rendered output ends with the controlled prompt. That check trimmed trailing whitespace on both sides, so any output ending in `arx>` passed. PSReadLine renders submitted input back progressively and in place. When the redraw stalls longer than the silence bound, the send settles with the echo cut wherever the redraw stopped, and an echo cut at the quoted prompt literal ends in `'arx>`. Startup then returned before the shell ran the setup, and the real prompt fell into the first user send.

Measured: the `motd` from CI job 147571843359 is 1,985 characters, holds six redrawn copies of the setup line that each span several 160-column rows, contains no CR or LF, ends in `'arx>`, contains no `arx> `, and the old check returns true for it.

The defect is wider than the stall. With the old check removed, every real pwsh startup on Linux timed out, and the diagnostic timeout error showed why in CI jobs 147900711479 and 147900711400: all twelve failed startups counted zero prompt markers after the setup write, and their retained output ended exactly at the fully echoed setup line, `…function prompt { [Console]::Write([char]27 + ']133;D;' + [int]$LASTEXITCODE + [char]7); 'arx> ' }`, with no line break, marker, or prompt after it. Real pwsh on Linux echoes the setup line without running it, and runs it only on a later Enter. Readiness on master therefore always came from the echo, which contains `'arx> '`, and the setup ran together with the first user command.

## Decision

Startup reads the session's retained scrollback, never one send's viewport, and accepts the prompt when that text, without trailing whitespace, ends with the controlled prompt and one of two proofs holds:

- **A prompt marker arrived after the setup write.** The session counts output chunks that carry the private OSC `133;D;…` marker as control bytes, and startup compares the count with its value when it wrote the setup line. Under the default `-NoProfile` arguments only the installed prompt function writes the marker, so `shellArgs` that load a profile must not let it print one; the echo carries the marker as printable source (`[char]27 + ']133;D;'`), which never counts. The count is read before the send that writes the setup line, a window that only such a profile could fill. On Linux, PSReadLine prints the real prompt right after the echo with no line break, moving the cursor instead, so this proof is the normal path there.
- **Without a marker, a whole-line prompt.** The package README expects a host that denies `[Console]::` (the Windows read-only sandbox, in ConstrainedLanguage) to print the prompt without the marker; no lane measures that host, and if PowerShell falls back to its default prompt when the prompt function fails, startup times out there. For a marker-less prompt the last line must be exactly the controlled prompt, and the text before it, with line breaks removed, must not end with the setup source that leads into the prompt literal, so an echo cut by a row break right before the prompt text is rejected.

The scrollback holds every viewport and any output that arrived between sends; a single viewport can begin inside the echoed source when the echo spans sends. The check reads the last 20 lines cut to `maxReadBytes`, so the marker-less proof needs that tail to hold the prompt line and the setup source before the literal (about 95 characters); the configuration does not enforce that minimum, and a schema minimum for `maxReadBytes` and `scrollbackMaxBytes` derived from that length is the natural follow-up.

Until a marker arrives after the setup write, each follow-up send presses Enter with no text, so a setup line that was echoed but not run executes. Once the setup has run, an extra Enter runs an empty command and prints another prompt, which is harmless.

Removing the false positive exposed that nothing bounded the loop: each follow-up send settles on silence and starts the next. No follow-up send now starts once `timeoutMs` has passed since the first send, so startup ends within about one more send after that, and the extra Enters stop with it. A flag rather than an empty viewport decides that only the first send writes the setup line, so a quiet shell never receives the setup twice. The startup timeout error reports the prompt markers counted since the setup write and the last 200 UTF-16 code units of the startup read (the newest 20 retained lines, bounded by `maxReadBytes`) as a JSON string, so a failed startup shows what the shell printed instead of its prompt; the tail is the same sanitized output a terminal read returns, and secrets stay out of it the way they stay out of all terminal output, by the environment scrub before the shell starts.

## Alternatives considered

- **Require the marker.** It rejects the echo, but it turns the marker-less ConstrainedLanguage host into a startup timeout.
- **Require a whole-line prompt.** It rejects the echo on every host, but on Linux the real prompt follows the echo on the same rendered line, so every real pwsh startup timed out: CI job 147815379655 failed the real pwsh cases and `tool-pwsh-persistent` with `PTY shell did not reach readiness before startup timeout`, while the native Windows lane, whose console breaks rows with CR LF, passed.
- **Raise the silence bound or the test timeout.** A longer bound narrows the window but does not remove it; the stall length is set by runner load.

## Consequences

Two stand-in shells run through `node -e` in `local.spec.ts` count Enters: one echoes the setup line and runs it only on the second Enter, which fails without the extra Enter, and one runs it on its own Enter and answers the extra Enter with an empty prompt line only. Another stand-in stalls its echo at the prompt literal and then prints the real prompt. Three cases print it glued to the echo after the marker, with no row break, a cursor-positioned row break, or a CR LF row break right before the prompt text; they fail with the whole-line rule alone and pass now. A case with a CR LF row break and no prompt must time out, which the original suffix check failed, and a case with a marker-less prompt on its own line must be accepted. Unit cases in `index.spec.ts` pin the glued prompt with and without a marker, a marker that predates the setup write, an echo split across sends, the deadline, and the single setup write; their session stub retains every viewport as scrollback and counts markers, as a real session does. Per-file coverage of the package stays at 100%.

The root Vitest configuration excludes this package on Windows. The `tool-pwsh-persistent` loader-composition case on the native Windows lane runs with full access, where the marker is written, so it shows that a real Windows startup succeeds, not that the marker-less proof works. The Linux evidence for the marker proof comes from the real pwsh cases on the coverage lane.
