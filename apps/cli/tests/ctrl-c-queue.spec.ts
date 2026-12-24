/**
 * Ctrl+C in a real terminal keeps the message queue. The source `arx` process
 * runs the shipped web composition in a pseudo-terminal (ConPTY on Windows),
 * so the key press reaches its SIGINT handler as it does for a user, on every
 * CI platform.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@arx-ai/cordis'
import { resolveExampleLaunch } from '@arx-ai/arx-loader-smoke'
import LocalSubprocessRuntime from '@arx-ai/arx-subprocess-local'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const srcBin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const SESSION = 'ctrl-c-queue'
const webApp = new URL('./fixtures/web-app-with-test-page.ts', import.meta.url).href
const RUNNING = 'running when Ctrl+C is pressed'
const QUEUED = 'queued when Ctrl+C is pressed'

describe('Ctrl+C with a queued message', () => {
  let home: string
  let ctx: Context
  let model: Server
  let modelRequests: string[]

  beforeEach(async () => {
    modelRequests = []
    // Accepts a model call and never finishes it.
    model = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => { body += chunk.toString() })
      request.on('end', () => {
        modelRequests.push(body)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(': waiting\n\n')
      })
    })
    await new Promise<void>((resolve) => { model.listen(0, '127.0.0.1', resolve) })

    home = mkdtempSync(join(tmpdir(), 'arx-ctrl-c-queue-'))
    const profileDir = join(home, 'profiles', 'ctrl-c-queue')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'arx-profile-ctrl-c-queue',
      private: true,
      dependencies: {},
      arx: { profile: { bundles: ['@arx-ai/arx-base', '@arx-ai/arx-web-app'] } },
    }))
    writeFileSync(join(profileDir, 'cordis.patch.yml'), [
      '- id: web-runtime',
      '  disabled: true',
      '- insert:',
      '    - id: web-runtime-with-test-page',
      `      name: '${webApp}'`,
      '      config: { openBrowser: false, printUrl: true, surfaceContext: true, trustedHosts: [] }',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      never-finishes:',
      '        displayName: Never finishes',
      '        apiKeyEnv: NEVER_FINISHES_API_KEY',
      '        api: openai-completions',
      `        baseURL: 'http://127.0.0.1:${(model.address() as AddressInfo).port}'`,
      '        models:',
      '          - id: never-finishes',
      '',
    ].join('\n'))
    writeFileSync(join(home, 'page.html'), '<main></main>')
    ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    model.closeAllConnections()
    await new Promise((resolve) => { model.close(resolve) })
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  /** Exchange a printed access link for the credential its page would hold. */
  async function redeem(link: URL) {
    const response = await fetch(new URL('/api/access', link), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: link.hash.slice('#access='.length) }),
    })
    expect(response.status).toBe(200)
    const { key } = await response.json() as { key: string }
    return { key, cookie: response.headers.get('set-cookie')!.split(';')[0]! }
  }

  /** Start `arx` in a terminal and resolve once it prints its access link. */
  async function startArx() {
    const launch = resolveExampleLaunch({
      srcBin, tsconfigPath, mode: 'src',
      configArgs: ['--profile', 'ctrl-c-queue', '--host', '127.0.0.1', '--port', '0'],
    })
    const terminal = await ctx.subprocess.spawnTerminal({
      argv: [launch.command, ...launch.args],
      cwd: home,
      env: {
        TSX_TSCONFIG_PATH: tsconfigPath,
        ARX_HOME: home,
        ARX_AGENTS_HOME: join(home, '.agents'),
        ARX_TELEMETRY_DISABLED: '1',
        ARX_TEST_PAGE_FILE: join(home, 'page.html'),
        NEVER_FINISHES_API_KEY: 'unused',
      },
      rows: 40,
      cols: 200,
      graceMs: 2_000,
    })
    let output = ''
    const link = await new Promise<URL>((resolve, reject) => {
      terminal.output.on('data', (chunk: Buffer) => {
        output += chunk.toString()
        const match = /arx web: (http:\/\/127\.0\.0\.1:\d+\/#access=[\w-]{43})/u.exec(output)
        if (match?.[1] !== undefined) resolve(new URL(match[1]))
      })
      void terminal.done.then(() => { reject(new Error(`arx ended before it printed its link; terminal output:\n${output}`)) }, reject)
    })
    const { key, cookie } = await redeem(link)
    return {
      // Node's WebSocket accepts request headers; the browser types declare only protocols.
      openEvents: () => Reflect.construct(WebSocket, [
        `ws://${link.host}/api/events.mux`, { protocols: ['arx.access', key], headers: { cookie } },
      ]) as WebSocket,
      call: async (method: string, payload: Record<string, unknown>): Promise<void> => {
        const response = await fetch(new URL(`/api/${method}`, link), {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie, 'x-arx-access': key },
          body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { sessionId: SESSION, ...payload } }),
        })
        expect(await response.json()).toMatchObject({ result: { ok: true } })
      },
      pressCtrlC: async (): Promise<number | null> => {
        await terminal.write('\x03')
        return (await terminal.done).exitCode
      },
    }
  }

  it('shows the queued message in the next process without running it', async () => {
    const first = await startArx()
    await first.call('session.create', { cwd: home })
    await first.call('session.selectModel', { provider: 'never-finishes', model: 'never-finishes' })
    const prompt = (text: string) => first.call('session.prompt', { mode: 'queue', content: [{ type: 'text', text }] })
    await prompt(RUNNING)
    await vi.waitFor(() => { expect(modelRequests.join()).toContain(RUNNING) }, { timeout: 15_000 })
    await prompt(QUEUED)
    expect(await first.pressCtrlC()).toBe(130)

    const second = await startArx()
    const frames: string[] = []
    const stream = second.openEvents()
    stream.addEventListener('message', ({ data }) => { frames.push(String(data)) })
    await new Promise((resolve) => { stream.addEventListener('open', resolve, { once: true }) })
    // Listing a session's models resumes its agent, as opening it in the page does.
    await second.call('session.models', {})
    await vi.waitFor(() => {
      expect(frames.filter(frame => frame.includes('"session/queue"')).join('\n')).toContain(QUEUED)
    }, { timeout: 10_000 })
    expect(await second.pressCtrlC()).toBe(130)
    expect(modelRequests.join()).not.toContain(QUEUED)
  }, 120_000)
})
