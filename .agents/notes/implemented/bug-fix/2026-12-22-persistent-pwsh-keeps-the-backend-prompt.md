# Agent Note: Persistent pwsh keeps the backend's prompt, and scrollback is cut in batches

Status: implemented

## Problem

Two defects slowed the persistent terminal ([issue #330](https://github.com/centurionarx/arx-harness/issues/330)).

**Every persistent `pwsh` call waited for silence.** `arx-tool-pwsh-persistent` replaced the backend's prompt function with one that printed `__ARX_PERSISTENT_PWSH_PROMPT__ `. The readiness check in `arx-terminal-bash` accepts a prompt only when the text after the marker equals `arx> `, so no send settled through the prompt. Windows has no exact stdin-wait evidence, so each call waited `idleSilenceMs` plus `handoffGraceMs`, 3.5 s by default. The bash tool had the same defect and [its fix](2026-08-15-persistent-bash-keeps-controlled-prompt.md) did not cover pwsh.

**Output past the byte limit was reprocessed for every chunk.** `BoundedTextBuffer.append` split the whole retained text into lines and, once it exceeded `scrollbackMaxBytes`, into an array of code points. Lines longer than about 420 bytes on average reach the 4 MiB default before the 10,000-line limit, and from then on each chunk blocked the event loop for the full pass.

## Decision

- The tool wraps the backend's prompt function. Each prompt first prints `__ARX_PERSISTENT_PWSH_PROMPT_<nonce>__` on its own line, where the nonce belongs to the latest submitted command, and then calls the backend's function, whose marker and prompt text stay last and unchanged. The line is printed only when the host asks for a prompt: a `prompt` frame in the call stack has the `Runspace` origin, or the debugger is active. Outside the debugger, a command that calls `prompt` does not print it, while a virtual environment's prompt function that calls the saved one does.
- A call that has no completion marker returns partial output only when the retained output ends with its own prompt line followed by one unterminated line. That covers `break` outside a loop and a debugger stop, whose prompt has a prefix.
- The submitted line must parse, because a line that does not parse sets no nonce and prints no completion marker. `quoteForPwsh` therefore also escapes U+201C, U+201D, and U+201E, which PowerShell accepts as double quotes, and turns control characters into `$([char]N)`, so a tab no longer reaches PSReadLine as a completion key.
- `BoundedTextBuffer` counts bytes and newlines as text arrives. It cuts the text when a limit is exceeded by a quarter, and before every read, so reads return the same text and `truncated` value as before.

## Alternatives considered

**Treat `stdin_read` without the completion marker as finished, as the bash tool does.** On Windows the shell's pid is always the foreground group, so a command that prints the marker and `arx> ` and then pauses for one poll interval would end the call early.

**Match `arx> ` at the end of the output.** The text is one backend's constant, and a command can print it.

**Drop the prompt fallback and wait only for the completion marker.** `break` outside a loop ends the submitted line before the marker, so the call would run to `timeoutMs` and reset the shell.

**Accept another command's prompt line after this command's echo.** It would also cover a line that does not parse, but it relies on how PSReadLine redraws the echo. Escaping removes the cause.

**Keep a queue of chunks and drop whole chunks from its head.** It holds less text above the limit but needs partial-chunk handling for the same result. Counting and cutting in batches keeps one string.

## Consequences

Measured on Linux with PowerShell 7.4.20 and 7.7.0, default settings, and foreground inspection replaced by what Windows reports: `Write-Output` calls went from about 3,570 ms to about 110 ms. A 4 KiB chunk after the byte limit went from about 550 ms to 0.04 ms on average, with single cuts of about 10 ms.

A command that printed the former private prompt and then stayed silent for 3.5 s ended the call early and lost its later output; it now runs to completion. A valid command with typographic double quotes used to break the submitted line and return a parser error; it now runs. A command that such quotes make invalid returns [PowerShell's error message](2026-12-22-persistent-pwsh-returns-the-error-message.md) and `[exit code: 1]`, like every other command that does not parse. The scrollback can hold a quarter more than its limits between reads.

The loader-composition suite disables the exact stdin-wait tier and requires a call to settle as `stdin_read`, so it fails on every host with pwsh, including the Windows lane, if the prompt stops matching. No measurement of the latency on a real Windows host exists.
