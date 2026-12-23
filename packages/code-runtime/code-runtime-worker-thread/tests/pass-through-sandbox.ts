import { SandboxProvider } from '@arx-ai/arx-sandbox'
import type { ConfinedArgv } from '@arx-ai/arx-sandbox'

/** Starts the confined worker's process without a barrier, so its behavior is testable on every host. */
export class PassThroughSandbox extends SandboxProvider {
  confine(argv: readonly string[]): ConfinedArgv {
    return { argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}
