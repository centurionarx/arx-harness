import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { credentialRef } from '@arx-ai/arx-credentials'
import { createLaunchEnvironmentSnapshot, ARX_LAUNCH_ENVIRONMENT_KEY } from '@arx-ai/arx-launch-environment'
import type { CredentialRef } from '@arx-ai/arx-credentials'
import { LocalCredentialProvider, resolveSpec } from '../src/index.ts'

/** Credential documents are seeded owner-only, exactly as the provider creates them. */
function writeCredentials(file: string, text: string): Promise<void> {
  return writeFile(file, text, { mode: 0o600 })
}

const KEY = credentialRef('ARX_CRED_TEST')
const OTHER = credentialRef('ARX_CRED_OTHER')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arx-credentials-local-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function boot(config: ConstructorParameters<typeof LocalCredentialProvider>[1]): Promise<Context> {
  const ctx = new Context()
  const fiber = ctx.plugin(LocalCredentialProvider, config)
  cleanups.push(async () => {
    await fiber.dispose()
  })
  await fiber
  return ctx
}

function updates(ctx: Context): CredentialRef[] {
  const seen: CredentialRef[] = []
  ctx.on('credentials/reference-updated', (ref) => {
    seen.push(ref)
  })
  return seen
}

describe('resolveSpec', () => {
  it('defaults to .credentials.yaml under the harness home with watching on', () => {
    const spec = resolveSpec({ arxHome: '/custom/home' })
    expect(spec).toEqual({ filename: resolve('/custom/home/.credentials.yaml'), watch: true, debounceMs: 100 })
  })

  it('lets an explicit path win over the home', () => {
    const spec = resolveSpec({ path: '/etc/arx/creds.yaml', arxHome: '/ignored', watch: false, debounceMs: 5 })
    expect(spec).toEqual({ filename: resolve('/etc/arx/creds.yaml'), watch: false, debounceMs: 5 })
  })
})

describe('layering and reads', () => {
  it('treats an absent file as an empty writable store', async () => {
    const dir = await tempDir()
    const ctx = await boot({ path: join(dir, '.credentials.yaml'), watch: false })
    expect(await ctx.credentials.resolve(KEY)).toBeUndefined()
    expect(await ctx.credentials.describe(KEY)).toEqual({ configured: false, writable: true })
  })

  it('serves file entries alongside comments and quoted values', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  # notes\n  ARX_CRED_TEST: plain\n  ARX_CRED_OTHER: "with space"\n')
    const ctx = await boot({ path, watch: false })
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'plain', source: 'file' })
    expect(await ctx.credentials.resolve(OTHER)).toEqual({ value: 'with space', source: 'file' })
    expect(await ctx.credentials.describe(KEY)).toEqual({ configured: true, source: 'file', writable: true })
  })

  it('lets a non-empty process environment win read-only over the file', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: from-file\n')
    const ctx = await boot({ path, watch: false })
    vi.stubEnv('ARX_CRED_TEST', 'from-env')
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'from-env', source: 'env' })
    expect(await ctx.credentials.describe(KEY)).toEqual({ configured: true, source: 'env', writable: false })
  })

  it('treats an empty environment value as absent, falling through to the file', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: stored\n')
    const ctx = await boot({ path, watch: false })
    vi.stubEnv('ARX_CRED_TEST', '')
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'stored', source: 'file' })
    expect(await ctx.credentials.describe(KEY)).toEqual({ configured: true, source: 'file', writable: true })
  })

  it('fails boot loud when the document exists but cannot be read', async () => {
    const dir = await tempDir()
    const path = join(dir, 'occupied')
    await mkdir(path)
    const ctx = new Context()
    await expect(ctx.plugin(LocalCredentialProvider, { path, watch: false })).rejects.toThrow()
  })
})

