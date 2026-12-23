/**
 * What the long-running programs of the deployment share as systemd services: the configuration file, readiness, the
 * watchdog and the stop.
 * @module @arx-ai/arx-web-auth/service
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { installFailLoud } from '@arx-ai/arx-app-boot'

/**
 * Read a JSON configuration. It contains credentials, so an error names the field and never quotes the text.
 * @param path - File that only this service can read.
 * @param schema - Closed schema of the file.
 * @returns The parsed configuration.
 */
export async function readServiceConfig<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  let value: unknown
  try { value = JSON.parse(await readFile(path, 'utf8')) }
  catch (error) {
    // The message of the parser quotes the text.
    throw error instanceof SyntaxError ? new Error('the configuration is not valid JSON') : error
  }
  const config = schema.safeParse(value)
  if (!config.success) throw new Error('invalid configuration: ' + z.prettifyError(config.error))
  return config.data
}

/**
 * Tell systemd that the service is ready, answer its watchdog, and end the process on SIGTERM.
 * @param name - Diagnostic prefix.
 * @param close - Stops the service. A rejection ends the process with 1.
 */
export function runService(name: string, close: () => Promise<void>): void {
  const report = (line: string): void => { process.stderr.write(`${name}: ${line}\n`) }
  // Without an answer systemd times out and replaces the process, so a failure needs no other handling.
  const notify = (state: string): void => {
    if (process.env.NOTIFY_SOCKET === undefined) return
    execFile('systemd-notify', [state], (error) => { if (error !== null) report('systemd-notify failed') })
  }
  installFailLoud(name, process, close)
  notify('--ready')
  // A blocked event loop misses its beats, and systemd then replaces the service.
  const watchdog = Number(process.env.WATCHDOG_USEC ?? 0) / 1000
  if (watchdog > 0) setInterval(() => { notify('WATCHDOG=1') }, watchdog / 3).unref()
  process.once('SIGTERM', () => {
    close().then(() => process.exit(0), (error: unknown) => {
      report(`stop failed: ${(error as Error).name}`)
      process.exit(1)
    })
  })
}
