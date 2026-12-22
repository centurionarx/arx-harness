import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import LlmRuntime, { LlmAdapter } from '@arx-ai/arx-llm'
import { credentialRef } from '@arx-ai/arx-credentials'
import { LocalCredentialProvider } from '@arx-ai/arx-credentials-local'
import { settingsNamespace } from '@arx-ai/arx-settings'
import { FileSettingsProvider } from '@arx-ai/arx-settings-file'
import * as LlmPiAi from '@arx-ai/arx-llm-pi-ai'
import AuthorizationService from '@arx-ai/arx-authorization'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

const NS = settingsNamespace('llm-pi-ai')

/** Minimal foreign adapter: only needs to own a route the pi-ai plugin then wants. */
class StubAdapter extends LlmAdapter {

  override async * stream(): AsyncIterable<never> {
    throw new Error('stub adapter must never stream')
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  await closeMockServers()
  vi.unstubAllEnvs()
})

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arx-pi-dynamic-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Real dynamic composition: the plugin over live settings and credential providers. */
async function boot(
  dir: string,
  config: LlmPiAi.Config,
  options: { authorization?: boolean } = {},
): Promise<Context> {
  const ctx = new Context()
  cleanups.push(async () => {
    await ctx.fiber.dispose()
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(FileSettingsProvider, { path: join(dir, 'settings.yaml'), watch: false })
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  if (options.authorization === true) await ctx.plugin(AuthorizationService)
  await ctx.plugin(LlmPiAi, config)
  return ctx
}

describe('login flows in a real composition', () => {
  it('offers a sign-in for a provider no route names, once the seam is mounted', async () => {
    const ctx = await boot(await home(), {}, { authorization: true })

    // Zero routes configured: signing in is what makes a route worth adding,
    // so the offer cannot wait for a profile to name the provider.
    const codex = ctx.authorization.describe(LlmPiAi.recordKeyFor('openai-codex'))
    expect(codex?.methods.map(method => method.id)).toEqual(['oauth'])
  })

  it('mounts without the seam, and simply offers no sign-in', async () => {
    const ctx = await boot(await home(), {})

    // A headless or ACP composition has no surface to sign in from; everything
    // else this plugin does still works.
    expect(ctx.get('authorization')).toBeUndefined()
    expect(ctx.llm.listConfigurableProviders().length).toBeGreaterThan(0)
  })
})

describe('request-level dynamic profiles', () => {
  it('mounts bare and dormant, then registers routes the moment settings supply providers', async () => {
    vi.stubEnv('PI_DYNAMIC_KEY', '')
    const dir = await home()
    await writeFile(
      join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  PI_DYNAMIC_KEY: pk-from-settings\n  PI_LIVE_KEY: live-key\n  PI_OTHER_KEY: other\n',
      { mode: 0o600 },
    )
    const server = await mockServer([{ events: textEvents }])
    // The exact product posture: `- id: llm-pi-ai` with no config at all.
    const ctx = await boot(dir, {})

    expect(ctx.llm.listProviders()).toEqual([])
    // Dormant ≠ invisible: every installed catalog provider is configurable
    // before any route exists, each addressed inside the providers dict.
    const directory = ctx.llm.listConfigurableProviders()
    expect(directory.length).toBeGreaterThan(30)
    expect(directory).toContainEqual({
      provider: 'openai',
      displayName: 'openai',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openai'],
      declared: false,
    })
    await ctx.settings.update(NS, {
      providers: { deepseek: { apiKeyEnv: 'PI_DYNAMIC_KEY', baseURL: server.url } },
    })
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    await expect(ctx.llm.listModels('deepseek')).resolves.not.toHaveLength(0)

    const result = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[0]?.authorization).toBe('Bearer pk-from-settings')

    // Emptying the user layer returns the adapter to its dormant state.
    await ctx.settings.replace(NS, {})
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('adds a provider route from settings and drops it when the user layer resets', async () => {
    const dir = await home()
    await writeFile(
      join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  PI_LIVE_KEY: live-key\n  PI_OTHER_KEY: other\n',
      { mode: 0o600 },
    )
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(dir, {
      providers: { openai: { apiKeyEnv: 'PI_DYNAMIC_KEY', baseURL: 'http://127.0.0.1:1/v1' } },
    })

    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
    await ctx.settings.update(NS, {
      providers: { deepseek: { apiKeyEnv: 'PI_LIVE_KEY', baseURL: server.url } },
    })
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai', 'deepseek'])

    const result = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[0]?.authorization).toBe('Bearer live-key')

    // Reset the user layer: the settings-born route unregisters, the
    // composition route stays.
    await ctx.settings.replace(NS, {})
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
    const removed = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(removed.finish).toMatchObject({ kind: 'error', failure: { code: 'NO_ADAPTER' } })
  })

  it('rotates the per-request credential referenced by apiKeyEnv', async () => {
    vi.stubEnv('PI_DYNAMIC_KEY', '')
    const dir = await home()
    await writeFile(join(dir, '.credentials.yaml'), 'version: 1\nrefs:\n  PI_DYNAMIC_KEY: pk-one\n', { mode: 0o600 })
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await boot(dir, {
      providers: { deepseek: { apiKeyEnv: 'PI_DYNAMIC_KEY', baseURL: server.url } },
    })

    await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(server.headers[0]?.authorization).toBe('Bearer pk-one')

    await ctx.credentials.set(credentialRef('PI_DYNAMIC_KEY'), 'pk-two')
    await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(server.headers[1]?.authorization).toBe('Bearer pk-two')
  })

  it('re-registers routes in place when a captured retry policy changes', async () => {
    const dir = await home()
    const ctx = await boot(dir, { providers: { openai: {} } })

    await ctx.settings.update(NS, {
      providers: {
        openai: {
          retryPolicy: { mode: 'always', backoff: { initialDelayMs: 25, maxDelayMs: 100, jitterRatio: 0.2 } },
        },
      },
    })
    expect(ctx.llm.providerRetryPolicy('openai')).toEqual({
      mode: 'always',
      initialDelayMs: 25,
      maxDelayMs: 100,
      jitterRatio: 0.2,
    })
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
  })

  it('refuses a settings write this adapter could not serve, leaving its routes alone', async () => {
    const dir = await home()
    const ctx = await boot(dir, { providers: { openai: {} } })

    // Shape-valid but unserviceable: a route the catalog does not ship and
    // that lists no models of its own. The section schema resolves the whole
    // profile set, so this is refused where it is written rather than stored
    // and then quietly disabling every route in the namespace.
    await expect(ctx.settings.update(NS, { providers: { 'not-a-real-provider': {} } }))
      .rejects.toThrow(/resolves no models/)
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
  })

  it('keeps serving its routes when a settings-born route collides with another adapter', async () => {
    const dir = await home()
    await writeFile(
      join(dir, '.credentials.yaml'),
      'version: 1\nrefs:\n  PI_LIVE_KEY: live-key\n  PI_OTHER_KEY: other\n',
      { mode: 0o600 },
    )
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await boot(dir, { providers: { openai: { apiKeyEnv: 'PI_LIVE_KEY', baseURL: `${server.url}/v1` } } })
    // Another adapter owns `anthropic`; the registry must refuse to hand it over.
    ctx.llm.registerAdapter(['anthropic'], new StubAdapter())

    await ctx.settings.update(NS, {
      providers: {
        openai: { apiKeyEnv: 'PI_LIVE_KEY', baseURL: `${server.url}/v1` },
        anthropic: { apiKeyEnv: 'PI_OTHER_KEY' },
      },
    })

    // The conflicting swap was refused whole: the previous route set still
    // owns openai (an eager dispose would have dropped it), and anthropic
    // still belongs to its original adapter.
    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual(['anthropic', 'openai'])
    const result = await assemble(ctx, { provider: 'openai', model: 'gpt-4.1', messages: [] })
    expect(result.finish.kind).toBe('error')
    expect(server.paths).toEqual(['/v1/responses'])

    // Reverting to the working configuration re-applies, even though its
    // facts equal the ones the registry already holds.
    await ctx.settings.replace(NS, {})
    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual(['anthropic', 'openai'])
    await assemble(ctx, { provider: 'openai', model: 'gpt-4.1', messages: [] })
    expect(server.paths).toEqual(['/v1/responses', '/v1/responses'])
  })

  it('ignores a settings document that merely reorders its provider keys', async () => {
    const dir = await home()
    const ctx = await boot(dir, { providers: { openai: {}, anthropic: {} } })
    const before = ctx.llm.listProviders().map(provider => provider.id)

    // Same routes, different YAML key order: nothing about the registration
    // changed, so no swap should happen at all.
    await ctx.settings.update(NS, { providers: { anthropic: {}, openai: {} } })
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(before)
  })

  it('serves the valid stored routes at boot when another stored route cannot be served', async () => {
    const dir = await home()
    // What a pi-ai catalog update leaves behind: an override for a model the
    // installed catalog no longer describes. The hand-declared route beside it
    // lists no models, which no catalog can supply.
    await writeFile(join(dir, 'settings.yaml'), [
      'llm-pi-ai:',
      '  providers:',
      '    deepseek: {}',
      '    anthropic:',
      '      modelOverrides:',
      '        claude-retired-model:',
      '          contextWindow: 100000',
      '    acme-gateway:',
      '      api: openai-completions',
      '      baseURL: https://acme.test',
      '    openai: {}',
      '',
    ].join('\n'))
    const errors: string[] = []
    const ctx = new Context()
    cleanups.push(async () => {
      await ctx.fiber.dispose()
    })
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '))
    })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(FileSettingsProvider, { path: join(dir, 'settings.yaml'), watch: false })
    await ctx.plugin(LlmPiAi, {})

    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek', 'openai'])
    expect(errors).toHaveLength(2)
    expect(errors[0]).toContain('anthropic')
    expect(errors[0]).toContain('is not registered')
    expect(errors[0]).toContain('modelOverrides names "claude-retired-model"')
    expect(errors[1]).toContain('acme-gateway')
    // The failed routes keep a settings address, which is where they get
    // corrected: the catalog route through the catalog, the declared one here;
    // each entry carries the reason, which a request for the route then carries.
    const { unserviceableReason, ...gateway } = ctx.llm.listConfigurableProviders()
      .find(entry => entry.provider === 'acme-gateway')!
    expect(gateway).toEqual({
      provider: 'acme-gateway',
      displayName: 'acme-gateway',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'acme-gateway'],
      declared: true,
    })
    expect(unserviceableReason).toContain('provider "acme-gateway"')
    const request = ctx.llm.listModels('anthropic')
    await expect(request).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    await expect(request).rejects.toThrow(new RegExp(
      '^no adapter registered for provider "anthropic": the adapter refused its "llm-pi-ai" settings:'
      + ' llm-pi-ai: provider "anthropic" modelOverrides names "claude-retired-model"',
    ))

    // A write judges only the routes it adds or changes. One that leaves the
    // failed routes unchanged is accepted, and the new section reports them
    // again; one that changes a failed route without correcting it is refused
    // naming it; the write that corrects both routes is accepted.
    await ctx.settings.update(NS, { providers: { deepseek: { displayName: 'Primary' } } })
    expect(ctx.llm.listProviders().map(provider => [provider.id, provider.name]))
      .toEqual([['deepseek', 'Primary'], ['openai', 'openai']])
    expect(errors).toHaveLength(4)
    expect(errors[2]).toContain('anthropic')
    expect(errors[3]).toContain('acme-gateway')
    await expect(ctx.settings.update(NS, { providers: { anthropic: { displayName: 'Renamed' } } }))
      .rejects.toThrow(/provider "anthropic" modelOverrides names "claude-retired-model"/)
    await ctx.settings.mutate(NS, [
      { op: 'unset', path: ['providers', 'anthropic', 'modelOverrides'] },
      { op: 'unset', path: ['providers', 'acme-gateway'] },
    ])
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek', 'anthropic', 'openai'])
    expect(ctx.llm.listConfigurableProviders().filter(entry => entry.unserviceableReason !== undefined)).toEqual([])
    expect(errors).toHaveLength(4)
  })

  it('sets aside only the stored route whose field has the wrong type', async () => {
    const dir = await home()
    // A type error is judged by the section schema, before any route is
    // resolved. The stored `groq` route is typed wrong over an entry route of
    // the same key, and `openai` is typed wrong with no entry route.
    await writeFile(join(dir, 'settings.yaml'), [
      'llm-pi-ai:',
      '  providers:',
      '    deepseek: {}',
      '    openai:',
      '      defaultContextWindow: big',
      '    groq:',
      '      displayName: Stored Groq',
      '      timeoutMs: soon',
      '',
    ].join('\n'))
    const errors: string[] = []
    const ctx = new Context()
    cleanups.push(async () => {
      await ctx.fiber.dispose()
    })
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '))
    })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(FileSettingsProvider, { path: join(dir, 'settings.yaml'), watch: false })
    await ctx.plugin(LlmPiAi, { providers: { groq: {} } })

    // The valid stored route serves beside the entry route. `groq` resolves
    // from the entry alone, so its stored display name does not apply either.
    expect(ctx.llm.listProviders().map(provider => [provider.id, provider.name]))
      .toEqual([['groq', 'groq'], ['deepseek', 'deepseek']])
    expect(errors).toHaveLength(2)
    expect(errors[0]).toContain('$.providers.groq $.providers.groq.timeoutMs resolves from its composition defaults')
    expect(errors[1]).toContain('$.providers.openai $.providers.openai.defaultContextWindow is left out')
    expect(errors.join(' ')).not.toMatch(/big|soon/)
    // A redacted read describes the stored layer without the routes set aside.
    const described = ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === NS)
    expect(described?.user).toEqual({ providers: { deepseek: {} } })

    // The settings seam judges a write's schema whole: it is refused while a
    // route is typed wrong, and the write that corrects both routes restores them without a restart.
    await expect(ctx.settings.update(NS, { providers: { deepseek: { displayName: 'DeepSeek' } } })).rejects.toThrow()
    await ctx.settings.mutate(NS, [
      { op: 'unset', path: ['providers', 'openai', 'defaultContextWindow'] },
      { op: 'unset', path: ['providers', 'groq', 'timeoutMs'] },
    ])
    expect(ctx.llm.listProviders().map(provider => [provider.id, provider.name]))
      .toEqual([['groq', 'Stored Groq'], ['deepseek', 'deepseek'], ['openai', 'openai']])
    expect(errors).toHaveLength(2)
  })

  it('falls back to the entry routes when the stored section fails the schema outside its routes', async () => {
    const dir = await home()
    await writeFile(join(dir, 'settings.yaml'), ['llm-pi-ai:', '  providers: none', ''].join('\n'))
    const errors: string[] = []
    const ctx = new Context()
    cleanups.push(async () => {
      await ctx.fiber.dispose()
    })
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '))
    })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(FileSettingsProvider, { path: join(dir, 'settings.yaml'), watch: false })
    await ctx.plugin(LlmPiAi, { providers: { groq: {} } })

    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['groq'])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('section is invalid%s')
    expect(errors[0]).toContain(' at $.providers')
    // The namespace is registered, so a redacted read works and a write that
    // replaces the section restores the stored routes without a restart.
    expect(ctx.settings.describe({ redactSecrets: true }).map(entry => entry.ns)).toContain(NS)
    await ctx.settings.replace(NS, { providers: { deepseek: {}, openai: {} } })
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['groq', 'deepseek', 'openai'])
  })

  it.each([
    ['outside the reference-name grammar', 'sk-fixture-private-value'],
    // Assembled at run time so that no literal here has the form of a real token.
    ['inside the grammar with the form of a credential', `gsk_${'fixtureValue0'.repeat(4)}`],
  ])('keeps a credential stored in apiKeyEnv, %s, out of the redacted settings read and of the log', async (_label, pasted) => {
    const dir = await home()
    await writeFile(join(dir, 'settings.yaml'), [
      'llm-pi-ai:',
      '  providers:',
      '    deepseek:',
      `      apiKeyEnv: ${pasted}`,
      '    openai:',
      '      apiKeyEnv: OPENAI_API_KEY',
      '',
    ].join('\n'))
    const logged: string[] = []
    const ctx = new Context()
    cleanups.push(async () => {
      await ctx.fiber.dispose()
    })
    for (const level of ['error', 'warn', 'info', 'debug'] as const) {
      vi.spyOn(ctx.logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.join(' '))
      })
    }
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(FileSettingsProvider, { path: join(dir, 'settings.yaml'), watch: false })
    await ctx.plugin(LlmPiAi, {})

    // The route is refused, and the refusal names the field without the value.
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
    expect(logged.join('\n')).toContain('provider "deepseek" apiKeyEnv must be a credential reference name')
    expect(logged.join('\n')).not.toContain(pasted)
    // What a configuration surface reads holds the reference name and not the
    // credential, in the resolved value and in the stored layer alike.
    const described = ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === NS)
    expect(described?.user).toEqual({ providers: { deepseek: {}, openai: { apiKeyEnv: 'OPENAI_API_KEY' } } })
    expect(JSON.stringify(described)).not.toContain(pasted)
  })
})