describe('layer ladder', () => {
  // inherited process env > .credentials.yaml > $ARX_HOME/.env, and the
  // invoking directory's .env supplies no credential at all.
  async function bootLayered(
    path: string,
    layers: Parameters<typeof createLaunchEnvironmentSnapshot>[0],
  ): Promise<Context> {
    const ctx = new Context()
    ctx.provide(ARX_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot(layers))
    const fiber = ctx.plugin(LocalCredentialProvider, { path, watch: false })
    cleanups.push(async () => { await fiber.dispose() })
    await fiber
    return ctx
  }

  it('lets the stored value beat the user .env, so a UI write takes effect immediately', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: stored\n')
    const ctx = await bootLayered(path, [
      { source: 'process', values: {} },
      { source: 'user-env', path: '/home/.arx/.env', values: { ARX_CRED_TEST: 'older-user-env' } },
    ])
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'stored', source: 'file' })
    // A key sitting in the user's .env does not make the stored one
    // unwritable.
    expect(await ctx.credentials.describe(KEY)).toEqual({ configured: true, source: 'file', writable: true })
    await expect(ctx.credentials.set(KEY, 'rotated')).resolves.toBeUndefined()
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'rotated', source: 'file' })
  })

  it('serves the user .env only when nothing is stored', async () => {
    const dir = await tempDir()
    const ctx = await bootLayered(join(dir, '.credentials.yaml'), [
      { source: 'process', values: {} },
      { source: 'user-env', path: '/home/.arx/.env', values: { ARX_CRED_TEST: 'from-user-env' } },
    ])
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'from-user-env', source: 'user-env' })
    // Writable: storing a key replaces it as the effective one.
    expect(await ctx.credentials.describe(KEY)).toEqual({ configured: true, source: 'user-env', writable: true })
  })

  it('serves the invoking project .env over the user one, but never over the store', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    // The product trusts the project it is launched in, so a checkout may
    // carry its own key — ranked above the user's home file (more specific
    // wins) and below the managed store, which a stored key must never lose to.
    const layers = [
      { source: 'process' as const, values: {} },
      { source: 'project-env' as const, path: '/work/.env', values: { ARX_CRED_TEST: 'from-project' } },
      { source: 'user-env' as const, path: '/home/.arx/.env', values: { ARX_CRED_TEST: 'from-user' } },
    ]
    const bare = await bootLayered(path, layers)
    expect(await bare.credentials.resolve(KEY)).toEqual({ value: 'from-project', source: 'project-env' })
    expect(await bare.credentials.describe(KEY)).toEqual({ configured: true, source: 'project-env', writable: true })

    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: stored\n')
    const stored = await bootLayered(path, layers)
    expect(await stored.credentials.resolve(KEY)).toEqual({ value: 'stored', source: 'file' })
  })

  it.skipIf(process.platform === 'win32')('refuses a document other OS users can read', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeFile(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: leaked\n', { mode: 0o644 })
    const ctx = new Context()
    // Before the contents are read at all: serving secrets out of a
    // world-readable file would make the 0600 the provider writes meaningless.
    await expect(ctx.plugin(LocalCredentialProvider, { path, watch: false }))
      .rejects.toThrow(/readable beyond its owner \(mode 644\)/)
  })

  it('propagates a permission check that fails for a reason other than absence', async () => {
    const dir = await tempDir()
    const notADirectory = join(dir, 'occupied')
    await writeFile(notADirectory, 'a regular file\n')
    // An absent document is an empty store, but a path that cannot be
    // reached at all is a misconfiguration: the parent is a file, so the
    // check fails with ENOTDIR rather than concluding "no credentials yet".
    const ctx = new Context()
    await expect(ctx.plugin(LocalCredentialProvider, { path: join(notADirectory, '.credentials.yaml'), watch: false }))
      .rejects.toThrow(/ENOTDIR/)
  })

  it('propagates a permission check rejected before the OS lookup', async () => {
    const dir = await tempDir()
    const ctx = new Context()
    await expect(ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials\0.yaml'), watch: false }))
      .rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' })
  })

  it('propagates a read that fails for a reason other than absence', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    // Owner-only, so the permission check passes, and unreadable as a file:
    // the store is present but cannot be parsed, which must fail the launch
    // rather than silently serve nothing.
    await mkdir(path, { mode: 0o700 })
    const ctx = new Context()
    await expect(ctx.plugin(LocalCredentialProvider, { path, watch: false })).rejects.toThrow(/EISDIR/)
  })

  it('lets only the inherited environment shadow the store, read-only', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: stored\n')
    const ctx = await bootLayered(path, [
      { source: 'process', values: { ARX_CRED_TEST: 'from-shell' } },
      { source: 'user-env', path: '/home/.arx/.env', values: { ARX_CRED_TEST: 'from-user-env' } },
    ])
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'from-shell', source: 'env' })
    expect(await ctx.credentials.describe(KEY)).toEqual({ configured: true, source: 'env', writable: false })
    await expect(ctx.credentials.set(KEY, 'next')).rejects.toThrow(/launching environment/)
  })
})

