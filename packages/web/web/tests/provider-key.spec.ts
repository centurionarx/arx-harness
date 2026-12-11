/** The one key-resolution policy search providers bind to. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import { CredentialProvider, credentialRef } from '@arx-ai/arx-credentials'
import type {
  CredentialInfo, CredentialKey, CredentialRecord, CredentialRecordEntry, CredentialRecordInfo, CredentialRef,
  ResolvedCredential,
} from '@arx-ai/arx-credentials'
import { providerKeyRefCheck, providerKeySource } from '@arx-ai/arx-web'

class MemoryCredentials extends CredentialProvider {
  readonly store = new Map<string, string>()
  resolves = 0
  failWith: Error | undefined

  /** Reads of a reference listed here settle only after its promise does. */
  readonly hold = new Map<string, Promise<void>>()

  override async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    this.resolves += 1
    if (this.failWith !== undefined) throw this.failWith
    const value = this.store.get(ref)
    await this.hold.get(ref)
    return value === undefined ? undefined : { value, source: 'memory' }
  }

  override describe(ref: CredentialRef): Promise<CredentialInfo> {
    return Promise.resolve({ configured: this.store.has(ref), writable: true })
  }

  override set(ref: CredentialRef, value: string): Promise<void> {
    this.store.set(ref, value)
    this.notifyUpdated(ref)
    return Promise.resolve()
  }

  override unset(ref: CredentialRef): Promise<void> {
    if (this.store.delete(ref)) this.notifyUpdated(ref)
    return Promise.resolve()
  }

  override readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> {
    return Promise.resolve(undefined)
  }

  override describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> {
    return Promise.resolve({ configured: false, writable: true })
  }

  override listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return Promise.resolve([])
  }

  override modifyRecord(
    _key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    return mutate(undefined)
  }

  override deleteRecord(_key: CredentialKey): Promise<void> {
    return Promise.resolve()
  }
}

const ENV = 'PROBE_API_KEY'
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))
const original = process.env[ENV]

afterEach(() => {
  vi.unstubAllEnvs()
  if (original === undefined) Reflect.deleteProperty(process.env, ENV)
  else process.env[ENV] = original
})

async function bench(seed: Record<string, string> | false = {}): Promise<{ ctx: Context; credentials: MemoryCredentials | undefined }> {
  const ctx = new Context()
  if (seed === false) return { ctx, credentials: undefined }
  await ctx.plugin(MemoryCredentials).await()
  const credentials = ctx.get('credentials') as MemoryCredentials
  for (const [ref, value] of Object.entries(seed)) credentials.store.set(ref, value)
  return { ctx, credentials }
}

