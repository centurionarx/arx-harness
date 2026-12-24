/**
 * Runnable keyless web-auth deployment: real control composition, supervisor and worker processes, with a scripted
 * model server in place of the provider. Accounts, files, ports and processes are disposable.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, RequestListener, Server } from 'node:http'
import { access, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { credentialRef } from '@arx-ai/arx-credentials'
import { RpcId } from '@arx-ai/arx-host-apiproxy/api'
import type { SessionId } from '@arx-ai/arx-session'
import type { RequestAuthority } from '@arx-ai/arx-web-identity'
import * as BrokerHttp from '../../packages/host/isolated-project-runtime/src/broker-http.ts'
import { FIXTURE_CREDENTIAL, storageHarness } from '../../packages/identity/project-storage/tests/harness.ts'
import { createSupervisor, supervisorConfigSchema } from '../../packages/bundle/web-auth/src/supervisor.ts'
import type { Supervisor } from '../../packages/bundle/web-auth/src/supervisor.ts'
import { processHost } from './process-host.ts'

interface ModelRequest { messages: { role: string; content: unknown; tool_calls?: unknown }[]; tools?: unknown[] }

async function listen(server: Server, path?: string): Promise<string> {
  if (path === undefined) server.listen(0, '127.0.0.1')
  else server.listen(path)
  await once(server, 'listening')
  return path ?? `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

/** A user message of the form `run: <command>`, or `run 3 times: <command>`, makes this model call bash that often and then answer. */
function scriptedModel(credentials: Set<string | undefined>, requests: ModelRequest[]): RequestListener {
  return (request, response) => {
    void (async () => {
      credentials.add(request.headers.authorization)
      const { messages, tools } = await json(request) as ModelRequest
      if (tools !== undefined) requests.push({ messages, tools })
      const order = /run(?: (\d+) times)?: (.*?)"/
      const asked = messages.findLastIndex(message => message.role === 'user' && order.test(JSON.stringify(message.content)))
      const [, times = 1, script] = order.exec(JSON.stringify(messages[asked]?.content)) ?? []
      const answered = messages.slice(asked).filter(message => message.role === 'tool').length
      const command = tools === undefined || answered >= Number(times) ? undefined : script
      const send = (delta: object, finish: string | null): void => {
        response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'small',
          choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (command === undefined) { send({ role: 'assistant', content: 'done' }, null); send({}, 'stop') }
      else {
        send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + randomUUID(), type: 'function',
          function: { name: 'bash', arguments: JSON.stringify({ command: JSON.parse(`"${command}"`) as string, description: 'Run the command' }) } }] }, null)
        send({}, 'tool_calls')
      }
      response.end('data: [DONE]\n\n')
    })()
  }
}

/**
 * Run two users against isolated workers, then block one of them during a command.
 * @returns Acceptance lines without ids, paths or credentials.
 */