describe('document validation', () => {
  // Every rejection below is a boot failure rather than a skipped entry: this
  // document holds nothing but credentials, so an ignored key would read as
  // "the secret I stored has no effect".
  it.each([
    ['a non-mapping root', 'just a string\n', /must be a mapping/],
    ['a sequence root', '- ARX_CRED_TEST\n', /must be a mapping/],
    // A flat document the boot migration cannot prove it understands is
    // refused by name rather than read as an empty store or rewritten: a
    // silently ignored document would surface as an authentication failure on
    // the first request instead of at load. (The recognized all-string flat
    // layout upgrades in place instead — migration.spec owns that path.)
    ['the flat layout with a non-string value', 'ARX_CRED_TEST: [nope]\n', /nest the existing 1 entry under/],
    ['the flat layout with several entries and a non-string value', 'ARX_CRED_TEST: a\nARX_CRED_OTHER: [b]\n',
      /nest the existing 2 entries under/],
    ['the flat layout with an empty value', 'ARX_CRED_TEST: ""\n', /pre-release flat layout/],
    ['the flat layout with an unaddressable key', 'not-a-ref: value\n', /pre-release flat layout/],
    ['the flat layout with a non-string key', '1: a\n', /pre-release flat layout/],
    ['the flat layout under document directives', '%YAML 1.2\n---\nARX_CRED_TEST: a\n',
      /pre-release flat layout/],
    ['a future version', 'version: 2\nrefs: {}\n', /declares version 2; this build reads version 1/],
    ['a version that is a string', 'version: sk-fixture-private-value\n',
      /^(?!.*sk-fixture).*declares a version that is not a safe integer; this build reads version 1/s],
    ['a version that is a sequence', 'version: [sk-fixture-private-value]\n',
      /^(?!.*sk-fixture).*declares a version that is not a safe integer; this build reads version 1/s],
    ['a version that is a number outside the safe integers', `version: ${'12345678'.repeat(4)}\n`,
      /^(?!.*1\.234).*declares a version that is not a safe integer; this build reads version 1/s],
    ['an unknown top-level key', 'version: 1\nsecrets: {}\n',
      /has an unknown top-level key, "secrets"; its top-level keys are version, refs, records/],
    ['a non-mapping refs section', 'version: 1\nrefs: nope\n', /"refs" .* must be a mapping/],
    ['a key that is not a POSIX identifier', 'version: 1\nrefs:\n  not-a-ref: value\n',
      /^(?!.*not-a-ref).*a key of the "refs" section in .* is not a credential reference name/s],
    ['a non-string value', 'version: 1\nrefs:\n  ARX_CRED_TEST: 123\n', /must be a string/],
    ['an empty value', 'version: 1\nrefs:\n  ARX_CRED_TEST: ""\n', /is empty/],
    ['a record key that is not scoped', 'version: 1\nrecords:\n  zz-unscoped:\n    kind: grant\n    payload: 1\n',
      /^(?!.*zz-unscoped).*a key of the "records" section in .* is not "<scope>\/<id>", where each segment is a lowercase letter/s],
    ['a record key with a segment outside the grammar',
      'version: 1\nrecords:\n  llm-pi-ai/sk_Fixture:\n    kind: grant\n    payload: 1\n',
      /^(?!.*sk_Fixture).*a key of the "records" section in .* the key is omitted because it may be a credential/s],
    ['a record that is not a mapping', 'version: 1\nrecords:\n  llm-pi-ai/codex: token\n',
      /record "llm-pi-ai\/codex" .* must be a mapping/],
    ['a record with no kind', 'version: 1\nrecords:\n  llm-pi-ai/codex:\n    payload: 1\n', /has no kind/],
    ['a record with an unknown kind', 'version: 1\nrecords:\n  llm-pi-ai/codex:\n    kind: zz-unknown\n',
      /^(?!.*zz-unknown).*record "llm-pi-ai\/codex" in .* has an unknown kind; the kinds are api-key and grant/s],
    ['a record with an unknown field', 'version: 1\nrecords:\n  llm-pi-ai/codex:\n    kind: grant\n'
      + '    payload: 1\n    extra: 2\n', /has an unknown field, "extra"; its fields are kind, payload/],
    ['a grant with no payload', 'version: 1\nrecords:\n  llm-pi-ai/codex:\n    kind: grant\n', /has no payload/],
    // YAML spells values JSON has none for. The seam promises an owner its
    // payload comes back exactly as written, which a lossy round trip breaks.
    ['a non-finite payload number', 'version: 1\nrecords:\n  llm-pi-ai/codex:\n    kind: grant\n'
      + '    payload:\n      ratio: .inf\n', /non-finite number/],
    ['a cyclic payload', 'version: 1\nrecords:\n  llm-pi-ai/codex:\n    kind: grant\n'
      + '    payload: &loop\n      self: *loop\n', /is cyclic/],
    ['an api-key record with an empty key', 'version: 1\nrecords:\n  llm-pi-ai/acme:\n    kind: api-key\n'
      + '    key: ""\n', /non-string or empty key/],
    ['an api-key record env that is not a mapping', 'version: 1\nrecords:\n  llm-pi-ai/acme:\n    kind: api-key\n'
      + '    env: nope\n', /non-mapping env/],
    ['an api-key record env value that is empty', 'version: 1\nrecords:\n  llm-pi-ai/acme:\n    kind: api-key\n'
      + '    env:\n      AWS_PROFILE: ""\n', /env "AWS_PROFILE" .* must be a non-empty string/],
    // The message names the record and the file and omits the name, which can
    // be a credential typed where the name belongs.
    ['an api-key record env name that is not a POSIX identifier', 'version: 1\nrecords:\n  llm-pi-ai/acme:\n    kind: api-key\n'
      + '    env:\n      not-a-name: value\n', /^(?!.*not-a-name).*env name of record "llm-pi-ai\/acme" in .* is not a credential reference name/s],
    ['duplicate keys', 'version: 1\nrefs:\n  ARX_CRED_TEST: one\n  ARX_CRED_TEST: two\n', /invalid document/],
    ['malformed yaml', 'ARX_CRED_TEST: "unterminated\n', /invalid document/],
  ])('fails boot on %s', async (_case, text, message) => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, text)
    const ctx = new Context()
    await expect(ctx.plugin(LocalCredentialProvider, { path, watch: false })).rejects.toThrow(message)
  })

  it.each([
    ['a refs key over a non-string value', (name: string) => `version: 1\nrefs:\n  ${name}: 123\n`, /must be a string/],
    ['a refs key over an empty value', (name: string) => `version: 1\nrefs:\n  ${name}: ""\n`, /is empty/],
    ['an api-key record env name over an empty value', (name: string) => 'version: 1\nrecords:\n  llm-pi-ai/acme:\n'
      + `    kind: api-key\n    env:\n      ${name}: ""\n`, /must be a non-empty string/],
  ])('describes instead of quoting a name with the form of a credential: %s', async (_case, document, message) => {
    // Assembled at run time so that no literal here has the form of a real token.
    const pasted = `gsk_${'fixtureValue0'.repeat(4)}`
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, document(pasted))
    const failure = await new Context().plugin(LocalCredentialProvider, { path, watch: false })
      .then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    const text = (failure as Error).message
    expect(text).toMatch(message)
    expect(text).toContain('a name omitted because it has the form of a credential')
    expect(text).not.toContain(pasted)
  })

  it.each([
    // Assembled at run time so that no literal here has the form of a real token.
    ['inside the reference grammar with the form of a credential', `gsk_${'fixtureValue0'.repeat(4)}`],
    ['outside the reference grammar and without that form', 'sk-fixture-private-value'],
  ])('omits an unknown top-level key %s', async (_case, pasted) => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, `version: 1\n${pasted}: value\n`)
    const failure = await new Context().plugin(LocalCredentialProvider, { path, watch: false })
      .then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    const text = (failure as Error).message
    expect(text).toContain(
      'has an unknown top-level key, omitted because it may be a credential; its top-level keys are version, refs,'
      + ' records',
    )
    expect(text).not.toContain(pasted)
  })

  it.each([
    // Assembled at run time so that no literal here has the form of a real token.
    ['inside the reference grammar with the form of a credential', `gsk_${'fixtureValue0'.repeat(4)}`],
    ['outside the reference grammar and without that form', 'sk-fixture-private-value'],
  ])('omits an unknown record field %s', async (_case, pasted) => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, `version: 1\nrecords:\n  llm-pi-ai/codex:\n    kind: api-key\n    ${pasted}: 2\n`)
    const failure = await new Context().plugin(LocalCredentialProvider, { path, watch: false })
      .then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    const text = (failure as Error).message
    expect(text).toContain(
      'has an unknown field, omitted because it may be a credential; its fields are kind, key, env',
    )
    expect(text).not.toContain(pasted)
  })

  it('never puts a credential value in a diagnostic', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    const secret = 'sk-live-DO-NOT-LOG-abcdef123456'
    // The yaml parser's own message quotes the offending source line, which in
    // this document is the secret itself. Boot stderr and the watcher's logger
    // both receive whatever this throws.
    await writeCredentials(path, `ARX_CRED_TEST: "${secret}\n`)
    let failure: unknown
    try {
      await new Context().plugin(LocalCredentialProvider, { path, watch: false })
    } catch (error) {
      failure = error
    }
    expect(String(failure)).toMatch(/invalid document/)
    // The position survives; the line's contents do not.
    expect(String(failure)).toMatch(/line 2, column 1/)
    expect(String(failure)).not.toContain(secret)
    expect((failure as Error).stack ?? '').not.toContain(secret)
  })

  it('reads an empty document as an empty store', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, '# nothing stored yet\n')
    const ctx = await boot({ path, watch: false })
    expect(await ctx.credentials.resolve(KEY)).toBeUndefined()
  })
})

