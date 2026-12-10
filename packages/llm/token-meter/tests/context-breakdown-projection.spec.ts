// contextBreakdown projection: heuristic system/tools/message composition,
// plus the shared estimator's pricing branches.

import { describe, expect, it } from 'vitest'
import { Context } from '@arx-ai/cordis'
import { createMessage, createUserMessage } from '@arx-ai/arx-llm'
import type { ContentBlock, ToolSchema } from '@arx-ai/arx-llm'
import SessionStore from '@arx-ai/arx-session'
import type { Session, SessionEvent } from '@arx-ai/arx-session'
import SessionProjectionRegistry from '@arx-ai/arx-session-projection'
import TokenMeter from '@arx-ai/arx-token-meter'
import type { TokenMeterConfig } from '@arx-ai/arx-token-meter'
import type { ContextBreakdownProjection } from '@arx-ai/arx-token-meter/client'
import { CompactionId } from '@arx-ai/arx-compaction'
import { createContextBreakdownProjectionDefinition } from '../src/breakdown-projection.ts'
import { DEFAULT_IMAGE_PRICING } from '../src/config.ts'
import {
  estimateContent,
  estimateHeader,
  estimateImage,
  estimateMessage,
  estimateSystemTokens,
  estimateToolsTokens,
} from '../src/estimate.ts'

const CONFIG = { provider: 'test', model: 'test-model' }

const TOOLS: ToolSchema[] = [{
  name: 'bash',
  description: 'run a command',
  parameters: { type: 'object', properties: {} },
}]

async function harness(config: TokenMeterConfig = {}): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter, config)
  return { ctx, session: ctx.sessions.create() }
}

const projected = (ctx: Context, session: Session): ContextBreakdownProjection => {
  const value = ctx.sessionProjections.snapshot(session).values.contextBreakdown
  if (value === undefined) throw new Error('contextBreakdown projection is not registered')
  return value
}

function appendUser(session: Session, text: string): number {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' }).seq
}

/**
 * Meter one upcoming replacement the way compaction-basic does: price the
 * replaced span from the measurement service's own nodes and log the
 * shadow-price event directly before the replace.
 */
function appendSummaryMeter(ctx: Context, session: Session, start: number, end: number): void {
  const nodes = ctx.tokenMeter.measure(session).nodes
  const startIdx = nodes.findIndex(node => node.seq === start)
  const endIdx = nodes.findIndex(node => node.seq === end)
  const shadowed = nodes.slice(startIdx, endIdx + 1)
  session.append('compaction/summary', {
    compactionId: CompactionId('context-breakdown-summary'),
    summary: [{ type: 'text', text: 'summary' }],
    shadowedRange: { start, end },
    shadowedSeqs: shadowed.map(node => node.seq),
    shadowedTokenCount: shadowed.reduce((total, node) => total + node.tokens, 0),
    provider: 'mock',
    model: 'mock',
  })
}

