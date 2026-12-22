/** Per-launch access credential: link redemption over real HTTP and the two-part request check. */
import { once } from 'node:events'
import { Context } from '@arx-ai/cordis'
import WebSocket from 'ws'
import type { ApiProxy } from '@arx-ai/arx-host-apiproxy/api'
import WebServer from '@arx-ai/arx-host-webserver'
import { afterEach, describe, expect, it } from 'vitest'
import { ACCESS_HEADER, ACCESS_PATH, ACCESS_SUBPROTOCOL, MUX_EVENTS_PATH } from '../src/api-path.ts'
import * as Connection from '../src/index.ts'
import { LaunchAccess } from '../src/launch-access.ts'

let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
})

/** Boot the local connection plugin over a real loopback server. */
async function serve(): Promise<{ origin: string; code: () => string; reload: () => Promise<void> }> {
  const root = new Context()
  ctx = root
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  // The downlinks open and stay silent: these tests cover only their handshake.
  const idle = async function* (_request: unknown, signal: AbortSignal): AsyncGenerator<never> {
    await once(signal, 'abort')
  }
  root.provide('apiProxy', { events: { mux: idle, host: idle } } as unknown as ApiProxy)
  const fiber = root.plugin(Connection)
  await fiber
  return {
    origin: `http://127.0.0.1:${String(root.webServer.port)}`,
    reload: async () => {
      await fiber.dispose()
      await root.plugin(Connection)
    },
    code: () => {
      const code = root.connection.accessCode()
      if (code === undefined) throw new Error('local mode issues a link code')
      return code
    },
  }
}

function redeem(origin: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(origin + ACCESS_PATH, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
}

/** Assertions compare booleans so a failure never prints a credential. */
function same(actual: unknown, expected: unknown): boolean {
  return actual === expected
}

describe('launch access endpoint', () => {
  it('grants a browser once per code and recognizes both halves afterwards', async () => {
    const { origin, code } = await serve()
    const link = code()
    expect(same(code(), link)).toBe(true)

    const granted = await redeem(origin, JSON.stringify({ code: link }))
    expect(granted.status).toBe(200)
    expect(granted.headers.get('cache-control')).toBe('no-store')
    const cookie = granted.headers.get('set-cookie') ?? ''
    const port = new URL(origin).port
    expect(cookie.startsWith(`arx-access-${port}=`)).toBe(true)
    expect(cookie.slice(cookie.indexOf(';'))).toBe('; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000')
    const { key } = await granted.json() as { key: string }

    const pair = cookie.slice(0, cookie.indexOf(';'))
    const check = async (headers: Record<string, string>): Promise<number> =>
      (await fetch(origin + ACCESS_PATH, { headers })).status
    expect(await check({ cookie: `other=1; ${pair}`, [ACCESS_HEADER]: key })).toBe(204)
    expect(await check({ cookie: pair })).toBe(401)
    expect(await check({ [ACCESS_HEADER]: key })).toBe(401)
    expect(await check({})).toBe(401)

    // A second presentation is distinguishable from a code of another launch.
    expect((await redeem(origin, JSON.stringify({ code: link }))).status).toBe(410)
    expect((await redeem(origin, JSON.stringify({ code: 'never-issued' }))).status).toBe(401)
    expect(same(code(), link)).toBe(false)
    expect((await redeem(origin, JSON.stringify({ code: code() }))).status).toBe(200)
  })

  it('refuses malformed, oversized, and cross-site exchanges without spending the code', async () => {
    const { origin, code } = await serve()
    expect((await redeem(origin, '{')).status).toBe(400)
    expect((await redeem(origin, 'null')).status).toBe(400)
    expect((await redeem(origin, '{"code":1}')).status).toBe(400)
    expect((await redeem(origin, JSON.stringify({ code: 'x'.repeat(2048) }))).status).toBe(413)
    expect((await fetch(origin + ACCESS_PATH, { method: 'DELETE' })).status).toBe(405)
    expect((await redeem(origin, JSON.stringify({ code: code() }), { origin: 'http://elsewhere.example' })).status).toBe(403)
    expect((await redeem(origin, JSON.stringify({ code: code() }))).status).toBe(200)
  })

  it('keeps granted browsers when the connection plugin reloads', async () => {
    const { origin, code, reload } = await serve()
    const granted = await redeem(origin, JSON.stringify({ code: code() }))
    const { key } = await granted.json() as { key: string }
    const cookie = granted.headers.get('set-cookie')!.split(';')[0]!
    const check = async (): Promise<number> =>
      (await fetch(origin + ACCESS_PATH, { headers: { cookie, [ACCESS_HEADER]: key } })).status
    expect(await check()).toBe(204)
    await reload()
    expect(await check()).toBe(204)
  })

  it('selects the protocol name on a WebSocket handshake, never the key offered behind it', async () => {
    const { origin } = await serve()
    const socket = new WebSocket(origin.replace('http', 'ws') + MUX_EVENTS_PATH, [ACCESS_SUBPROTOCOL, 'offered-key'])
    await once(socket, 'open')
    expect(socket.protocol).toBe(ACCESS_SUBPROTOCOL)
    socket.terminate()
  })
})

describe('launch access request check', () => {
  const host = '127.0.0.1:3080'

  it('accepts the page key from the WebSocket subprotocol list only behind its name', () => {
    const access = new LaunchAccess()
    const cookie = access.setCookie({ host }).split(';')[0]!
    expect(access.admits({ host, cookie, 'sec-websocket-protocol': `${ACCESS_SUBPROTOCOL}, ${access.key}` })).toBe(true)
    expect(access.admits({ host, cookie, 'sec-websocket-protocol': `other, ${access.key}` })).toBe(false)
    expect(access.admits({ host, cookie, 'sec-websocket-protocol': ACCESS_SUBPROTOCOL })).toBe(false)
  })

  it('ignores another cookie of the same name, which a server on another port can add', () => {
    const access = new LaunchAccess()
    const cookie = access.setCookie({ host }).split(';')[0]!
    const foreign = `${cookie.split('=')[0]!}=foreign`
    expect(access.admits({ host, cookie: `${foreign}; ${cookie}`, [ACCESS_HEADER]: access.key })).toBe(true)
    expect(access.admits({ host, cookie: foreign, [ACCESS_HEADER]: access.key })).toBe(false)
  })

  it('separates launches and names the cookie after the serving authority', () => {
    const access = new LaunchAccess()
    const other = new LaunchAccess()
    const cookie = access.setCookie({ host }).split(';')[0]!
    expect(other.admits({ host, cookie, [ACCESS_HEADER]: access.key })).toBe(false)
    expect(access.admits({ host: '127.0.0.1:3081', cookie, [ACCESS_HEADER]: access.key })).toBe(false)
    expect(access.setCookie({ host: 'harness.example' }).startsWith('arx-access=')).toBe(true)
    expect(access.setCookie({}).startsWith('arx-access=')).toBe(true)
  })
})
