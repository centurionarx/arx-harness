# Agent Note: Persistent pwsh returns the error message

Status: implemented

## Problem

`arx-tool-pwsh-persistent` runs each command with `Invoke-Expression` inside a `try` block whose `catch` block only recorded failure. When an error ended the command, the model received `[exit code: 1]` and nothing about the cause. This covered `throw`, `-ErrorAction Stop`, unknown commands, parse errors, and exceptions from .NET methods. Errors that do not end the command, such as `Get-Item missing`, already showed their message.

The status was also wrong after a native program. `$LASTEXITCODE` took precedence over the caught error, so a native program that exited 0 followed by `throw` returned an empty successful result.

Output above `maxOutputChars` kept only its beginning, so the message after a long output was clipped too. `arx-tool-bash-persistent` clipped the same way.

Both tools also lost everything when a command printed more than the scrollback holds, then stayed silent for one readiness wait, and ended without its completion marker by `exit`, `break`, or a timeout: the send that settled on silence replaced the output collected so far with its own empty output.

## Decision

- The `catch` block writes the error record (`$_`) to the output stream. PowerShell formats it with its own error view, after any object output that is still pending.
- A caught error always reports status 1. The native exit code decides the status only when the command reached its end.
- In both persistent tools, output above `maxOutputChars` keeps the first and last halves of that limit, with the clipping notice between them. The notice touches the text on both sides, so half of a cut line does not look like a complete line.
- In both persistent tools, a send without output leaves the collected output unchanged.

## Alternatives considered

**`$_ | Out-Default`.** It starts a second formatter, so the message appears before a table that the first formatter has not yet printed.

**`$_ | Out-String`.** The order is correct, but the result gains a blank line.

**Keep the whole beginning and reserve room only for the caught message.** Native programs also print their errors last, and the tool cannot tell those lines from the rest.

**Remove the `try` block and let the shell report the error.** PowerShell would then continue with the next statement after an unknown command, and `throw` would end the submitted line before the completion marker.

## Consequences

Verified on Linux with PowerShell 7.4.20 and 7.7.0. A command that ran a native program and then failed in PowerShell reports 1 instead of the native exit code; the native program's own output still precedes the message. A clipped result shows half as much of the beginning as before.

The loader-composition suite runs the error cases on the resolved `pwsh` and, on Windows, also on Windows PowerShell 5.1, which formats the message differently. The `persistent-pwsh-error-turn` and `persistent-tools` snapshots pin the clipped results the model receives.
