/**
 * pwsh startup setup source and the retained size its readiness checks need.
 * @module @arx-ai/arx-terminal-bash/pwsh-setup
 */

import { Buffer } from 'node:buffer'
import { CONTROLLED_PROMPT } from './sanitize.ts'

/**
 * The pwsh prompt function that emits the shared OSC `133;D;` + BEL marker
 * before every prompt, mirroring bash's PROMPT_COMMAND. The marker is part of
 * the returned text because ConstrainedLanguage, the mode of the Windows
 * read-only sandbox, refuses `[Console]::Write`, and PowerShell replaces the
 * prompt of a function that throws with `PS>`. `[char]27`/`[char]7`
 * build the control bytes at runtime because raw ESC characters in submitted
 * input are unreliable under PSReadLine.
 */
export const PWSH_PROMPT_SETUP =
  "function prompt { [char]27 + ']133;D;' + [int]$LASTEXITCODE + [char]7 + '" + CONTROLLED_PROMPT + "' }"

/**
 * PSReadLine settings the bootstrap applies before any command: inline
 * prediction renders text from earlier sessions' history into the echo, and
 * saved history would write the model's commands into the user's own
 * history file. Guarded so a host without the module runs the same line.
 * The options are set separately, history first, because the PSReadLine 2.0.0
 * of Windows PowerShell 5.1 has no `-PredictionSource` and an unknown
 * parameter makes the whole call fail. The empty `catch` swallows only that
 * error: such a version has no inline prediction to turn off.
 */
export const PWSH_READLINE_SETUP =
  'if (Get-Module PSReadLine) { Set-PSReadLineOption -HistorySaveStyle SaveNothing; try { Set-PSReadLineOption -PredictionSource None } catch { } }; '

/** The setup source that precedes the quoted prompt literal, ending at its opening quote. */
export const PROMPT_LITERAL_LEAD = PWSH_PROMPT_SETUP.slice(0, PWSH_PROMPT_SETUP.indexOf(`'${CONTROLLED_PROMPT}'`) + 1)

/**
 * Smallest `maxReadBytes` the pwsh startup checks can work with. Startup reads
 * the retained tail cut to `maxReadBytes`: detecting the stalled echo needs the
 * whole {@link PWSH_PROMPT_SETUP}, and the proof without a prompt marker needs
 * {@link PROMPT_LITERAL_LEAD}, a line break, and the controlled prompt. A
 * shorter tail cannot hold the echoed lead, so that proof would accept the
 * echoed prompt literal as the shell's prompt. The value assumes no line break
 * inside the echo and no whitespace after the prompt; each such byte also
 * takes room in the tail.
 */
export const MIN_MAX_READ_BYTES = Math.max(
  Buffer.byteLength(PWSH_PROMPT_SETUP),
  Buffer.byteLength(PROMPT_LITERAL_LEAD) + Buffer.byteLength('\n') + Buffer.byteLength(CONTROLLED_PROMPT),
)

/**
 * Newest retained lines that each pwsh startup check reads. The echoed setup
 * source can span several of them when the terminal breaks it into rows.
 */
export const STARTUP_READ_LINES = 20

/**
 * Smallest `scrollbackLines` the pwsh startup checks can work with: the lines
 * they read. The proof without a prompt marker needs the retained scrollback to
 * hold every row of {@link PROMPT_LITERAL_LEAD} before the controlled prompt
 * line. With fewer lines a row of that source can drop out, or with one line
 * only the prompt line remains, and the proof would accept the echoed prompt
 * literal as the shell's prompt. The value assumes the echoed source before the
 * prompt literal and the prompt line fit in {@link STARTUP_READ_LINES} rows.
 */
export const MIN_SCROLLBACK_LINES = STARTUP_READ_LINES