describe('contextBreakdown session projection', () => {
  it('serves zeros for an empty log', async () => {
    const { ctx, session } = await harness()
    expect(projected(ctx, session)).toEqual({ systemTokens: 0, toolsTokens: 0, messageTokens: 0 })
  })

  it('prices the newest envelope last-wins and pushes no change for a restated one', async () => {
    const { ctx, session } = await harness()
    session.append('request/header', {
      header: { config: CONFIG, system: 'You are terse.', tools: TOOLS },
      reason: 'initial',
    })
    expect(projected(ctx, session)).toEqual({
      systemTokens: estimateSystemTokens({ config: CONFIG, system: 'You are terse.' }),
      toolsTokens: estimateToolsTokens({ config: CONFIG, tools: TOOLS }),
      messageTokens: 0,
    })

    const changed: string[] = []
    ctx.sessionProjections.onChanged((_session, key) => { changed.push(key) })
    session.append('request/header', {
      header: { config: CONFIG, system: 'You are terse.', tools: TOOLS },
      reason: 'change',
    })
    session.append('todo/write', { todos: [] })
    expect(changed).not.toContain('contextBreakdown')

    // A system-less, tool-less envelope prices back to zero.
    session.append('request/header', { header: { config: CONFIG }, reason: 'change' })
    expect(projected(ctx, session)).toEqual({ systemTokens: 0, toolsTokens: 0, messageTokens: 0 })
  })

  it('sums surface appends and skips an empty-content assistant message', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'abcd')
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      }),
      usage: { inputTokens: 9, outputTokens: 0 },
    }, { surfaceOp: 'append', sourceEventSeqs: [] })
    session.append('step/end', { turn: 1, step: 1 })
    // 'abcd' prices to 9 (1 text + 4 block + 4 role); the usage-only assistant
    // message derives to no transcript entry and adds nothing.
    expect(projected(ctx, session).messageTokens).toBe(9)
  })

  it('shrinks the message figure when a metered replacement compacts the surface', async () => {
    const { ctx, session } = await harness()
    const first = appendUser(session, 'before compaction, a longer message')
    const second = appendUser(session, 'and a second entry')
    const summary = createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'plugin', plugin: 'test' },
    })
    appendSummaryMeter(ctx, session, first, second)
    session.append('user/message', summary, {
      surfaceOp: { op: 'replace', start: first, end: second },
      sourceEventSeqs: [first, second],
    })
    expect(projected(ctx, session).messageTokens).toBe(estimateMessage(summary, DEFAULT_IMAGE_PRICING))
  })

  it('keeps the message figure equal to the service result across appends and a compaction', async () => {
    const { ctx, session } = await harness()
    // The panel's composition rows and `measure()` answer the same question in
    // the same vocabulary; one shared fold is what makes that true.
    const agree = (): number => {
      const messageTokens = projected(ctx, session).messageTokens
      expect(messageTokens).toBe(ctx.tokenMeter.measure(session).surfaceTokens)
      return messageTokens
    }
    session.append('request/header', {
      header: { config: CONFIG, system: 'You are terse.', tools: TOOLS },
      reason: 'initial',
    })
    expect(agree()).toBe(0)

    const question = appendUser(session, 'a first question, long enough to price above zero')
    session.append('step/start', { turn: 1, step: 1 })
    const answer = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'a considered answer' }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      }),
      usage: { inputTokens: 40, outputTokens: 7 },
    }, { surfaceOp: 'append', sourceEventSeqs: [] }).seq
    session.append('step/end', { turn: 1, step: 1 })
    const grown = agree()
    expect(grown).toBeGreaterThan(0)

    appendSummaryMeter(ctx, session, question, answer)
    // The armed shadow price must not move the published figure by itself.
    expect(agree()).toBe(grown)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'plugin', plugin: 'test' },
    }), {
      surfaceOp: { op: 'replace', start: question, end: answer },
      sourceEventSeqs: [question, answer],
    })
    expect(agree()).toBeLessThan(grown)
  })

  it('prices images with the service-configured pricing in the projections and in measure()', async () => {
    const { ctx, session } = await harness({ imagePatchPixels: 32, imageMaxTokens: 50 })
    const attachment = (width: number, height: number) => ({
      attachmentId: `sha256:${'b'.repeat(64)}` as never,
      mediaType: 'image/png' as const,
      bytes: 10,
      width,
      height,
    })
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'abcd' },
        { type: 'image', attachment: attachment(64, 96) },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{
        type: 'tool-result',
        toolCallId: 'c' as never,
        content: [{ type: 'image', attachment: attachment(4000, 3000) }],
      }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // (1 + 4) text + (2 * 3 + 4) image + 4 role; (50 + 4) image + 4 tool-result + 4 role.
    expect(projected(ctx, session).messageTokens).toBe(19 + 62)
    expect(ctx.tokenMeter.measure(session).surfaceTokens).toBe(19 + 62)
  })

  it('stops the projected totals at zero when a shadow price was logged under higher pricing', async () => {
    const { ctx, session } = await harness({ imageMaxTokens: 100 })
    const image = createUserMessage({
      content: [{
        type: 'image',
        attachment: {
          attachmentId: `sha256:${'e'.repeat(64)}` as never,
          mediaType: 'image/png',
          bytes: 10,
          width: 1568,
          height: 1568,
        },
      }],
      source: { kind: 'user' },
    })
    const seq = session.append('user/message', image, { surfaceOp: 'append' }).seq
    // The shadow price an earlier run logged under the default pricing.
    session.append('compaction/summary', {
      compactionId: CompactionId('repriced-summary'),
      summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: estimateMessage(image, DEFAULT_IMAGE_PRICING),
      provider: 'mock',
      model: 'mock',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'plugin', plugin: 'test' },
    }), { surfaceOp: { op: 'replace', start: seq, end: seq }, sourceEventSeqs: [seq] })

    expect(projected(ctx, session).messageTokens).toBe(0)
    const checkpoint = JSON.parse(JSON.stringify(
      ctx.sessionProjections.checkpoint(session),
    )) as ReturnType<typeof ctx.sessionProjections.checkpoint>
    const restored = ctx.sessionProjections.viewCheckpoint(checkpoint)
    expect(restored.contextBreakdown?.messageTokens).toBe(0)
    expect(restored.contextPressure).toEqual({})
    expect((checkpoint['contextPressure']?.val as { surfaceTokens: number }).surfaceTokens).toBe(0)
  })

  it('prices nested and capped images with explicit pricing', () => {
    const pricing = { patchPixels: 28, maxTokens: 1568 }
    const ref = (width: number, height: number) => ({
      attachmentId: `sha256:${'c'.repeat(64)}` as never,
      mediaType: 'image/png' as const,
      bytes: 10,
      width,
      height,
    })
    expect(estimateImage(ref(1, 1), pricing)).toBe(1)
    expect(estimateImage(ref(28, 29), pricing)).toBe(2)
    expect(estimateImage(ref(1568, 1568), pricing)).toBe(1568)
    expect(estimateContent([{
      type: 'tool-result',
      toolCallId: 'c' as never,
      content: [{ type: 'image', attachment: ref(56, 56) }],
    }], pricing)).toBe(4 + 4 + 4)
  })

  it('folds a replacement without a claim at zero and fails on a mismatched claim', () => {
    const definition = createContextBreakdownProjectionDefinition(DEFAULT_IMAGE_PRICING)
    const replace = (start: number, end: number): SessionEvent => ({
      type: 'user/message',
      seq: 9,
      time: 0,
      data: createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }),
      surfaceOp: { op: 'replace', start, end },
      sourceEventSeqs: [start, end],
    } as unknown as SessionEvent)
    const append = (seq: number): SessionEvent => ({
      type: 'user/message',
      seq,
      time: 0,
      data: createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    } as unknown as SessionEvent)
    const meter = (start: number, end: number, seq: number): SessionEvent => ({
      type: 'compaction/prune',
      seq,
      time: 0,
      data: { shadowedRange: { start, end }, shadowedSeqs: [start, end], shadowedTokenCount: 5 },
    } as unknown as SessionEvent)
    let state = definition.init({} as never, 0)
    state = definition.apply(state, append(1))
    state = definition.apply(state, append(3))
    // No metering event: the replacement contributes zero instead of throwing.
    expect(definition.wire.view(definition.apply(state, replace(1, 3))).messageTokens)
      .toBe(definition.wire.view(state).messageTokens)
    // An adjacent claim for another range contradicts the replacement.
    const mismatched = definition.apply(state, meter(1, 1, 8))
    expect(() => definition.apply(mismatched, replace(1, 3))).toThrow('no adjacent shadow price')
    // A claim expires after one intervening event, so replacement delta is zero.
    let expired = definition.apply(state, meter(1, 3, 8))
    expired = definition.apply(expired, { type: 'todo/write', seq: 9, time: 0, data: { todos: [] } } as unknown as SessionEvent)
    expect(definition.wire.view(definition.apply(expired, replace(1, 3))).messageTokens)
      .toBe(definition.wire.view(state).messageTokens)
    // The armed claim prices exactly the next event's matching replacement.
    const armed = definition.apply(state, meter(1, 3, 8))
    expect(definition.wire.view(definition.apply(armed, replace(1, 3))).messageTokens)
      .toBe(definition.wire.view(state).messageTokens - 5 + estimateMessage(
        createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }),
        DEFAULT_IMAGE_PRICING,
      ))
  })

  it('keeps the persisted checkpoint O(1) as the surface grows and compacts', async () => {
    const { ctx, session } = await harness()
    const first = appendUser(session, 'the first of many messages')
    for (let index = 0; index < 24; index += 1) appendUser(session, `message number ${index} with some text`)
    const last = appendUser(session, 'the last message before compaction')
    const stateKeys = (): string[] => {
      const row = ctx.sessionProjections.checkpoint(session)['contextBreakdown']
      if (row === undefined) throw new Error('contextBreakdown checkpoint row is missing')
      return Object.keys(row.val as Record<string, unknown>).sort()
    }
    // Growth adds no per-node bookkeeping to the durable state.
    expect(stateKeys()).toEqual(['messageTokens', 'systemTokens', 'toolsTokens'])
    const shadowed = session.surface.nodes.slice(
      session.surface.nodes.indexOf(first),
      session.surface.nodes.indexOf(last) + 1,
    )
    appendSummaryMeter(ctx, session, first, last)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'plugin', plugin: 'test' },
    }), {
      surfaceOp: { op: 'replace', start: first, end: last },
      sourceEventSeqs: [...shadowed],
    })
    expect(stateKeys()).toEqual(['messageTokens', 'systemTokens', 'toolsTokens'])
    expect(projected(ctx, session).messageTokens)
      .toBe(ctx.tokenMeter.measure(session).surfaceTokens)
  })

  it('restores from a JSON checkpoint and unregisters with the token-meter fiber', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const meterFiber = await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create()
    session.append('request/header', {
      header: { config: CONFIG, system: 'You are terse.' },
      reason: 'initial',
    })
    appendUser(session, 'abcd')
    const checkpoint = JSON.parse(JSON.stringify(
      ctx.sessionProjections.checkpoint(session),
    )) as ReturnType<typeof ctx.sessionProjections.checkpoint>

    await meterFiber.dispose()
    expect(ctx.sessionProjections.snapshot(session).values).not.toHaveProperty('contextBreakdown')

    await ctx.plugin(TokenMeter)
    expect(ctx.sessionProjections.viewCheckpoint(checkpoint).contextBreakdown).toEqual({
      systemTokens: estimateSystemTokens({ config: CONFIG, system: 'You are terse.' }),
      toolsTokens: 0,
      messageTokens: 9,
    })
  })
})

