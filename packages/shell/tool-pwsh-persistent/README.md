# @arx-ai/arx-tool-pwsh-persistent

Model-facing `pwsh(command)` backed by one owner-scoped `ctx.terminals` shell. The package owns the tool contract and shell reuse; deployments select the terminal backend (a `terminal-bash` instance configured with `shellDialect: pwsh`) and sandbox policy. It is the Windows counterpart of `tool-bash-persistent`: same persistent-state contract, PowerShell dialect.

## Config

| Key | Default | Meaning |
|---|---:|---|
| `backendType` | `shell` | Registered terminal backend used for each Agent shell. |
| `timeoutMs` | `300000` | Wall-clock limit for one command; timeout closes the shell. |
| `maxOutputChars` | `16000` | Maximum retained command-output characters; fixed diagnostics are added afterward. |
| `description` | Persistent-shell description | Model-facing environment contract. |

## Model Experience

### Tool schema

#### What the model sees

The generated [`pwsh` schema](../../../docs/tool-catalog.md#arx-aiarx-tool-pwsh-persistent), including the configured `description`. The plugin contributes no standalone system-prompt section; the deployment owns persona and environment guidance.

#### Token effect

Fixed schema cost while `pwsh` is visible.

#### KV Cache effect

Prefix-stable while the configured description and schema remain unchanged.

### Tool results

#### What the model sees

Commands share one shell per Agent, so cwd, `$env:` variables, functions, and background jobs persist across calls. Results exclude private completion markers, the shell prompt, and the echoed input line (PSReadLine renders submitted input back into the stream; the marker-anchored extraction and the wrapper-source strip remove it). A nonzero wrapped command appends `[exit code: N]` — the exact native exit code when the command ran a native program, `1` when a PowerShell error ended the command, whatever an earlier native program returned. That error's message follows the output the command produced before it. An error that does not end the command, such as `Get-Item` on a missing path, shows its message without an exit code. A shell that exits before reporting that status instead appends `[shell exited: code N]`, `[shell killed by signal: SIG]`, or `[shell exited]` when the backend supplies neither (Windows forced termination reports exit 1 without a signal), then resets and tells the model that the next call starts fresh. Long output keeps the earliest retained prefix plus a clipping notice; if the terminal has already dropped that prefix, the result says so explicitly. Timeout returns bounded partial output, closes the uncertain shell, and reports the reset.

#### Token effect

Data-dependent. `maxOutputChars` bounds retained command output; fixed clipping, lost-prefix, status, timeout, and reset diagnostics can extend the result.

#### KV Cache effect

Append-only tool results follow the reusable request prefix.

## Known Limitations and Deferred Work

- The error message comes after the command's output, so `maxOutputChars` clips it together with the end of long output; the exit code remains.
- An error view that quotes the source line shows part of the private wrapper around the command. Windows PowerShell 5.1 always uses such a view; PowerShell 7 does so when `$ErrorView` is `NormalView`. With `DetailedView`, a parse error quotes the whole wrapper, markers included, and its message can be lost.
- The tool requires an owning Agent and a real terminal backend with a pwsh dialect (Windows ConPTY or a POSIX pwsh).
- **Input echo is unavoidable**: PowerShell's PSReadLine renders submitted input back into the terminal stream, and there is no `stty -echo` equivalent; the backend bootstrap turns off its inline prediction, so the echo carries no history text. The marker-anchored extraction excludes the echo in complete results; the wrapper-source strip covers fallback paths, but a wrapper that wraps across the terminal width may leave a partial echo in partial-output results, bounded by `maxOutputChars`.
- The wrapper escapes control characters and every PowerShell double quote, including the typographic ones, so PSReadLine never receives a control character from a command as a key and the submitted line always parses.
- The tool wraps the backend's `prompt` function: each prompt first prints a private line that names the latest command, then the backend's own marker and prompt text, which the backend needs unchanged to report readiness without waiting for silence. A command that returns to the prompt without its completion marker, such as `break` outside a loop or a debugger stop, is recognized by that line. Prompt text that a command prints, or gets by calling `prompt`, does not end the call, because the line is printed only for the host's own prompt; while the debugger is active, a command that calls `prompt` prints the line into its result.
- A model redefinition of the `prompt` function removes both the readiness marker and that private line; the shell then settles on the silence tier instead of the marker fast path, and a command that ends without its completion marker runs to `timeoutMs`.
- There is no interactive stdin during a command: a foreground command that reads input blocks until the readiness timeout, which resets the shell.
- SIGTSTP/SIGHUP are unavailable on Windows (backend-rejected); SIGINT is delivered as a console-wide Ctrl-C input write, which at a prompt cancels the pending line instead of signalling a process.
- Under the Windows ACL sandbox's read-only mode, pwsh starts in ConstrainedLanguage, which may deny the bootstrap's `[Console]::` encoding pin and prompt marker. Commands can still settle through the printable prompt and silence tier, but non-ASCII output may follow the host code page.
- The BEL-terminated OSC marker remains a readiness signal only; a BEL event channel to the model stays deferred, aligned with the current implementation.
