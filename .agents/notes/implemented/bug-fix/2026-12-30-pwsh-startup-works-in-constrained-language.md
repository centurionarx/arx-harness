# Agent Note: pwsh startup works in ConstrainedLanguage and on Windows PowerShell 5.1

Status: implemented

## Problem

Two lines of the pwsh bootstrap in [`pwsh-setup.ts`](../../../../packages/terminal/terminal-bash/src/pwsh-setup.ts) failed on real Windows hosts ([issue #429](https://github.com/centurionarx/arx-harness/issues/429)).

**Every persistent `pwsh` command in read-only mode ran to the startup timeout.** The Windows read-only sandbox starts pwsh in ConstrainedLanguage. The prompt function called `[Console]::Write` for its marker, and that mode refuses the method call. PowerShell replaces the prompt of a function that throws with `PS>`, so neither the marker nor `arx> ` appeared, and startup waited the full `timeoutMs`: 30 s by default, 300 s in the `minimal` agent preset. A real pwsh 7.6 on Linux with the mode set by hand reproduces it: the timeout error reports zero markers and ends in `PS>`.

**Windows PowerShell 5.1 kept saving history.** One `Set-PSReadLineOption` call passed `-PredictionSource` and `-HistorySaveStyle`. The PSReadLine 2.0.0 that ships with 5.1 has no `-PredictionSource`, and an unknown parameter fails the whole call. `HistorySaveStyle` stayed at `SaveIncrementally`, so the model's commands could enter the user's history file.

## Decision

The prompt function returns the marker and the prompt as one string built from core types. ConstrainedLanguage allows that, and the host writes the same bytes in the same order as before.

The bootstrap sets `HistorySaveStyle` first, in a call of its own, and then sets `PredictionSource` inside a `try` whose `catch` is empty. A PSReadLine without that option has no inline prediction to turn off.

## Alternatives considered

**Catch the refused `[Console]::Write` and still return the prompt.** Measured on Windows, it prints `arx> ` without the marker. Startup would pass through the whole-line proof, but every later command would wait for the silence bound.

**Check the PSReadLine version or its parameter list before setting `PredictionSource`.** It leaves no entry in `$Error`, but it adds a version table or a lookup to a line that PSReadLine echoes in full, for the same result.

**Remove the startup proof that accepts a prompt without a marker.** No measured host needs it now. It stays because removing it is a separate change to the readiness rules.

## Consequences

- Startup in ConstrainedLanguage settles on the prompt, as in the full language mode. It still prints two `Cannot create type` errors from the UTF-8 encoding pin, which that mode refuses, so non-ASCII output may follow the host code page there.
- On Windows PowerShell 5.1 the refused `PredictionSource` leaves one entry in `$Error` and prints nothing.
- PSReadLine saves a line before it runs it, so the bootstrap line itself can still enter the history file. The commands after it do not.
- The minimum `maxReadBytes`, derived from the prompt function source, is 81 bytes.

## Testing

[`loader-composition.spec.ts`](../../../../packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts) runs real shells through a `cordis.yml` composition, on the resolved pwsh everywhere and also on Windows PowerShell 5.1 on Windows. One case starts the shell in ConstrainedLanguage and requires a command to settle on the prompt; the other requires `HistorySaveStyle` to be `SaveNothing`. [`local.spec.ts`](../../../../packages/terminal/terminal-bash/tests/local.spec.ts) runs the PSReadLine line against a module without `-PredictionSource`, which covers the 5.1 failure on Linux and macOS; the root Vitest configuration excludes that package on Windows. These cases set the language mode by hand; they do not start the Windows sandbox. That case was measured once by hand on Windows Server 2025, with this change applied to release 1.0.183: in read-only mode the first command returned in 1.7 s and later ones in 0.3 s or less, on PowerShell 7.6 and 5.1. In workspace-write and full-access modes, no command text entered the history file on either version.