describe('shared estimator', () => {
  it('prices every content-block shape under the fixed heuristic', () => {
    expect(estimateContent([{ type: 'text', text: 'abcd' }], DEFAULT_IMAGE_PRICING)).toBe(5)
    expect(estimateContent([{ type: 'reasoning', text: 'abcdefgh' }] as ContentBlock[], DEFAULT_IMAGE_PRICING)).toBe(6)
    expect(estimateContent([{ type: 'tool-call', id: 'c' as never, name: 'bash', arguments: '{"a":1}' }], DEFAULT_IMAGE_PRICING)).toBe(7)
    expect(estimateContent([{
      type: 'tool-result', toolCallId: 'c' as never,
      content: [{ type: 'text', text: 'abcd' }],
    }], DEFAULT_IMAGE_PRICING)).toBe(9)
    const unknown = { type: 'mystery', payload: 'abc' } as unknown as ContentBlock
    expect(estimateContent([unknown], DEFAULT_IMAGE_PRICING)).toBe(4 + Math.ceil(JSON.stringify(unknown).length / 4))
  })

  it('prices envelope parts independently and absent parts to zero', () => {
    expect(estimateSystemTokens(undefined)).toBe(0)
    expect(estimateSystemTokens({ config: CONFIG })).toBe(0)
    expect(estimateSystemTokens({ config: CONFIG, system: 'abcdefgh' })).toBe(6)
    expect(estimateToolsTokens(undefined)).toBe(0)
    expect(estimateToolsTokens({ config: CONFIG, tools: [] })).toBe(0)
    expect(estimateToolsTokens({ config: CONFIG, tools: TOOLS }))
      .toBe(Math.ceil(JSON.stringify(TOOLS).length / 4) + 4)
    expect(estimateHeader(undefined)).toBe(0)
    expect(estimateHeader({ config: CONFIG, system: 'abcdefgh', tools: TOOLS }))
      .toBe(6 + Math.ceil(JSON.stringify(TOOLS).length / 4) + 4)
  })
})
