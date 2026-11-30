/**
 * Deterministic provider adapter for the headless lost-spill-directory
 * snapshot. The first model response requests one `bash` call that removes
 * the host's private spill directory under `TMPDIR` and then prints more than
 * the output cap, so the subprocess service cannot create the spill file. The
 * second response ends the turn.
 */

import { LlmAdapter } from '@arx-ai/arx-llm'

// `${TMPDIR:?}` makes bash refuse the command when the test did not supply a private TMPDIR.
const COMMAND = 'rm -rf "${TMPDIR:?}"/arx-subprocess-* && seq 1 3000'

class LostSpillSnapshotAdapter extends LlmAdapter {
  requests = 0

  async * stream() {
    this.requests++
    if (this.requests === 1) {
      const block = { type: 'tool-call', id: 'call-overflow', name: 'bash', arguments: JSON.stringify({ command: COMMAND, description: 'Remove the spill directory, then overflow the output cap' }) }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 4 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = 'SPILL_CONTAINED'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Cordis plugin name. */
export const name = 'lost-spill-snapshot-backend'
/** Required LLM registry service. */
export const inject = ['llm']

/**
 * Register the adapter for the example's model route.
 * @param {import('@arx-ai/cordis').Context} ctx - plugin context carrying the LLM registry.
 */
export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new LostSpillSnapshotAdapter())
}
