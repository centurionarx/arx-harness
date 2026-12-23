/**
 * Real-composition guard for the dormant pi-ai posture: LlmRuntime,
 * settings-file, credentials-local, and a bare `llm-pi-ai` row boot from a
 * test-only cordis.yml through the actual Loader + Include path, an external
 * edit of settings.yaml registers the route live, and the next request
 * carries the credential the credentials document supplies. A hand-mounted `ctx.plugin` cannot
 * catch Loader export-shape failures, which is why the twin adapter has the
 * same guard.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFileAtomic } from '@arx-ai/arx-atomic-write'
import { Context } from '@arx-ai/cordis'
import Loader from '@arx-ai/cordis-plugin-loader'
import Include from '@arx-ai/cordis-plugin-include'
import LlmRuntime, { createMessage, createUserMessage } from '@arx-ai/arx-llm'
import LocalCredentialProvider from '@arx-ai/arx-credentials-local'
import FileSettingsProvider from '@arx-ai/arx-settings-file'
import { settingsNamespace } from '@arx-ai/arx-settings'
import type { SettingsDescriptor } from '@arx-ai/arx-settings'
import * as LlmPiAi from '@arx-ai/arx-llm-pi-ai'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

/** One text block, then a tool call truncated by the output-token ceiling. */
const truncatedToolCallEvents = [
  '{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{"content":"partial"},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"echo","arguments":"{\\"text\\":"}}]},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{},"index":0,"finish_reason":"length"}],"usage":{"prompt_tokens":3,"completion_tokens":4}}',
  '[DONE]',
]

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  await closeMockServers()
  vi.unstubAllEnvs()
})

/**
 * Replaces a watched document in one rename. The watcher never observes the
 * empty document a truncating write passes through, which matters to a test
 * whose expectation depends on the snapshot observed before the new one.
 * Windows refuses a rename onto a file that is open, as while the settings
 * provider reads it, so this uses the write that retries that refusal.
 */
async function replaceDocument(path: string, lines: readonly string[]): Promise<void> {
  await writeFileAtomic(path, lines.join('\n'), { mode: 0o600 })
}

/**
 * Boot the dormant composition: a bare `llm-pi-ai` row with no config at all.
 * @param settings - the settings document on disk before the composition loads.
 * @param entryConfig - the lines of the `llm-pi-ai` row's `config`, when the test gives it one.
 */
async function loadComposition(
  settings = '# personal settings\n',
  entryConfig: readonly string[] = [],
): Promise<{ ctx: Context; settingsPath: string }> {
  root = await mkdtemp(join(tmpdir(), 'arx-pi-composition-'))
  const settingsPath = join(root, 'settings.yaml')
  await writeFile(settingsPath, settings)
  await writeFile(join(root, '.credentials.yaml'), 'version: 1\nrefs:\n  PI_COMPOSITION_KEY: key-from-store\n', { mode: 0o600 })

  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    '- id: llm',
    "  name: 'test-llm-service'",
    '- id: settings',
    "  name: '@arx-ai/arx-settings-file'",
    '  config:',
    `    path: ${JSON.stringify(settingsPath)}`,
    '    debounceMs: 10',
    '- id: credentials',
    "  name: '@arx-ai/arx-credentials-local'",
    '  config:',
    `    path: ${JSON.stringify(join(root, '.credentials.yaml'))}`,
    '    debounceMs: 10',
    '- id: llm-pi-ai',
    "  name: '@arx-ai/arx-llm-pi-ai'",
    ...entryConfig,
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['test-llm-service', LlmRuntime],
    ['@arx-ai/arx-settings-file', FileSettingsProvider],
    ['@arx-ai/arx-credentials-local', LocalCredentialProvider],
    ['@arx-ai/arx-llm-pi-ai', LlmPiAi],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await ctx.loader.await()
  return { ctx, settingsPath }
}

