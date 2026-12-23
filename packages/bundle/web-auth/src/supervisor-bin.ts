#!/usr/bin/env node
/**
 * Process entry of the supervisor. The service manager passes the relay socket as file descriptor 3 and the path of
 * the configuration as the only argument.
 * @module @arx-ai/arx-web-auth/supervisor-bin
 */
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { z } from 'zod'
import { installFailLoud } from '@arx-ai/arx-app-boot'
import { createSupervisor, supervisorConfigSchema } from './supervisor.ts'
import { systemdHost } from './systemd-host.ts'

const NAME = 'arx-web-auth-supervisor'
/** First file descriptor that systemd passes to a socket-activated service. */
const LISTEN_FD = 3

const configSchema = z.object({
  /** Address on which control reaches the supervisor. */
  listen: z.object({ host: z.string().min(1), port: z.number().int().min(0).max(65535) }).strict(),
  /** PEM certificate chain and private key of that address. */
  tls: z.object({ cert: z.string().min(1), key: z.string().min(1) }).strict(),
  systemd: z.object({ commandTimeoutMs: z.number().int().positive(), socketDirectory: z.string().startsWith('/'),
    controlGroup: z.string().startsWith('/') }).strict(),
  supervisor: supervisorConfigSchema,
}).strict()

const report = (line: string): void => { process.stderr.write(`${NAME}: ${line}\n`) }

/** The configuration contains credentials, so an error names the field and never quotes the text. */
function parseConfig(text: string): z.infer<typeof configSchema> {
  let value: unknown
  try { value = JSON.parse(text) }
  catch { throw new Error('the configuration is not valid JSON') } // The message of the parser quotes the text.
  const config = configSchema.safeParse(value)
  if (!config.success) throw new Error('invalid configuration: ' + z.prettifyError(config.error))
  return config.data
}
/** Tell the service manager a state. Without an answer it times out and replaces the process, so a failure needs no other handling. */
function notify(state: string): void {
  if (process.env.NOTIFY_SOCKET === undefined) return
  execFile('systemd-notify', [state], (error) => { if (error !== null) report('systemd-notify failed') })
}

const config = parseConfig(await readFile(process.argv[2] as string, 'utf8'))
const supervisor = await createSupervisor(config.supervisor, systemdHost(config.systemd), report)
installFailLoud(NAME, process, () => supervisor.close())
const relay = createServer(supervisor.relay).listen({ fd: LISTEN_FD })
await once(relay, 'listening')
const control = createTlsServer(config.tls, supervisor.control).listen(config.listen)
await once(control, 'listening')
notify('--ready')
// A blocked event loop misses its beats, and the service manager then replaces the supervisor and every worker.
const watchdog = Number(process.env.WATCHDOG_USEC ?? 0) / 1000
if (watchdog > 0) setInterval(() => { notify('WATCHDOG=1') }, watchdog / 3).unref()
process.once('SIGTERM', () => {
  supervisor.close().then(() => process.exit(0), (error: unknown) => {
    report(`stop failed: ${(error as Error).name}`)
    process.exit(1)
  })
})