export async function supervisorScenario(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'arx-sup-')))
  const servers: Server[] = []
  const closers: (() => Promise<void>)[] = [() => rm(root, { recursive: true, force: true })]
  const serve = async (handler: RequestListener, path?: string): Promise<string> => {
    const server = createServer(handler)
    servers.push(server)
    return await listen(server, path)
  }
  try {
    const credentials = new Set<string | undefined>(), requests: ModelRequest[] = []
    const provider = await serve(scriptedModel(credentials, requests))
    // Control and the supervisor name each other, so the endpoint exists before the supervisor behind it.
    const started = Promise.withResolvers<Supervisor>(), received: string[] = []
    const endpoint = await serve((request, response) => {
      void started.promise.then((value) => { value.control(request, response); received.push(request.url as string) })
    })
    const control = await storageHarness({ endpoint, http: true,
      // A request may wait for the start of its worker, which boots from source here.
      runtimeConfig: { requestTimeoutMs: 60_000, cancellationTimeoutMs: 30_000 },
      extraPlugins: [{ name: '@arx-ai/arx-isolated-project-runtime/broker-http', plugin: BrokerHttp }] })
    closers.push(() => control.close())
    const credential = randomBytes(32).toString('base64url'), key = 'Bearer ' + randomBytes(16).toString('hex')
    await control.ctx.credentials.set(credentialRef(FIXTURE_CREDENTIAL), credential)
    const { host, live, stderr } = processHost(root, control.volumeRoot)
    const relaySocket = join(root, 'relay'), egressSocket = join(root, 'egress')
    const lines: string[] = []
    const eventually = async (what: string, check: () => Promise<boolean>): Promise<void> => {
      const deadline = Date.now() + 60_000
      while (!await check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; diagnostics: ${JSON.stringify([...lines, ...stderr])}`)
        await delay(50)
      }
    }
    const supervisor = await createSupervisor(supervisorConfigSchema.parse({ credential, controlOrigin: control.url, relaySocket,
      egressSocket, maxWorkers: 2, startTimeoutMs: 50_000, probeTimeoutMs: 10_000, idleWorkerMs: 600_000,
      models: { providers: { 'company/model': { baseURL: provider, headers: { authorization: key },
        profile: { api: 'openai-completions', models: [{ id: 'small', contextWindow: 65536, maxTokens: 1024 }] } } },
      requestsPerHour: 100, concurrentRequests: 4, maxRequestBytes: 4 * 1024 * 1024 },
      defaultModel: { provider: 'company/model', model: 'small' },
      history: { requestTimeoutMs: 10_000, maxResponseBytes: 16 * 1024 * 1024, rawPageBytes: 128 * 1024 } }), host,
    (line) => { lines.push(line) })
    started.resolve(supervisor)
    closers.push(() => supervisor.close())
    await serve(supervisor.relay, relaySocket)
    const egress = createServer().on('connect', ({ url }: IncomingMessage, client) => {
      client.end(`HTTP/1.1 ${url === 'listed.invalid:443' ? '200 OK' : '403 Forbidden'}\r\n\r\n`)
    })
    servers.push(egress)
    await listen(egress, egressSocket)

    const runtime = control.ctx.isolatedProjectRuntime
    const call = async (authority: RequestAuthority, method: string, payload: object, signal?: AbortSignal): Promise<unknown> => {
      const answer = await runtime.invoke(authority, undefined, { type: 'client-request', rpcId: RpcId(randomUUID()), method, payload }, signal)
      if (!answer.ok) throw new Error(method + ' failed: ' + JSON.stringify(answer))
      return answer.value
    }
    const open = async (index: number) => {
      const { authority, userId } = control.users[index] as typeof control.users[number]
      const project = await control.ctx.projectStorage.createProject(authority, 'Project')
      const { workspaceId } = await control.ctx.projectStorage.createWorkspace(authority, project.projectId, 'Workspace')
      const { sessionId } = await call(authority, 'session.create', { workspaceId }) as { sessionId: SessionId }
      const { volumePath } = await control.ctx.projectStorage.provision(authority, workspaceId)
      const events = async () => (await control.ctx.sessionPersistence.readFrom(sessionId, 0)).events
      const turns = async () => (await events()).filter(event => event.type === 'turn/start').length
      let earlier = 0
      const prompt = async (command: string, times = 1): Promise<void> => {
        earlier = await turns()
        await call(authority, 'session.prompt', { sessionId, mode: 'queue',
          content: [{ type: 'text', text: `run${times === 1 ? '' : ` ${String(times)} times`}: ${command}` }] })
      }
      /** Wait for the end of the prompted turn, and return what its tool answered, as control stored it. */
      const answer = async (): Promise<string> => {
        await eventually('the turn', async () => await turns() > earlier
          && (await events()).findLast(event => event.type === 'turn/start' || event.type === 'turn/end')?.type === 'turn/end')
        const result = (await events()).findLast(event => event.type === 'tool/result')
        const [block] = result?.type === 'tool/result' ? result.data.message.content : []
        const [text] = block?.type === 'tool-result' && Array.isArray(block.content) ? block.content : []
        return text?.type === 'text' ? text.text.trim().replaceAll('\n', ' ') : 'no text'
      }
      const turn = async (command: string): Promise<string> => { await prompt(command); return await answer() }
      const beat = join(volumePath, 'beat'), stop = join(volumePath, 'stop')
      /**
       * Start a command that writes to the volume until `finish`, and wait until it runs. A killed test run cannot stop
       * it, so it also ends by itself after about three minutes, or when the volume is removed.
       */
      const running = async (): Promise<void> => {
        await Promise.all([rm(beat, { force: true }), rm(stop, { force: true })])
        await prompt('for i in $(seq 1800); do [ -e stop ] && break; echo >> beat || break; sleep 0.1; done; echo finished')
        await eventually('the command', () => access(beat).then(() => true, () => false)) // The command has not started yet.
      }
      /** Whether that command still writes. A process id does not tell: a sandbox can have its own numbers. */
      const runs = async (): Promise<boolean> => {
        const before = (await stat(beat)).size
        for (let tries = 0; tries < 20; tries++) {
          await delay(100)
          if ((await stat(beat)).size > before) return true
        }
        return false
      }
      const finish = (): Promise<void> => writeFile(stop, '')
      /**
       * Prompt a turn of several commands. Until it ends, open a page with its event stream and a file suggestion, and
       * reload it after a moment.
       */
      const reloading = async (command: string, times: number): Promise<string> => {
        const loads = async (page: AbortController): Promise<void> => {
          const stream = (async () => { for await (const frame of runtime.streamMux(authority, page.signal)) void frame })()
          // Either answered or abandoned with the page.
          const files = call(authority, 'fileReferences/list', { args: { agentId: sessionId, query: '' } }, page.signal).catch(() => {})
          await delay(150)
          page.abort()
          await Promise.all([stream, files])
        }
        await prompt(command, times)
        let ended = false
        const last = answer().finally(() => { ended = true })
        const reloads = (async () => { while (!ended) await loads(new AbortController()) })()
        await Promise.all([last, reloads])
        const log = await events(), turn = log.slice(log.findLastIndex(event => event.type === 'turn/start'))
        const end = turn.at(-1)
        return `${String(turn.filter(event => event.type === 'tool/result').length)} of ${String(times)} commands answered, `
          + `turn ${end?.type === 'turn/end' ? end.data.reason.kind : 'open'}`
      }
      return { authority, userId, sessionId, workspaceId, volumePath, turn, running, runs, finish, reloading, answer }
    }
    const a = await open(0), b = await open(1)
    const secrets = `env | grep -c -e '${credential}' -e '${key.slice('Bearer '.length)}'`
    const receipt = [
      `- User A runs a command that writes a file and counts credentials in its environment: ${await a.turn('echo private > note.txt; ' + secrets)}.`,
      `- The file is in the volume of A: ${(await readFile(join(a.volumePath, 'note.txt'), 'utf8')).trim()}.`,
      `- User B runs in another process and lists its own volume: ${await b.turn('ls | wc -l')} files, ${String(live.size)} worker processes.`,
      `- User B opens the session of A: ${await call(b.authority, 'session.history', { sessionId: a.sessionId })
        .then(() => 'answered', (error: unknown) => 'refused with ' + String((error as { status?: number }).status))}.`,
      `- The model server saw only the configured credential: ${String(credentials.size === 1 && credentials.has(key))}.`,
    ]

    const ask = (site: string): string =>
      `exec 3<>/dev/tcp/127.0.0.1/\${HTTPS_PROXY##*:}; printf 'CONNECT ${site}:443 HTTP/1.1\\r\\n\\r\\n' >&3; head -n 1 <&3 | tr -d '\\r'`
    receipt.push(`- A command of B asks the internet proxy for a listed site: ${await b.turn(ask('listed.invalid'))}, `
      + `for another one: ${await b.turn(ask('other.invalid'))}.`)

    // The request after the tool call holds everything that the model saw in the first turn of A.
    const seen = requests.find(({ messages }) => messages.at(-1)?.role === 'tool') as ModelRequest
    const tools = seen.tools as { function: { name: string } }[]
    const transcript = [...seen.messages.map(({ role, content, tool_calls: calls }) =>
      `[${role}] ${typeof content === 'string' ? content : JSON.stringify(calls)}`), `[tools] ${tools.map(tool => tool.function.name).join(', ')}`]
      .join('\n\n').replaceAll(a.volumePath, '<volume>').replaceAll(credential, '<supervisor credential>')
      .replaceAll(key.slice('Bearer '.length), '<provider credential>').replaceAll(/call_[\w-]+/g, '<call>')

    // B leaves a page while it loads the history. The worker is paused, so the request is certainly unanswered then.
    await b.running()
    const [volume, worker] = [...live].find(([name]) => b.volumePath.endsWith(name)) as [string, { child: { pid?: number } }]
    const page = new AbortController(), count = received.length
    process.kill(worker.child.pid as number, 'SIGSTOP')
    const history = call(b.authority, 'session.history', { sessionId: b.sessionId }, page.signal).then(() => 'answered', () => 'abandoned')
    await eventually('the history request', () => Promise.resolve(received.slice(count).includes('/api/session.history')))
    page.abort()
    process.kill(worker.child.pid as number, 'SIGCONT')
    const left = await history, survived = await b.runs()
    await b.finish()
    receipt.push(`- User B leaves a page that loads the history during a command: request ${left}, command still running ${String(survived)}, `
      + `its answer: ${await b.answer()}.`)
    const before = worker.child.pid
    receipt.push(`- User B reloads the open page again and again during a turn: ${await b.reloading('sleep 0.2; echo step', 12)}, `
      + `same worker ${String(live.get(volume)?.child.pid === before)}.`)
    // The worker of B dies during a command, and the session continues in the next one.
    await b.running()
    process.kill(-(worker.child.pid as number), 'SIGKILL')
    await eventually('the stop of the dead worker', () => Promise.resolve(!live.has(volume)))
    await b.finish() // Only the production host ends the commands of a worker that was killed.
    receipt.push(`- The worker of B is killed during a command, and the same session continues: ${await b.turn('echo resumed')}.`)

    // The second turn of A is still running a command when the administrator blocks A.
    await a.running()
    const running = await a.runs()
    await control.ctx.webIdentity.setStatus(control.master as RequestAuthority, a.userId, 'BLOCKED')
    receipt.push(
      `- The administrator blocks A during a command: running before ${String(running)}, after ${String(await a.runs())}; `
        + `${String(live.size)} worker process left.`,
      `- User A sends another request: ${await call(a.authority, 'session.history', { sessionId: a.sessionId })
        .then(() => 'answered', (error: unknown) => 'refused with ' + String((error as { status?: number }).status))}.`,
      `- User B is still answered: ${JSON.stringify(await call(b.authority, 'session.list', {}).then(() => true))}.`,
      `- Diagnostics of the supervisor and of the workers: ${JSON.stringify([...lines, ...stderr]).replaceAll(volume, '<volume of B>')}.`,
    )
    return '# Isolated web-auth deployment\n\n' + receipt.join('\n')
      + '\n\n## First turn of user A as the model received it\n\n```text\n' + transcript + '\n```\n'
  } finally {
    for (const close of closers.reverse()) await close()
    for (const server of servers) { server.closeAllConnections(); server.close() }
  }
}