describe('document writes', () => {
  it('adds a missing key to a fresh 0600 document and emits the commit', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    const ctx = await boot({ path, watch: false })
    const seen = updates(ctx)
    await ctx.credentials.set(KEY, 'sk-fresh')
    expect(await readFile(path, 'utf8')).toBe('version: 1\nrefs:\n  ARX_CRED_TEST: sk-fresh\n')
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'sk-fresh', source: 'file' })
    expect(seen).toEqual([KEY])
  })

  it('patches one entry, preserving comments and every untouched entry', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  # deployment notes\n  ARX_CRED_OTHER: keep\n\n  # the one under edit\n  ARX_CRED_TEST: old\n')
    const ctx = await boot({ path, watch: false })
    await ctx.credentials.set(KEY, 'new value!')
    expect(await readFile(path, 'utf8')).toBe(
      'version: 1\nrefs:\n  # deployment notes\n  ARX_CRED_OTHER: keep\n\n'
      + '  # the one under edit\n  ARX_CRED_TEST: new value!\n',
    )
  })

  it('round-trips values no dotenv line could represent', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    const ctx = await boot({ path, watch: false })
    const multiLine = 'line one\nline two'
    const mixedQuotes = 'both \' and "'
    await ctx.credentials.set(KEY, multiLine)
    await ctx.credentials.set(OTHER, mixedQuotes)
    const reread = await boot({ path, watch: false })
    expect(await reread.credentials.resolve(KEY)).toEqual({ value: multiLine, source: 'file' })
    expect(await reread.credentials.resolve(OTHER)).toEqual({ value: mixedQuotes, source: 'file' })
    expect(await reread.credentials.describe(KEY)).toEqual({ configured: true, source: 'file', writable: true })
  })

  it('unsets only the owning entry, with its own annotation, and keeps an absent unset silent', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    // Comments above an entry are that entry's annotation and go with it when
    // it is removed — including anything above the document's first entry.
    // Every other entry keeps its own comments.
    await writeCredentials(path, 'version: 1\nrefs:\n  # about the doomed one\n  ARX_CRED_TEST: gone\n  # about the survivor\n  ARX_CRED_OTHER: stays\n')
    const ctx = await boot({ path, watch: false })
    const seen = updates(ctx)
    await ctx.credentials.unset(KEY)
    expect(await readFile(path, 'utf8')).toBe('version: 1\nrefs:\n  # about the survivor\n  ARX_CRED_OTHER: stays\n')
    await ctx.credentials.unset(KEY)
    expect(seen).toEqual([KEY])
  })

  it('rejects empty values and writes the environment would shadow', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: stored\n')
    const ctx = await boot({ path, watch: false })

    await expect(ctx.credentials.set(KEY, '')).rejects.toThrow(/empty value/)

    vi.stubEnv('ARX_CRED_TEST', 'shadowing')
    await expect(ctx.credentials.set(KEY, 'next')).rejects.toThrow(/shadowed/)
    await expect(ctx.credentials.unset(KEY)).rejects.toThrow(/shadowed/)
  })

  it('leaves an empty mapping after unsetting the only entry', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: only\n')
    const ctx = await boot({ path, watch: false })
    await ctx.credentials.unset(KEY)
    expect(await readFile(path, 'utf8')).toBe('version: 1\nrefs: {}\n')
    // The emptied document still reloads as an empty store, not a parse error.
    const reread = await boot({ path, watch: false })
    expect(await reread.credentials.resolve(KEY)).toBeUndefined()
  })

  it('fails a write loud when the on-disk document became invalid', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    const ctx = await boot({ path, watch: false })
    // An external editor left the document unparsable: the read-modify-write
    // must refuse rather than overwrite content it cannot understand.
    await writeCredentials(path, 'ARX_CRED_TEST: "unterminated\n')
    await expect(ctx.credentials.set(OTHER, 'lands')).rejects.toThrow(/invalid document/)
  })

  it('chains past a rejected write so one bad value cannot poison the queue', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    const ctx = await boot({ path, watch: false })
    const bad = expect(ctx.credentials.set(KEY, '')).rejects.toThrow(/empty value/)
    const good = ctx.credentials.set(OTHER, 'lands')
    await bad
    await good
    expect(await readFile(path, 'utf8')).toBe('version: 1\nrefs:\n  ARX_CRED_OTHER: lands\n')
  })

  it('serializes concurrent writes so both land in the one document', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    const ctx = await boot({ path, watch: false })
    await Promise.all([
      ctx.credentials.set(KEY, 'one'),
      ctx.credentials.set(OTHER, 'two'),
    ])
    expect(await readFile(path, 'utf8')).toBe('version: 1\nrefs:\n  ARX_CRED_TEST: one\n  ARX_CRED_OTHER: two\n')
  })

  it('refuses writes after disposal', async () => {
    const dir = await tempDir()
    const ctx = new Context()
    const fiber = ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
    await fiber
    // Capture the handle first: disposal also removes the ctx.credentials service.
    const service = ctx.credentials
    await fiber.dispose()
    await expect(service.set(KEY, 'late')).rejects.toThrow(/disposed/)
  })

  it('describes instead of quoting a reference with the form of a credential when set or unset fails', async () => {
    // Assembled at run time so that no literal here has the form of a real token.
    const pasted = `gsk_${'fixtureValue0'.repeat(4)}`
    const ref = credentialRef(pasted)
    const dir = await tempDir()
    const ctx = new Context()
    const fiber = ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
    await fiber
    const service = ctx.credentials
    const failures: string[] = []
    const record = (error: unknown): void => { failures.push((error as Error).message) }
    await service.set(ref, '').catch(record)
    vi.stubEnv(pasted, 'shadowing')
    await service.unset(ref).catch(record)
    vi.unstubAllEnvs()
    await fiber.dispose()
    await service.set(ref, 'late').catch(record)
    expect(failures).toHaveLength(3)
    expect(failures[0]).toContain('an empty value cannot be stored')
    expect(failures[1]).toContain('supplied read-only by the launching environment')
    expect(failures[2]).toContain('is disposed: cannot set')
    for (const message of failures) {
      expect(message).toContain('a name omitted because it has the form of a credential')
      expect(message).not.toContain(pasted)
    }
  })
})