describe('llm-pi-ai real dormant composition', () => {
  it('boots with zero routes and registers one the moment settings supply a profile', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ events: textEvents }])
    const { ctx, settingsPath } = await loadComposition()

    // The shipped posture: the adapter exists, no route does.
    expect(ctx.llm.listProviders()).toEqual([])

    // Exactly what the web Models page leaves on disk.
    await writeFile(settingsPath, [
      'llm-pi-ai:',
      '  providers:',
      '    deepseek:',
      '      apiKeyEnv: PI_COMPOSITION_KEY',
      `      baseURL: ${server.url}`,
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    }, { timeout: 5000 })

    const result = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[0]?.authorization).toBe('Bearer key-from-store')
  })

  it('keeps one unserviceable stored route from taking the other stored routes down', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ events: textEvents }, { events: textEvents }, { events: textEvents }])
    const staleOverride = [
      '      modelOverrides:',
      '        retired-model:',
      '          contextWindow: 100000',
    ]
    const servingRoute = [
      '    deepseek:',
      '      apiKeyEnv: PI_COMPOSITION_KEY',
      `      baseURL: ${server.url}`,
    ]
    // The document as it stands when the application starts: one route
    // overrides a model the installed catalog does not describe.
    const { ctx, settingsPath } = await loadComposition([
      'llm-pi-ai:',
      '  providers:',
      ...servingRoute,
      '    openai:',
      ...staleOverride,
      '',
    ].join('\n'))

    const errors: string[] = []
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '))
    })
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    const first = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(first.message.content).toEqual([{ type: 'text', text: 'hello' }])

    // An external edit that breaks the serving route and adds a valid one: the
    // broken route keeps the profile it last resolved to, and the edit to the
    // other routes still applies.
    await replaceDocument(settingsPath, [
      'llm-pi-ai:',
      '  providers:',
      ...servingRoute,
      ...staleOverride,
      '    openai: {}',
      '',
    ])
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek', 'openai'])
    }, { timeout: 5000 })
    const second = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(second.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[1]?.authorization).toBe('Bearer key-from-store')
    expect(errors.at(-1)).toContain('keeps its last serviceable profile')
    expect(errors.at(-1)).toContain('retired-model')

    // A write that leaves the broken route unchanged is accepted, and the
    // route keeps serving its last serviceable profile.
    errors.length = 0
    await ctx.settings.mutate(settingsNamespace('llm-pi-ai'), [
      { op: 'set', path: ['providers', 'openai', 'displayName'], value: 'OpenAI' },
    ])
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek', 'openai'])
    const third = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(third.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[2]?.authorization).toBe('Bearer key-from-store')
    expect(errors.at(-1)).toContain('keeps its last serviceable profile')
    expect(errors.at(-1)).toContain('retired-model')

    // The next document is resolved as stored: the route it no longer names
    // loses its last serviceable profile.
    await replaceDocument(settingsPath, ['llm-pi-ai:', '  providers:', '    openai: {}', ''])
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
    }, { timeout: 5000 })
  })

  it('keeps a stored route serving when an edit gives one of its fields the wrong type', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    // The route holds a plain dict (`headers`) and a dict inside a union
    // (`reasoningEfforts`), which its last resolved value must carry through
    // a second resolution.
    const servingRoute = [
      '    deepseek:',
      '      apiKeyEnv: PI_COMPOSITION_KEY',
      `      baseURL: ${server.url}`,
      '      headers:',
      '        x-fixture-team: one',
      '      modelOverrides:',
      '        deepseek-v4-pro:',
      '          reasoningEfforts:',
      '            off: null',
      '            high: high',
    ]
    // A route cannot hold both `modelOverrides` and `models`, so the dict
    // inside a union under a `models` row sits on a second route.
    const declaredRoute = [
      '    fixture-declared:',
      '      api: openai-completions',
      `      baseURL: ${server.url}`,
      '      defaultContextWindow: 1000',
      '      defaultMaxTokens: 100',
      '      models:',
      '        - id: fixture-model',
      '          reasoningEfforts:',
      '            off: null',
      '            high: high',
    ]
    const { ctx, settingsPath } = await loadComposition(
      ['llm-pi-ai:', '  providers:', ...servingRoute, ...declaredRoute, ''].join('\n'),
    )
    const errors: string[] = []
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '))
    })
    const first = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(first.message.content).toEqual([{ type: 'text', text: 'hello' }])

    // An external edit that types one field of each stored route wrong, adds
    // a valid route, and adds a route that never resolved. The section schema
    // refuses the three wrong-typed routes; the rest of the edit applies.
    await replaceDocument(settingsPath, [
      'llm-pi-ai:',
      '  providers:',
      ...servingRoute,
      '      timeoutMs: soon',
      ...declaredRoute,
      '      timeoutMs: soon',
      '    openai: {}',
      '    groq:',
      '      defaultMaxTokens: many',
      '',
    ])
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek', 'fixture-declared', 'openai'])
    }, { timeout: 5000 })
    const second = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(second.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[1]?.authorization).toBe('Bearer key-from-store')
    expect(server.headers[1]?.['x-fixture-team']).toBe('one')
    // The watcher may publish one document more than once, and each
    // publication reports again, so the distinct diagnostics are compared.
    const reported = (): string[] => [...new Set(errors)]
    expect(reported()).toHaveLength(3)
    expect(reported()[0]).toContain('$.providers.deepseek $.providers.deepseek.timeoutMs keeps its last good value')
    expect(reported()[1])
      .toContain('$.providers.fixture-declared $.providers.fixture-declared.timeoutMs keeps its last good value')
    expect(reported()[2]).toContain('$.providers.groq $.providers.groq.defaultMaxTokens is left out')
    expect(errors.join(' ')).not.toMatch(/soon|many/)

    // The corrected document applies as stored.
    await replaceDocument(settingsPath, ['llm-pi-ai:', '  providers:', '    openai: {}', '    groq: {}', ''])
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai', 'groq'])
    }, { timeout: 5000 })
    expect(reported()).toHaveLength(3)
  })

  it('names the stored routes that never resolved by path, and accepts writes once they are removed', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const { ctx, settingsPath } = await loadComposition([
      'llm-pi-ai:',
      '  providers:',
      '    openai: {}',
      '    fixture-declared:',
      '      api: openai-completions',
      '      baseURL: http://127.0.0.1:9/v1',
      '      models: none',
      '    groq:',
      '      defaultMaxTokens: many',
      '',
    ].join('\n'))
    const ns = settingsNamespace('llm-pi-ai')
    const described = (): SettingsDescriptor =>
      ctx.settings.describe({ redactSecrets: true }).find(descriptor => descriptor.ns === ns) as SettingsDescriptor

    // What a configuration surface receives: the hand-declared route has no
    // directory entry, and neither route is in a layer of the redacted read.
    // The path list is the only field that says the document holds them.
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
    expect(ctx.llm.listConfigurableProviders().map(entry => entry.provider)).not.toContain('fixture-declared')
    expect(described().value).toEqual({ providers: { openai: expect.any(Object) as unknown } })
    expect(described().user).toEqual({ providers: { openai: {} } })
    expect(described().setAside).toEqual([['providers', 'fixture-declared'], ['providers', 'groq']])

    // The section is validated whole, so a write that leaves one of the two is
    // refused, including the removal of the other.
    await expect(ctx.settings.mutate(ns, [{ op: 'unset', path: ['providers', 'groq'] }])).rejects.toThrow(/fixture-declared/)
    await expect(ctx.settings.mutate(ns, [{ op: 'set', path: ['providers', 'openai', 'displayName'], value: 'OpenAI' }]))
      .rejects.toThrow(/fixture-declared/)

    // One write that removes every listed path is accepted, and the next
    // write registers a route.
    await ctx.settings.mutate(ns, (described().setAside as string[][]).map(path => ({ op: 'unset', path })))
    expect(described()).not.toHaveProperty('setAside')
    expect(await readFile(settingsPath, 'utf8')).not.toMatch(/fixture-declared|groq/)
    await ctx.settings.mutate(ns, [{ op: 'set', path: ['providers', 'groq'], value: {} }])
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai', 'groq'])
    }, { timeout: 5000 })
  })

  it('accepts a write that leaves a stored unserviceable route unchanged, and refuses one that changes it', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    // `groq` fails the section schema and is set aside; `mistral` passes the
    // schema but cannot be served, so it is stored and kept off the route set.
    const { ctx, settingsPath } = await loadComposition([
      'llm-pi-ai:',
      '  providers:',
      '    openai: {}',
      '    groq:',
      '      defaultMaxTokens: many',
      '    mistral:',
      '      baseURL: ""',
      '',
    ].join('\n'))
    const errors: string[] = []
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '))
    })
    const ns = settingsNamespace('llm-pi-ai')
    const described = (): SettingsDescriptor =>
      ctx.settings.describe({ redactSecrets: true }).find(descriptor => descriptor.ns === ns) as SettingsDescriptor
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai'])
    expect(described().setAside).toEqual([['providers', 'groq']])

    // Removing the set-aside route does not touch `mistral`, so it is accepted.
    await ctx.settings.mutate(ns, [{ op: 'unset', path: ['providers', 'groq'] }])
    expect(described()).not.toHaveProperty('setAside')
    // An edit of another route is accepted while `mistral` stays unserviceable,
    // which the resolution of the new section reports again.
    await ctx.settings.mutate(ns, [{ op: 'set', path: ['providers', 'openai', 'displayName'], value: 'OpenAI' }])
    expect(ctx.llm.listProviders().map(provider => [provider.id, provider.name])).toEqual([['openai', 'OpenAI']])
    expect(errors.at(-1)).toContain('"mistral" has an empty baseURL')
    // A write that changes `mistral` without correcting it is refused with the cause.
    await expect(ctx.settings.mutate(ns, [{ op: 'set', path: ['providers', 'mistral', 'displayName'], value: 'Mistral' }]))
      .rejects.toThrow(/provider "mistral" has an empty baseURL/)
    expect(await readFile(settingsPath, 'utf8')).not.toContain('Mistral')
    // The write that corrects it registers the route.
    await ctx.settings.mutate(ns, [{ op: 'unset', path: ['providers', 'mistral', 'baseURL'] }])
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['openai', 'mistral'])
    expect(ctx.llm.listConfigurableProviders().filter(entry => entry.unserviceableReason !== undefined)).toEqual([])
  })

  // Assembled at run time so that no literal here has the form of a real
  // token: one format with digits and one of letters only.
  const credentialForms: [string, string][] = [
    ['with digits', `gsk_${'fixtureValue0'.repeat(4)}`],
    ['of letters only', `hf_${'fixtureValue'.repeat(3).slice(0, 34)}`],
  ]

  it.each(credentialForms)('leaves out a stored route whose apiKeyEnv holds a credential %s, and never quotes it', async (_form, pasted) => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ events: textEvents }])
    const { ctx, settingsPath } = await loadComposition()
    const logged: string[] = []
    for (const level of ['error', 'warn', 'info', 'debug'] as const) {
      vi.spyOn(ctx.logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.join(' '))
      })
    }

    // The document a paste into the wrong field leaves on disk, beside a
    // route that names its reference.
    await replaceDocument(settingsPath, [
      'llm-pi-ai:',
      '  providers:',
      '    deepseek:',
      '      apiKeyEnv: PI_COMPOSITION_KEY',
      `      baseURL: ${server.url}`,
      '    openai:',
      `      apiKeyEnv: ${pasted}`,
      '',
    ])
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    }, { timeout: 5000 })
    await vi.waitFor(() => {
      expect(logged.join('\n')).toContain('provider "openai" apiKeyEnv must be a credential reference name')
    }, { timeout: 5000 })

    // The other route serves, a request to the refused route finds no route
    // instead of a missing credential named after the value, and the redacted
    // read a configuration surface receives omits the field.
    const served = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-pro', messages: [] })
    expect(served.message.content).toEqual([{ type: 'text', text: 'hello' }])
    const refused = await assemble(ctx, { provider: 'openai', model: 'gpt-5', messages: [] })
      .then(result => JSON.stringify(result), (error: unknown) => String(error))
    expect(refused).not.toContain(pasted)
    const described = ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === 'llm-pi-ai')
    expect(described?.user).toEqual({
      providers: { deepseek: { apiKeyEnv: 'PI_COMPOSITION_KEY', baseURL: server.url }, openai: {} },
    })
    expect(JSON.stringify(described)).not.toContain(pasted)
    expect(logged.join('\n')).not.toContain(pasted)
  })

  it.each(credentialForms)('fails to load a composition entry whose apiKeyEnv holds a credential %s, and never quotes it', async (_form, pasted) => {
    const failure = await loadComposition(undefined, [
      '  config:',
      '    providers:',
      '      openai:',
      `        apiKeyEnv: ${pasted}`,
    ]).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    const text = `${(failure as Error).message}\n${(failure as Error).stack}`
    expect(text).toContain('provider "openai" apiKeyEnv must be a credential reference name')
    expect(text).not.toContain(pasted)
  })

  it('continues natively after max-token assembly drops a tool call, with pruned replay metadata', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([
      { events: truncatedToolCallEvents },
      { events: textEvents },
    ])
    const { ctx, settingsPath } = await loadComposition()
    await writeFile(settingsPath, [
      'llm-pi-ai:',
      '  providers:',
      '    deepseek:',
      '      apiKeyEnv: PI_COMPOSITION_KEY',
      `      baseURL: ${server.url}`,
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    }, { timeout: 5000 })

    const truncated = await assemble(ctx, {
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      messages: [],
    })
    expect(truncated.finish).toEqual({ kind: 'max-tokens' })
    expect(truncated.message.content).toEqual([{ type: 'text', text: 'partial' }])
    expect(truncated.message.source).toEqual({
      kind: 'model',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      replayState: {
        response: {
          kind: 'pi-ai',
          version: 2,
          api: 'openai-completions',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          stopReason: 'length',
        },
        blocks: [{ type: 'text' }],
      },
    })

    const continued = await assemble(ctx, {
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      messages: [
        truncated.message,
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      ],
    })
    expect(continued.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1]).toMatchObject({
      messages: [
        { role: 'assistant', content: 'partial' },
        { role: 'user', content: 'continue' },
      ],
    })
    const followup = server.requests[1] as { messages?: unknown[] }
    expect(followup.messages?.[0]).not.toHaveProperty('tool_calls')
  })

  it('continues a legacy session whose stored replay state no longer matches its content', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ events: textEvents }])
    const { ctx, settingsPath } = await loadComposition()
    await writeFile(settingsPath, [
      'llm-pi-ai:',
      '  providers:',
      '    deepseek:',
      '      apiKeyEnv: PI_COMPOSITION_KEY',
      `      baseURL: ${server.url}`,
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    }, { timeout: 5000 })

    // A pre-envelope session log entry: max-token assembly dropped the tool
    // call from content while the flat v1 state still describes both blocks.
    const poisoned = createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'partial' }],
      source: {
        kind: 'model',
        ...{
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          replayState: {
            kind: 'pi-ai',
            version: 1,
            api: 'openai-completions',
            provider: 'deepseek',
            model: 'deepseek-v4-pro',
            stopReason: 'length',
            blocks: [{ type: 'text' }, { type: 'tool-call' }],
          },
        },
      },
    })
    const continued = await assemble(ctx, {
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      messages: [
        poisoned,
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      ],
    })
    expect(continued.finish).toEqual({ kind: 'stop' })
    expect(continued.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.requests[0]).toMatchObject({
      messages: [
        { role: 'assistant', content: 'partial' },
        { role: 'user', content: 'continue' },
      ],
    })
  })
})
