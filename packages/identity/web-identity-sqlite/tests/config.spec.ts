import { Context, Service } from '@arx-ai/cordis'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { chmod, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Journal from '@arx-ai/arx-identity-authority-journal'
import Identity from '../src/index.ts'
import type { Config } from '../src/index.ts'
import { identityHarness } from '../../../../examples/web-identity/tests/harness.ts'
import { HARNESS_SETUP_TIMEOUT_MS } from '../../../../examples/web-identity/tests/setup-budget.ts'
let ctx: Context | undefined, fixture: Awaited<ReturnType<typeof identityHarness>> | undefined
afterEach(async () => { vi.restoreAllMocks(); await ctx?.fiber.dispose(); ctx = undefined; await fixture?.close(); fixture = undefined })
function configuration(paths: Awaited<ReturnType<typeof identityHarness>>['paths']): Config {
  return { path: paths.database, privateKeyPath: paths.key, sessionIdleTtlMs: 1800000, recoveryOrigins: { user: 'https://user.fixture.test', admin: 'https://admin.fixture.test' },
    bootstrapAccount: { username: 'arxadmin', email: 'admin@centurionarx.com' },
    modules: [{ id: 'runtime', label: 'Runtime', operations: ['tools.execute'] }, { id: 'storage', label: 'Storage', operations: ['projects.create'] }] }
}
async function load(paths: Awaited<ReturnType<typeof identityHarness>>['paths'], override: Partial<Config> = {}) {
  const next = new Context()
  try {
    await next.plugin(Journal, { root: paths.journal, protectedRoots: [paths.state, paths.content] })
    await next.plugin(Identity, { ...configuration(paths), ...override })
    return next
  }
  catch (error) {
    await next.fiber.dispose()
    throw error
  }
}
describe('identity projection closed configuration and recovery', () => {
  it('requires an explicit bounded idle policy even for a directly constructed provider', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness()
    for (const sessionIdleTtlMs of [0, 999, 86400001, Number.NaN, Number.POSITIVE_INFINITY, 1000.5]) {
      const independent = new Context()
      try {
        expect(() => new Identity(independent, { ...configuration(fixture!.paths), sessionIdleTtlMs }))
          .toThrow(/Explicit bounded session idle policy/)
      }
      finally { await independent.fiber.dispose() }
    }
  })
  it('validates the configured bootstrap account and creates exactly those identifiers', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness({ bootstrap: false })
    for (const bootstrapAccount of [{ username: 'x', email: 'root@fixture.test' }, { username: 'operator', email: 'not-an-email' }]) {
      const independent = new Context()
      try {
        expect(() => new Identity(independent, { ...configuration(fixture!.paths), bootstrapAccount }))
          .toThrow(/Valid bootstrap account identifiers/)
      }
      finally { await independent.fiber.dispose() }
    }
    const { paths } = fixture
    await fixture.close(false)
    ctx = await load(paths, { bootstrapAccount: { username: 'Operator.Root', email: 'Root@Fixture.test' } })
    const password = 'Bootstrap-fixture-' + 'x'.repeat(20)
    await ctx.webIdentity.bootstrapMaster(password)
    await ctx.webIdentity.bootstrapMaster(password)
    expect((await ctx.webIdentity.login('Operator.Root', password, 'admin')).token).toEqual(expect.any(String))
    await expect(ctx.webIdentity.login('arxadmin', password, 'admin')).rejects.toMatchObject({ status: 401 })
    const db = new DatabaseSync(paths.database)
    expect(db.prepare("SELECT username,email FROM users WHERE role='MASTER_ADMIN'").all())
      .toEqual([{ username: 'Operator.Root', email: 'Root@Fixture.test' }])
    db.close()
    await ctx.fiber.dispose()
    ctx = await load(paths, { bootstrapAccount: { username: 'second-root', email: 'second@fixture.test' } })
    await expect(ctx.webIdentity.bootstrapMaster(password)).rejects.toMatchObject({ code: 'AUTH_BOOTSTRAP_COLLISION' })
  })
  it('trims the configured bootstrap identifiers, logs in by email key and refuses a missing bootstrapAccount at load', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness({ bootstrap: false })
    const { paths } = fixture
    await fixture.close(false)
    const { bootstrapAccount: _omitted, ...missing } = configuration(paths)
    await expect(load(paths, { bootstrapAccount: undefined as unknown as Config['bootstrapAccount'] })).rejects.toThrow(/bootstrapAccount missing required value/)
    expect(() => Identity.Config(missing as Config)).toThrow(/bootstrapAccount missing required value/)
    ctx = await load(paths, { bootstrapAccount: { username: '  Operator.Root  ', email: ' Root@Fixture.test ' } })
    const password = 'Bootstrap-fixture-' + 'x'.repeat(20)
    await ctx.webIdentity.bootstrapMaster(password)
    expect((await ctx.webIdentity.login('root@fixture.TEST', password, 'admin')).token).toEqual(expect.any(String))
    const db = new DatabaseSync(paths.database)
    expect(db.prepare("SELECT username,username_key,email,email_key FROM users WHERE role='MASTER_ADMIN'").all())
      .toEqual([{ username: 'Operator.Root', username_key: 'operator.root', email: 'Root@Fixture.test', email_key: 'root@fixture.test' }])
    db.close()
  })
  it('rejects unsafe catalogs, origins, filesystem placement and public storage', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness()
    const { paths } = fixture
    await fixture.close(false)
    for (const override of [{ modules: [{ id: 'runtime', label: '', operations: ['tools.execute'] }] },
      { modules: [{ id: 'runtime', label: 'Runtime', operations: ['same', 'same'] }] },
      { modules: [{ id: 'runtime', label: 'Runtime', operations: ['same'] }, { id: 'runtime', label: 'Duplicate', operations: ['other'] }] },
      { modules: [{ id: 'runtime', label: 'Runtime', operations: ['same'] }, { id: 'storage', label: 'Storage', operations: ['same'] }] },
      { modules: [{ id: 'runtime', label: 'Runtime', operations: [''] }] },
      { recoveryOrigins: { user: 'http://user.fixture.test', admin: 'https://admin.fixture.test' } },
      { path: 'relative.sqlite' }, { privateKeyPath: join(paths.state, 'key') }])
      await expect(load(paths, override)).rejects.toMatchObject({ code: 'AUTH_CONFIGURATION' })
    // POSIX rejects by mode bits and Windows by an access entry for another principal.
    if (process.platform !== 'win32') {
      await chmod(paths.state, 0o755)
      await expect(load(paths)).rejects.toMatchObject({ code: 'AUTH_CONFIGURATION' })
      await chmod(paths.state, 0o700)
      await chmod(paths.database, 0o644)
      await expect(load(paths)).rejects.toMatchObject({ code: 'AUTH_CONFIGURATION' })
      await chmod(paths.database, 0o600)
    }
    else {
      execFileSync('icacls', [paths.state, '/grant', '*S-1-1-0:(R)'])
      await expect(load(paths)).rejects.toMatchObject({ code: 'AUTH_CONFIGURATION', cause: { message: expect.stringContaining('S-1-1-0') as string } })
      execFileSync('icacls', [paths.state, '/remove:g', '*S-1-1-0'])
      execFileSync('icacls', [paths.database, '/grant', '*S-1-1-0:(R)'])
      await expect(load(paths)).rejects.toMatchObject({ code: 'AUTH_CONFIGURATION', cause: { message: expect.stringContaining('S-1-1-0') as string } })
      execFileSync('icacls', [paths.database, '/remove:g', '*S-1-1-0'])
    }
    const alias = join(paths.root, 'alias')
    await symlink(paths.root, alias, 'dir')
    await expect(load(paths, { path: join(alias, 'state', 'identity.sqlite') })).rejects.toMatchObject({ code: 'AUTH_CONFIGURATION' })
    const saved = join(paths.root, 'saved.sqlite')
    await rename(paths.database, saved)
    await symlink(saved, paths.database)
    await expect(load(paths)).rejects.toMatchObject({ code: 'AUTH_CONFIGURATION' })
    await rm(paths.database)
    await rename(saved, paths.database)
    await expect(load(paths, { path: join(paths.state, 'missing.sqlite') })).rejects.toMatchObject({ code: 'AUTH_SCHEMA' })
  })
  it('initializes a private database directory under a parent that other accounts can read', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness()
    const { paths } = fixture
    await fixture.close(false)
    const shared = join(paths.root, 'shared')
    await mkdir(shared)
    // Windows children inherit the entry, so the directory is private only when it is created with its own entries.
    if (process.platform === 'win32') execFileSync('icacls', [shared, '/grant', '*S-1-1-0:(OI)(CI)(R)'])
    else await chmod(shared, 0o755)
    const path = join(shared, 'state', 'identity.sqlite')
    ctx = await load(paths, { path, allowInitialize: true })
    await ctx.fiber.dispose()
    // A restart checks the access of the directory and of the database file.
    ctx = await load(paths, { path })
    expect((await ctx.webIdentity.login('arxadmin', fixture.passwords.master, 'admin')).token).toEqual(expect.any(String))
  })
  it('rejects a database whose directory is not a directory before reading its access', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness()
    const { paths } = fixture
    await fixture.close(false)
    const file = join(paths.root, 'not-a-directory')
    await writeFile(file, '', { mode: 0o600 })
    await expect(load(paths, { path: join(file, 'identity.sqlite') }))
      .rejects.toMatchObject({ code: 'AUTH_CONFIGURATION', message: 'Private identity directory required' })
  })
  it('refuses a database ahead of authority, same-head hash mismatch or changed prefix', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness()
    const { paths } = fixture
    await fixture.close(false)
    const db = new DatabaseSync(paths.database), meta = db.prepare('SELECT sequence,hash FROM auth_meta').get()!
    const sequence = meta.sequence
    if (typeof sequence !== 'number')
      throw new Error('fixture authority sequence missing')
    db.prepare('UPDATE auth_meta SET sequence=?').run(sequence + 1)
    db.close()
    await expect(load(paths)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' })
    const same = new DatabaseSync(paths.database)
    same.prepare('UPDATE auth_meta SET sequence=?,hash=?').run(sequence, 'f'.repeat(64))
    same.close()
    await expect(load(paths)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' })
    const prefix = new DatabaseSync(paths.database)
    prefix.prepare('UPDATE auth_meta SET sequence=1,hash=?').run('f'.repeat(64))
    prefix.close()
    await expect(load(paths)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' })
  })
  it('uses optional constructor defaults without a second auth implementation and refuses stale live projection', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness()
    const { paths, passwords } = fixture
    await fixture.close(false)
    ctx = new Context()
    await ctx.plugin(Journal, { root: paths.journal })
    let provider!: Identity
    await ctx.plugin({ name: 'identity-direct-config-fixture', inject: ['identityAuthorityJournal'], async apply(child: Context) {
      provider = new Identity(child, configuration(paths))
      await (provider as unknown as {
        [Service.init]: () => Promise<void>
      })[Service.init]()
    } })
    const master = await provider.login('arxadmin', passwords.master, 'admin')
    expect(master.state.authenticated).toBe(true)
    await expect(provider.login('x'.repeat(255), 'no-such-password', 'admin')).rejects.toMatchObject({ status: 401 })
    await expect(provider.changePassword(await provider.authenticate(master.token, 'admin'), 'bad-password', 'New-fixture-' + 'x'.repeat(20))).rejects.toMatchObject({ code: 'PASSWORD_CHANGE_INVALID' })
    const db = new DatabaseSync(paths.database), head = provider.authorityHead
    db.prepare('UPDATE auth_meta SET hash=?').run('f'.repeat(64))
    await expect(provider.authenticate(master.token, 'admin')).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' })
    db.prepare('UPDATE auth_meta SET hash=?').run(head.hash)
    db.close()
    const fresh = await provider.authenticate(master.token, 'admin')
    const pending = await provider.createUser(fresh, { username: 'direct-config-user', email: 'direct@fixture.test' })
    expect(pending.status).toBe('PENDING')
    await provider.forgotPassword('arxadmin')
    const dispose = provider.registerDelivery({ async send() { return { providerId: 'fixture-direct-config' } } })
    await provider.flushOutbox()
    dispose()
    await provider.logout(fresh)
    await expect(provider.revalidate(fresh)).rejects.toMatchObject({ status: 401 })
  })
  it('keeps durable intent closed after SQLite lock failure and replays before allowing administration', { timeout: HARNESS_SETUP_TIMEOUT_MS }, async () => {
    fixture = await identityHarness()
    const { paths, master, passwords } = fixture
    const blocker = new DatabaseSync(paths.database)
    blocker.exec('BEGIN IMMEDIATE')
    const failure = fixture.ctx.webIdentity.createUser(master!, { username: 'durable-unacked', email: 'unacked@fixture.test' })
    await expect(failure).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' })
    blocker.exec('ROLLBACK')
    blocker.close()
    await expect(fixture.ctx.webIdentity.revalidate(master!)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' })
    await fixture.close(false)
    ctx = await load(paths)
    const current = await ctx.webIdentity.login('arxadmin', passwords.master, 'admin')
    const authority = await ctx.webIdentity.authenticate(current.token, 'admin')
    expect((await ctx.webIdentity.listUsers(authority)).users.some(user => user.username === 'durable-unacked')).toBe(true)
    await expect(ctx.webIdentity.createUser(authority, { username: 'durable-unacked', email: 'unacked@fixture.test' })).rejects.toMatchObject({ code: 'ACCOUNT_CONFLICT' })
    const db = new DatabaseSync(paths.database)
    expect(db.prepare("SELECT count(*) AS n FROM outbox WHERE state='pending'").get()!.n).toBe(0)
    expect(db.prepare('SELECT count(*) AS n FROM auth_tokens WHERE used=0').get()!.n).toBe(0)
    db.close()
  })
})
