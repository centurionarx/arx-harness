import { describe, expect, it } from 'vitest'
import { Context } from '@arx-ai/cordis'
import { credentialRef, hasCredentialForm, isCredentialKeySegment } from '../src/index.ts'
import type { CredentialRef } from '../src/index.ts'
import { MemoryCredentials } from './memory.ts'

const REF = credentialRef('DEEPSEEK_API_KEY')

async function boot(seed: Record<string, string> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(MemoryCredentials, seed)
  return ctx
}

describe('credentialRef', () => {
  it('brands POSIX shell identifiers', () => {
    expect(credentialRef('DEEPSEEK_API_KEY')).toBe('DEEPSEEK_API_KEY')
    expect(credentialRef('_private')).toBe('_private')
    expect(credentialRef('lower_case9')).toBe('lower_case9')
  })

  it('rejects every other shape', () => {
    for (const invalid of ['', '9LEADING', 'WITH-DASH', 'WITH SPACE', 'ns:key']) {
      expect(() => credentialRef(invalid)).toThrow(TypeError)
    }
  })

  it('does not repeat the rejected value, which may be a credential typed where its name belongs', () => {
    const pasted = 'sk-fixture-private-value'
    let message = ''
    try {
      credentialRef(pasted)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('credential ref must match')
    expect(message).not.toContain(pasted)
  })
})

describe('hasCredentialForm', () => {
  // Fixtures are assembled at run time so that no literal in this file has the
  // form of a real token.
  const mixed = (length: number): string => 'fixtureValue0'.repeat(4).slice(0, length)
  const hex = (length: number): string => 'c0ffee'.repeat(11).slice(0, length)

  it.each([
    ['a prefixed token with a long mixed run', `gsk_${mixed(52)}`],
    ['a prefixed token with a 24-character mixed run', `fw_${mixed(24)}`],
    ['a mixed run of exactly 20 characters', `sk_live_${mixed(20)}`],
    ['an unprefixed 32-character mixed token', mixed(32)],
    ['a 32-character hexadecimal token', hex(32)],
    ['a 64-character hexadecimal token', hex(64)],
    ['an upper-case run of exactly 32 characters with a digit', `${'A'.repeat(31)}7`],
    ['a 39-character token whose alphabet includes the underscore', `AIza${mixed(13)}_${mixed(13)}_${mixed(7)}`],
  ])('matches %s', (_label, value) => {
    // Every fixture is inside the reference grammar, which is the case the check exists for.
    expect(credentialRef(value)).toBe(value)
    expect(hasCredentialForm(value)).toBe(true)
  })

  it.each([
    ['an upper-case environment name', 'OPENAI_API_KEY'],
    ['a lower-case environment name', 'openai_api_key'],
    ['a name with digits in short words', 'AZURE_OPENAI_GPT4O_DEPLOYMENT_KEY_2'],
    ['a long name of many short words', 'CLOUDFLARE_WORKERS_AI_ACCOUNT_API_TOKEN_2'],
    ['a name derived from a long route id', 'MYCOMPANYINTERNALGATEWAY2_API_KEY'],
    ['a camel-case name with no digit', 'azureOpenAiApiKeyProduction'],
    ['a camel-case run with a digit under 20 characters', 'azureOpenAiGpt4oKey'],
    ['a mixed-case name with a digit under 32 characters', 'MyCompany_OpenAI_Key_2'],
    ['a 34-character name with no digit', 'NoDefaultCurrentDirectoryInExePath'],
    ['a mixed run of 19 characters', `sk_live_${mixed(19)}`],
    ['an upper-case run of 31 characters with a digit', `${'A'.repeat(30)}7`],
    ['a short prefixed name', 'hf_token'],
    ['the empty string', ''],
  ])('does not match %s', (_label, value) => {
    expect(hasCredentialForm(value)).toBe(false)
  })

  it('documents its misses: a token under 32 characters with no digit reads as a name', () => {
    expect(hasCredentialForm(`fw_${'fixtureValue'.repeat(2)}`)).toBe(false)
  })
})

describe('isCredentialKeySegment', () => {
  it('answers whether credentialKey would accept the segment', () => {
    for (const valid of ['llm-pi-ai', 'openai-codex', 'a', 'z9']) {
      expect(isCredentialKeySegment(valid)).toBe(true)
    }
    // The shapes an arbitrary settings dict key can take that a record id
    // cannot: a consumer asks here instead of learning it from a throw.
    for (const invalid of ['', 'My_Proxy', 'z.ai', 'UPPER', '9leading', 'a/b']) {
      expect(isCredentialKeySegment(invalid)).toBe(false)
    }
  })
})

describe('the credentials seam through the memory provider', () => {
  it('mounts as ctx.credentials and resolves a seeded reference with its source', async () => {
    const ctx = await boot({ DEEPSEEK_API_KEY: 'sk-seeded' })
    expect(await ctx.credentials.resolve(REF)).toEqual({ value: 'sk-seeded', source: 'memory' })
    expect(await ctx.credentials.describe(REF)).toEqual({ configured: true, source: 'memory', writable: true })
  })

  it('treats an empty stored value as absent everywhere', async () => {
    const ctx = await boot({ DEEPSEEK_API_KEY: '' })
    expect(await ctx.credentials.resolve(REF)).toBeUndefined()
    expect(await ctx.credentials.describe(REF)).toEqual({ configured: false, writable: true })
  })

  it('stores through set, removes through unset, and emits the committed change', async () => {
    const ctx = await boot()
    const events: CredentialRef[] = []
    ctx.on('credentials/reference-updated', ref => void events.push(ref))

    await ctx.credentials.set(REF, 'sk-live')
    expect(await ctx.credentials.resolve(REF)).toEqual({ value: 'sk-live', source: 'memory' })
    await ctx.credentials.unset(REF)
    expect(await ctx.credentials.resolve(REF)).toBeUndefined()
    expect(events).toEqual([REF, REF])
  })

  it('rejects an empty set and keeps an absent unset silent', async () => {
    const ctx = await boot()
    const events: CredentialRef[] = []
    ctx.on('credentials/reference-updated', ref => void events.push(ref))

    await expect(ctx.credentials.set(REF, '')).rejects.toThrow(/empty value/)
    await ctx.credentials.unset(REF)
    expect(events).toEqual([])
  })

  it('removes the service with its fiber', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(MemoryCredentials)
    expect(ctx.get('credentials')).toBeDefined()
    await fiber.dispose()
    expect(ctx.get('credentials')).toBeUndefined()
  })
})
