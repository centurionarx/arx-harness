import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { supervisorScenario } from '../scenario.ts'

// A worker needs an inherited listening descriptor and process groups, which Windows does not have.
it.skipIf(process.platform === 'win32')('isolates two users in worker processes and ends the command of a blocked one', async () => {
  expect(await supervisorScenario()).toBe(await readFile(new URL('../snapshot.expected.md', import.meta.url), 'utf8'))
}, 180_000)
