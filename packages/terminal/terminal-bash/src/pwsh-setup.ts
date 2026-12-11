/**
 * pwsh startup setup source and the retained size its readiness checks need.
 * @module @arx-ai/arx-terminal-bash/pwsh-setup
 */

import { Buffer } from 'node:buffer'
import { CONTROLLED_PROMPT } from './sanitize.ts'

/**
 * The pwsh prompt function that emits the shared OSC `133;D;` + BEL marker
 * before every prompt, mirroring bash's PROMPT_COMMAND. `[char]27`/`[char]7`
 * build the control bytes at runtime because raw ESC characters in submitted
 * input are unreliable under PSReadLine.
 */
export const PWSH_PROMPT_SETUP =
  "function prompt { [Console]::Write([char]27 + ']133;D;' + [int]$LASTEXITCODE + [char]7); '" + CONTROLLED_PROMPT + "' }"

/**
 * PSReadLine settings the bootstrap applies before any command: inline
 * prediction renders text from earlier sessions' history into the echo, and
 * saved history would write the model's commands into the user's own
 * history file. Guarded so a host without the module runs the same line.
 */
export const PWSH_READLINE_SETUP =
  'if (Get-Module PSReadLine) { Set-PSReadLineOption -PredictionSource None -HistorySaveStyle SaveNothing }; '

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
 * Smallest `scrollbackLines` the pwsh proof without a prompt marker can work
 * with: the retained scrollback must hold the line that ends with
 * {@link PROMPT_LITERAL_LEAD} and the controlled prompt line after it. With
 * fewer lines only the prompt line is retained, the text before it is empty,
 * and the proof would accept the echoed prompt literal as the shell's prompt.
 * The value assumes no line break inside the echo.
 */
export const MIN_SCROLLBACK_LINES = `${PROMPT_LITERAL_LEAD}\n${CONTROLLED_PROMPT}`.split('\n').length
