import { Context } from '@arx-ai/cordis'
import SystemPrompt from '@arx-ai/arx-system-prompt'
import { expect, it } from 'vitest'
import * as toolCordis from '../src/index.ts'

it('places its guidance after a section at 115 that registers later', async () => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  ctx.provide('tools', { register: () => () => {} } as unknown as Context['tools'])
  ctx.provide('dynamicCordisRunner', {} as Context['dynamicCordisRunner'])
  ctx.provide('cordisInspect', { register: () => () => {} } as unknown as Context['cordisInspect'])
  await ctx.plugin(toolCordis)
  ctx.systemPrompt.section({ name: 'tool:workflow', order: 115, text: 'workflow guidance' })

  const names = (await ctx.systemPrompt.assemble()).sections.map(section => section.name)

  expect(names.indexOf('tool:workflow')).toBeGreaterThan(-1)
  expect(names.indexOf('tool:cordis')).toBeGreaterThan(names.indexOf('tool:workflow'))
  await ctx.fiber.dispose()
})
