import { describe, expect, it } from 'vitest'
import { assertServiceable, Config, resolveProfiles, resolveStoredProfiles } from '../src/config.ts'

/** Validate one hand-declared route, with the caller's fields layered onto it. */
const routeWith = (profile: Record<string, unknown>): (() => unknown) =>
  () => Config({
    providers: {
      'acme-gateway': {
        api: 'openai-completions',
        baseURL: 'https://acme.test',
        models: [{ id: 'm' }],
        ...profile,
      },
    },
  })

/** Validate that route with the caller's fields on its single model entry. */
const configWith = (model: Record<string, unknown>): (() => unknown) =>
  routeWith({ models: [{ id: 'm', ...model }] })

describe('reasoning schema boundary', () => {
  it('rejects a level pi-ai does not know at the write that produced it', () => {
    expect(configWith({ reasoningEfforts: { ultra: 'x' } })).toThrow(/"off"/)
    expect(configWith({ reasoningEfforts: { high: 42 } })).toThrow()
  })

  it('keeps false distinguishable from an absent declaration', () => {
    type Materialized = { providers: Record<string, { models?: { reasoningEfforts?: unknown }[] }> }
    const withFalse = configWith({ reasoningEfforts: false })() as Materialized
    expect(withFalse.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBe(false)
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBeUndefined()
  })

  it('rejects a thinking format outside the offered set', () => {
    expect(configWith({ compat: { thinkingFormat: 'quantum' } })).toThrow(/expected/)
  })
})

describe('modality schema boundary', () => {
  it('rejects a modality pi-ai does not know, at either level', () => {
    expect(configWith({ input: ['audio'] })).toThrow(/expected/)
    expect(routeWith({ defaultInput: ['text', 'audio'] })).toThrow(/expected/)
  })

  it('refuses a route whose models could accept nothing', () => {
    // The pair the settings seam runs: the schema accepts the empty list as
    // well-typed, and the namespace validator is what refuses it. Asserting
    // only the schema would report this route as writable.
    expect(routeWith({ defaultInput: [] })).not.toThrow()
    expect(() => { assertServiceable(routeWith({ defaultInput: [] })() as Config, { providers: {} }) })
      .toThrow(/defaultInput must name at least one modality/)
  })

  type Materialized = {
    providers: Record<string, { defaultInput?: unknown; models?: { input?: unknown }[] }>
  }

  it('materializes an absent entry list as empty and an absent route list as text', () => {
    // The empty-list inheritance rule exists because of exactly this: an entry
    // that declares nothing reaches resolution as `[]`, not as `undefined`.
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.input).toEqual([])
    expect(absent.providers['acme-gateway']?.defaultInput).toEqual(['text'])
  })
})

describe('request image policy bounds', () => {
  it.each([
    ['requestImagePixelBudget', 0, /requestImagePixelBudget must be a positive safe integer/],
    ['requestImagePixelBudget', Number.MAX_SAFE_INTEGER + 1, /requestImagePixelBudget must be a positive safe integer/],
    ['requestImageMaxBytes', 0, /requestImageMaxBytes must be a positive safe integer/],
    ['requestImageMaxBytes', 1.5, /requestImageMaxBytes must be a positive safe integer/],
  ] as const)('rejects %s=%s at service resolution', (field, value, message) => {
    const programmatic = {
      providers: {
        'acme-gateway': {
          api: 'openai-completions',
          baseURL: 'https://acme.test',
          models: [{ id: 'm' }],
          [field]: value,
        },
      },
    } as unknown as Config
    expect(() => {
      assertServiceable(programmatic, { providers: {} })
    }).toThrow(message)
  })
})

/** A route override for a model no catalog describes: schema-valid, never serviceable. */
const stale = { modelOverrides: { 'no-such-model': { name: 'ghost' } } }

describe('write serviceability', () => {
  it('judges only the routes a write adds or changes', () => {
    const previous: Config = { providers: { deepseek: {}, anthropic: stale } }
    expect(() => { assertServiceable({ providers: { deepseek: { displayName: 'DeepSeek' }, anthropic: stale } }, previous) })
      .not.toThrow()
    expect(() => { assertServiceable({ providers: { anthropic: { ...stale, displayName: 'A' } } }, previous) })
      .toThrow(/provider "anthropic" modelOverrides names "no-such-model"/)
    expect(() => { assertServiceable({ providers: { openai: stale } }, {}) })
      .toThrow(/provider "openai" modelOverrides names "no-such-model"/)
    expect(() => { assertServiceable({}, previous) }).not.toThrow()
  })
})

describe('stored profile resolution', () => {
  it('leaves out a stored route that cannot be served and resolves the others', () => {
    const { profiles, unserviceable } = resolveStoredProfiles({ deepseek: {}, anthropic: stale, openai: {} }, new Map())
    expect([...profiles.keys()]).toEqual(['deepseek', 'openai'])
    expect([...unserviceable]).toEqual([
      ['anthropic', 'llm-pi-ai: provider "anthropic" modelOverrides names "no-such-model", which the installed catalog does not describe'],
    ])
  })

  it('keeps a failed route on the profile it last resolved to', () => {
    const previous = resolveProfiles({ anthropic: { displayName: 'Before' } })
    const { profiles, unserviceable } = resolveStoredProfiles({ anthropic: { displayName: 'After', ...stale } }, previous)
    expect(profiles.get('anthropic')).toBe(previous.get('anthropic'))
    expect([...unserviceable.keys()]).toEqual(['anthropic'])
  })

  it('resolves an absent provider dict to no routes', () => {
    expect(resolveStoredProfiles(undefined, new Map())).toEqual({ profiles: new Map(), unserviceable: new Map() })
  })
})
