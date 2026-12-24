/** The control composition in process, on real loopback servers. Workers and the supervisor are not under test here. */
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@arx-ai/cordis'
import { assertPages, controlConfigSchema, initializeControl, startControl } from '../src/control.ts'
import type { ControlConfig } from '../src/control.ts'

const FIRST = 'first-password-1234', SECOND = 'second-password-1234', USER = 'arx.example', ADMIN = 'admin.arx.example'
let root: string
let config: ControlConfig
let running: Context | undefined

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close(); await once(server, 'close')
  return port
}
const start = async (): Promise<Context> => (running = await startControl(config, join(root, 'secrets')))
async function call(port: number, host: string, path: string, body?: object, session?: { cookie: string; csrf: string }, method = 'POST') {
  const request = httpRequest({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : method, agent: false,
    headers: { host, origin: `https://${host}`, 'x-arx-auth': '1', 'content-type': 'application/json',
      ...(session === undefined ? {} : { cookie: session.cookie, 'x-arx-csrf': session.csrf }) } })
  request.end(body === undefined ? undefined : JSON.stringify(body))
  const [response] = await once(request, 'response') as [IncomingMessage], content = await text(response)
  const json = response.headers['content-type']?.startsWith('application/json') === true ? JSON.parse(content) as Record<string, unknown> : {}
  return { status: response.statusCode, json, session: { cookie: response.headers['set-cookie']?.[0]?.split(';')[0] ?? '', csrf: String(json.csrfToken) } }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'arx-control-')))
  // The service manager creates these private directories.
  for (const name of ['state', 'authority', 'volumes']) await mkdir(join(root, name), { mode: 0o700 })
  config = { user: { origin: `https://${USER}`, port: await freePort() }, admin: { origin: `https://${ADMIN}`, port: await freePort() },
    historyPort: await freePort(), stateDirectory: join(root, 'state'), authorityDirectory: join(root, 'authority'), volumeDirectory: join(root, 'volumes'),
    administrator: { username: 'operator', email: 'operator@arx.example' }, identityKey: Buffer.alloc(32, 7).toString('base64'),
    login: { lifetimeMs: 60_000, idleMs: 60_000, attemptsPerMinute: 5 },
    supervisor: { endpoint: 'https://127.0.0.1:9', credential: 'c'.repeat(40), requestTimeoutMs: 1000, cancellationTimeoutMs: 1000, stopTimeoutMs: 100 },
    maxWorkspacesPerUser: 2, maxRequestBytes: 65536 }
})
afterEach(async () => {
  await running?.fiber.dispose(); running = undefined
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

// The deployment and its directories are those of Linux.
describe.skipIf(process.platform === 'win32')('control', () => {
  it.each<[string, (value: ControlConfig) => unknown, RegExp]>([
    ['one host name for both sites', value => ({ ...value, admin: { ...value.admin, origin: `https://${USER}:8443` } }), /different host names/],
    ['an origin without a scheme', value => ({ ...value, user: { ...value.user, origin: USER } }), /"origin"/],
    ['an origin with a path', value => ({ ...value, user: { ...value.user, origin: `https://${USER}/app` } }), /no path/],
    ['an identity key of another length', value => ({ ...value, identityKey: 'c2hvcnQ=' }), /32 bytes/],
    ['a supervisor without TLS', value => ({ ...value, supervisor: { ...value.supervisor, endpoint: 'http://127.0.0.1:1' } }), /endpoint/],
  ])('refuses %s', (_case, change, message) => {
    expect(() => controlConfigSchema.parse(change(config))).toThrow(message)
    expect(controlConfigSchema.parse(config)).toEqual(config)
  })

  it('refuses an installation without the built pages and names the file', async () => {
    const index = join(root, 'index.html')
    await expect(assertPages(index)).rejects.toThrow(`the pages are missing: ${index}`)
    await writeFile(index, '')
    await expect(assertPages(index)).resolves.toBeUndefined()
  })

  it('refuses a normal start without the journal of an initialized deployment', async () => {
    await expect(start()).rejects.toThrow('Current identity authority required')
  }, 60_000)

  it('creates the administrator once, invites a user by mail and keeps the two sites and the history server apart', async () => {
    await initializeControl(config, join(root, 'secrets'), FIRST)
    await initializeControl(config, join(root, 'secrets'), 'another-password-1234')
    const mail = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ id: 'mail-1' })))
    vi.stubGlobal('fetch', mail)
    config = { ...config, email: { key: 're_fixture0123456789', from: 'arx <no-reply@arx.example>' } }
    await start()
    for (const name of ['identity.key', 'email.key', 'credentials.yaml']) expect((await stat(join(root, 'secrets', name))).mode & 0o777).toBe(0o600)

    const { user, admin, historyPort } = config
    const first = await call(admin.port, ADMIN, '/auth/login', { identifier: 'operator', password: FIRST })
    expect(first.json).toMatchObject({ authenticated: true, principal: { mustChangePassword: true } })
    expect((await call(admin.port, ADMIN, '/admin/users', undefined, first.session)).status).toBe(403)
    const master = await call(admin.port, ADMIN, '/auth/password/change', { currentPassword: FIRST, newPassword: SECOND }, first.session)
    expect(master.status).toBe(200)
    const created = await call(admin.port, ADMIN, '/admin/users', { username: 'maria', email: 'maria@arx.example' }, master.session)
    expect(created.status).toBe(201)
    await vi.waitFor(() => { expect(mail).toHaveBeenCalledOnce() })
    expect(mail.mock.calls[0]?.[1]?.body).toContain(`https://${USER}/invite#invite=`)

    // The administrator has no projects, and the site of the users does not accept that account.
    const describeHost = { type: 'client-request', rpcId: '9d0b4f0e-6b0a-4a52-8f4b-0a3c1f0a2b11', method: 'host.describe', payload: {} }
    expect((await call(admin.port, ADMIN, '/api/host.describe', describeHost, master.session)).status).toBe(403)
    expect((await call(user.port, USER, '/auth/login', { identifier: 'operator', password: SECOND })).status).toBe(401)
    expect((await call(user.port, USER, '/admin/users', undefined, master.session)).status).toBe(404)
    // The API accepts the public name of the site: without a login the answer is 401, for another name 403.
    expect((await call(user.port, USER, '/api/host.describe', describeHost)).status).toBe(401)
    expect((await call(user.port, 'other.example', '/api/host.describe', describeHost)).status).toBe(403)

    // An invited user reaches the API with the approved modules. Control reads at most the configured size.
    const account = `/admin/users/${(created.json.user as { userId: string }).userId}`
    expect((await call(admin.port, ADMIN, `${account}/status`, { status: 'ACTIVE' }, master.session, 'PATCH')).status).toBe(200)
    expect((await call(admin.port, ADMIN, `${account}/modules`, { grants: ['runtime', 'storage'] }, master.session, 'PUT')).status).toBe(200)
    const token = /#invite=([\w-]+)/.exec(mail.mock.calls[0]?.[1]?.body as string)?.[1]
    expect((await call(user.port, USER, '/auth/invitation/accept', { token, newPassword: SECOND })).status).toBe(200)
    const maria = await call(user.port, USER, '/auth/login', { identifier: 'maria', password: SECOND })
    expect((await call(user.port, USER, '/api/host.describe', describeHost, maria.session)).json).toMatchObject({ result: { ok: true } })
    expect((await call(user.port, USER, '/api/host.describe', { ...describeHost, payload: { filler: 'x'.repeat(config.maxRequestBytes) } }, maria.session)).status).toBe(413)

    // An error line has the class of an object and never its content.
    const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    running?.logger('part').error('operation %s failed', 'o1', new TypeError('secret-value'))
    running?.logger('part').error('response', { cause: new TypeError('secret-value') }, null)
    expect(output.mock.calls).toEqual([['arx-web-auth-control: error in part: operation o1 failed TypeError\n'],
      ['arx-web-auth-control: error in part: response [object Object] null\n']])
    output.mockRestore()

    // Only the history server knows the route of the supervisor.
    expect((await call(historyPort, `127.0.0.1:${String(historyPort)}`, '/_arx/worker-history', {})).json).toEqual({ error: 'Worker operation refused' })
    expect((await call(user.port, USER, '/_arx/worker-history', {})).status).toBe(405)
    expect((await call(admin.port, ADMIN, '/_arx/worker-history', {})).status).toBe(405)
    expect((await call(historyPort, `127.0.0.1:${String(historyPort)}`, '/auth/session')).status).toBe(404)
  }, 60_000)
})
