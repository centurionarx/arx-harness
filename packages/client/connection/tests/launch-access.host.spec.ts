/** Per-launch access credential: link redemption over real HTTP and the two-part request check. */
import { Context } from '@arx-ai/cordis'
import WebServer from '@arx-ai/arx-host-webserver'
import { afterEach, describe, expect, it } from 'vitest'
import { ACCESS_HEADER, ACCESS_PATH, ACCESS_SUBPROTOCOL } from '../src/api-path.ts'
import * as Connection from '../src/index.ts'
import { LaunchAccess, launchAccessOf } from '../src/launch-access.ts'

let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
})

/** Boot the local connection plugin over a real loopback server. */
async function serve(): Promise<{ origin: string; code: () => string }> {
  const root = new Context()
  ctx = root
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin(Connection)
  return {
    origin: `http://127.0.0.1:${String(root.webServer.port)}`,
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
    const root = new Context()
    ctx = root
    await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const first = root.plugin(Connection)
    await first
    const before = launchAccessOf(root)
    await first.dispose()
    await root.plugin(Connection)
    expect(launchAccessOf(root)).toBe(before)
    expect(launchAccessOf(new Context())).not.toBe(before)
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
