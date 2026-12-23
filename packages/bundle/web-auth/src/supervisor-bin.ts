#!/usr/bin/env node
/**
 * Process entry of the supervisor. The service manager passes the relay socket as file descriptor 3 and the path of
 * the configuration as the only argument.
 * @module @arx-ai/arx-web-auth/supervisor-bin
 */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { z } from 'zod'
import { readServiceConfig, runService } from './service.ts'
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

const config = await readServiceConfig(process.argv[2] as string, configSchema)
const supervisor = await createSupervisor(config.supervisor, systemdHost(config.systemd), (line) => {
  process.stderr.write(`${NAME}: ${line}\n`)
})
const relay = createServer(supervisor.relay).listen({ fd: LISTEN_FD })
await once(relay, 'listening')
const control = createTlsServer(config.tls, supervisor.control).listen(config.listen)
await once(control, 'listening')
runService(NAME, () => supervisor.close())
