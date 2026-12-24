#!/usr/bin/env node
/**
 * Process entry of control. The first argument is the path of the configuration. With a second one, the path of a file
 * with the administrator's first password, the program initializes a new deployment and ends.
 * @module @arx-ai/arx-web-auth/control-bin
 */
import { readFile } from 'node:fs/promises'
import { assertPages, CONTROL_NAME, controlConfigSchema, initializeControl, startControl } from './control.ts'
import { readServiceConfig, runService } from './service.ts'

const [configPath, passwordPath] = process.argv.slice(2)
const secrets = process.env.RUNTIME_DIRECTORY
if (configPath === undefined || !secrets) throw new Error('usage: RUNTIME_DIRECTORY=<private directory> arx-web-auth-control <configuration> [<first password>]')
const config = await readServiceConfig(configPath, controlConfigSchema)
if (passwordPath === undefined) {
  await assertPages()
  const ctx = await startControl(config, secrets)
  runService(CONTROL_NAME, () => ctx.fiber.dispose())
  // This process can no longer confirm the end of any work. The unhandled rejection ends it with 1, and the service
  // manager then replaces it together with the supervisor and every worker.
  void ctx.isolatedProjectRuntime.closed.then(() => { throw new Error('a worker operation has no confirmed end') })
} else await initializeControl(config, secrets, (await readFile(passwordPath, 'utf8')).trim())