describe('real hot reload', () => {
  it('publishes external edits, replaces the snapshot wholesale, and suppresses self-writes', async () => {
    const dir = await tempDir()
    const path = join(dir, '.credentials.yaml')
    // Watching starts on an existing document: creation racing watcher setup
    // is a chokidar readiness gap, not the reload contract under test.
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: boot\n')
    const ctx = await boot({ path, debounceMs: 10 })
    const seen = updates(ctx)

    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: live\n  ARX_CRED_OTHER: extra\n')
    await vi.waitFor(async () => {
      expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'live', source: 'file' })
    })

    // Wholesale replacement: an entry deleted on disk never lingers in memory.
    await writeCredentials(path, 'version: 1\nrefs:\n  ARX_CRED_TEST: live\n')
    await vi.waitFor(async () => {
      expect(await ctx.credentials.resolve(OTHER)).toBeUndefined()
    })

    const before = seen.length
    await ctx.credentials.set(KEY, 'self-written')
    await new Promise(resolvePause => setTimeout(resolvePause, 200))
    // Exactly the committed write's own event: the watcher echo of our own
    // content is recognized by the text cache and publishes nothing extra.
    expect(seen.length).toBe(before + 1)
    expect(await ctx.credentials.resolve(KEY)).toEqual({ value: 'self-written', source: 'file' })
  })
})