describe('providerKeySource', () => {
  it('prefers the inlined key, then the store, then the launch environment', async () => {
    process.env[ENV] = 'from-env'
    const { ctx } = await bench({ [ENV]: 'from-store' })
    let inline: string | undefined = 'inline'
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => inline, ref: () => ENV })
    await settle()
    expect(key.current()).toBe('inline')
    inline = undefined
    expect(key.current()).toBe('from-store')
  })

  it('answers from the environment without a credentials service, and with an empty store', async () => {
    process.env[ENV] = 'from-env'
    const bare = await bench(false)
    expect(providerKeySource(bare.ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV }).current()).toBe('from-env')
    const empty = await bench({})
    const key = providerKeySource(empty.ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    await settle()
    expect(key.current()).toBe('from-env')
    Reflect.deleteProperty(process.env, ENV)
    expect(key.current()).toBe('')
  })

  it('follows a credential written or removed under its reference, and only that reference', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({})
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    await settle()
    expect(key.current()).toBe('')
    await credentials!.set(credentialRef(ENV), 'later')
    await settle()
    expect(key.current()).toBe('later')
    const asked = credentials!.resolves
    await credentials!.set(credentialRef('OTHER_KEY'), 'x')
    await settle()
    expect(credentials!.resolves).toBe(asked)
    await credentials!.unset(credentialRef(ENV))
    await settle()
    expect(key.current()).toBe('')
  })

  it('re-reads the store under the reference a refresh names', async () => {
    const { ctx } = await bench({ ALT_KEY: 'alt' })
    let ref = ENV
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ref })
    await settle()
    expect(key.current()).toBe('')
    ref = 'ALT_KEY'
    key.refresh()
    await settle()
    expect(key.current()).toBe('alt')
  })

  it('never asks the store about a reference outside its grammar, and warns about nothing', async () => {
    const { ctx, credentials } = await bench({ [ENV]: 'x' })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => 'not a reference' })
    await settle()
    expect(credentials!.resolves).toBe(0)
    expect(key.current()).toBe('')
    expect(warn).not.toHaveBeenCalled()
  })

  it('does not use a reference with the form of a credential, and warns without it', async () => {
    // Assembled at run time so that no literal here has the form of a real token.
    const pasted = `gsk_${'fixtureValue0'.repeat(4)}`
    vi.stubEnv(pasted, 'from-env')
    const { ctx, credentials } = await bench({ [pasted]: 'from-store' })
    credentials!.failWith = new Error('store offline')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => pasted })
    await settle()
    // Neither the store nor the launch environment is read under the value.
    expect(credentials!.resolves).toBe(0)
    expect(key.current()).toBe('')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('probe: the configured credential reference has the form of a credential and is not used')
    expect(warn.mock.calls.flat().join(' ')).not.toContain(pasted)
    key.refresh()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('warns once for each reference with the form of a credential, and again after the reference changes', async () => {
    // Assembled at run time so that no literal here has the form of a real token.
    const pasted = `gsk_${'fixtureValue0'.repeat(4)}`
    const other = `gsk_${'fixtureValue1'.repeat(4)}`
    const { ctx } = await bench({})
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    let ref = pasted
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ref })
    key.refresh()
    expect(warn).toHaveBeenCalledTimes(1)
    ref = other
    key.refresh()
    expect(warn).toHaveBeenCalledTimes(2)
    ref = ENV
    key.refresh()
    ref = other
    key.refresh()
    expect(warn).toHaveBeenCalledTimes(3)
    await settle()
    expect(warn.mock.calls.flat().join(' ')).not.toMatch(/fixtureValue/)
  })

  it('keeps the answer of the latest read when store reads settle out of order', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({ [ENV]: 'first', ALT_KEY: 'alt' })
    let release!: () => void
    credentials!.hold.set(ENV, new Promise<void>((resolve) => { release = resolve }))
    let ref = ENV
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ref })
    // The reference changes while the first read is pending; the second read settles first.
    ref = 'ALT_KEY'
    key.refresh()
    await settle()
    expect(key.current()).toBe('alt')
    release()
    await settle()
    expect(key.current()).toBe('alt')
  })

  it('keeps the answer of the latest read under one reference when reads settle out of order', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({ [ENV]: 'first' })
    let release!: () => void
    credentials!.hold.set(ENV, new Promise<void>((resolve) => { release = resolve }))
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    // The value is removed while the first read is pending; the read that follows the removal settles first.
    credentials!.hold.delete(ENV)
    await credentials!.unset(credentialRef(ENV))
    await settle()
    expect(key.current()).toBe('')
    release()
    await settle()
    expect(key.current()).toBe('')
  })

  it('stops answering with the previous reference\'s key when the read under a new reference fails', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({ [ENV]: 'previous' })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    let ref = ENV
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ref })
    await settle()
    expect(key.current()).toBe('previous')
    credentials!.failWith = new Error('store offline')
    ref = 'ALT_KEY'
    key.refresh()
    // The previous key is dropped before the read settles, and stays dropped after it fails.
    expect(key.current()).toBe('')
    await settle()
    expect(key.current()).toBe('')
    expect(warn).toHaveBeenCalledWith('probe: resolving credential "ALT_KEY" failed; its stored value is not used until a later read succeeds')
  })

  it('warns and lets the environment answer while the store fails', async () => {
    process.env[ENV] = 'from-env'
    const { ctx, credentials } = await bench({})
    credentials!.failWith = new Error('store offline')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    await settle()
    expect(warn).toHaveBeenCalledWith(`probe: resolving credential "${ENV}" failed; its stored value is not used until a later read succeeds`)
    expect(key.current()).toBe('from-env')
  })

  it('quotes the reference the store was asked about when the configured one changes during the read', async () => {
    // Assembled at run time so that no literal here has the form of a real token.
    const pasted = `gsk_${'fixtureValue0'.repeat(4)}`
    const { ctx, credentials } = await bench({})
    credentials!.failWith = new Error('store offline')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    let ref = ENV
    providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ref })
    // A settings commit replaces the reference before the store read rejects.
    ref = pasted
    await settle()
    expect(warn).toHaveBeenCalledWith(`probe: resolving credential "${ENV}" failed; its stored value is not used until a later read succeeds`)
    expect(warn.mock.calls.flat().join(' ')).not.toContain(pasted)
  })

  it('does not answer with the cached key once the configured reference differs, before any refresh', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx } = await bench({ [ENV]: 'previous' })
    let ref = ENV
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ref })
    await settle()
    expect(key.current()).toBe('previous')
    // A settings commit replaces the reference; its refresh has not run yet.
    ref = 'ALT_KEY'
    expect(key.current()).toBe('')
    ref = ENV
    expect(key.current()).toBe('previous')
  })

  it('keeps answering with the cached key while a re-read under the same reference is pending', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({ [ENV]: 'first' })
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    await settle()
    let release!: () => void
    credentials!.hold.set(ENV, new Promise<void>((resolve) => { release = resolve }))
    await credentials!.set(credentialRef(ENV), 'second')
    await settle()
    expect(key.current()).toBe('first')
    release()
    await settle()
    expect(key.current()).toBe('second')
  })

  it('drops the cached key and lets the environment answer when a re-read under the same reference fails', async () => {
    process.env[ENV] = 'from-env'
    const { ctx, credentials } = await bench({ [ENV]: 'cached' })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    await settle()
    expect(key.current()).toBe('cached')
    credentials!.failWith = new Error('store offline')
    key.refresh()
    await settle()
    expect(key.current()).toBe('from-env')
    expect(warn).toHaveBeenCalledWith(`probe: resolving credential "${ENV}" failed; its stored value is not used until a later read succeeds`)
  })

  it('lets the failure of the latest read stand when an earlier read settles later with a value', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({ [ENV]: 'first' })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    let release!: () => void
    credentials!.hold.set(ENV, new Promise<void>((resolve) => { release = resolve }))
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    // The second read fails while the first is pending.
    credentials!.failWith = new Error('store offline')
    key.refresh()
    await settle()
    release()
    await settle()
    expect(key.current()).toBe('')
    expect(warn.mock.calls.filter(call => String(call[0]).includes('failed'))).toHaveLength(1)
  })

  it('ignores the failure of an earlier read that settles after a later read succeeded', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({ [ENV]: 'value' })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    let fail!: (error: Error) => void
    credentials!.hold.set(ENV, new Promise<void>((_resolve, reject) => { fail = reject }))
    const key = providerKeySource(ctx, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    credentials!.hold.delete(ENV)
    key.refresh()
    await settle()
    expect(key.current()).toBe('value')
    fail(new Error('store offline'))
    await settle()
    expect(key.current()).toBe('value')
    expect(warn).not.toHaveBeenCalled()
  })

  it('stops listening when the plugin context is disposed', async () => {
    Reflect.deleteProperty(process.env, ENV)
    const { ctx, credentials } = await bench({})
    const fiber = await ctx.plugin((inner: Context) => {
      providerKeySource(inner, { plugin: 'probe', inline: () => undefined, ref: () => ENV })
    })
    await settle()
    const asked = credentials!.resolves
    await fiber.dispose()
    await credentials!.set(credentialRef(ENV), 'late')
    await settle()
    expect(credentials!.resolves).toBe(asked)
  })
})

describe('providerKeyRefCheck', () => {
  const check = providerKeyRefCheck('search-x')

  it('accepts an unset field and a usable reference name', () => {
    expect(() => { check({}) }).not.toThrow()
    for (const name of ['EXA_API_KEY', 'exa_api_key', 'MYCOMPANYINTERNALGATEWAY2_API_KEY']) {
      expect(() => { check({ apiKeyEnv: name }) }).not.toThrow()
    }
  })

  it('refuses a value outside the grammar or with the form of a credential, naming the plugin and the field without the value', () => {
    // Assembled at run time so that no literal here has the form of a real token.
    for (const pasted of ['', 'sk-fixture-private-value', `gsk_${'fixtureValue0'.repeat(4)}`, `hf_${'fixtureValue'.repeat(3).slice(0, 34)}`]) {
      expect(() => { check({ apiKeyEnv: pasted }) }).toThrow(new Error(
        'search-x: apiKeyEnv must be a credential reference name, not the credential itself: letters, digits, and'
        + ' underscores, not starting with a digit, and without the form of a credential, which a name in one letter'
        + ' case with underscores between words shorter than 32 characters never has; the value is omitted',
      ))
    }
  })
})
