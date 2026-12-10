import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@arx-ai/cordis'
import Loader from '@arx-ai/cordis-plugin-loader'
import Include from '@arx-ai/cordis-plugin-include'
import { createUserMessage } from '@arx-ai/arx-llm'
import TokenMeter from '@arx-ai/arx-token-meter'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Boot the token meter from one YAML config body through the real Loader. */
async function load(lines: readonly string[]): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'arx-token-meter-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, ["- name: '@arx-ai/arx-token-meter'", ...lines, ''].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (specifier === '@arx-ai/arx-token-meter') return TokenMeter
      throw new Error(`unexpected Loader import: ${specifier}`)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await ctx.loader.await()
  return ctx
}

/** One user message carrying a single image of the given intrinsic size. */
function imageMessage(width: number, height: number): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{
      type: 'image',
      attachment: {
        attachmentId: `sha256:${'d'.repeat(64)}` as never,
        mediaType: 'image/jpeg',
        bytes: 10,
        width,
        height,
      },
    }],
    source: { kind: 'user' },
  })
}

describe('token-meter real Loader composition', () => {
  it('fills schema defaults for an entry without config', async () => {
    const ctx = await load([])
    // 56 * 56 patches capped at 1568 + block and role overhead.
    expect(ctx.tokenMeter.estimateMessage(imageMessage(1568, 1568))).toBe(1568 + 4 + 4)
  })

  it('applies YAML image pricing to message estimates', async () => {
    const ctx = await load([
      '  config:',
      '    imagePatchPixels: 16',
      '    imageMaxTokens: 40',
    ])
    // 2 * 3 patches + block and role overhead.
    expect(ctx.tokenMeter.estimateMessage(imageMessage(32, 48))).toBe(6 + 4 + 4)
    expect(ctx.tokenMeter.estimateMessage(imageMessage(4000, 3000))).toBe(40 + 4 + 4)
  })
})
