import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { afterEach, describe, expect, it } from 'vitest'

/** Published-entry smoke: run `lib/bin.js` under plain Node. It skips before build. */

const bin = fileURLToPath(new URL('../lib/bin.js', import.meta.url))

// The row reads stdin and keeps boot pending until stdin ends. Only disposal clears its timer, so
// the process cannot exit without the EOF handler.
const SLOW_ROW = `
export const name = 'slow-row'
export async function apply(ctx) {
  ctx.effect(() => { const timer = setInterval(() => {}, 1000); return () => clearInterval(timer) })
  process.stdin.resume()
  while (!process.stdin.readableEnded) await new Promise(resolve => setTimeout(resolve, 10))
}
`

let dir: string | undefined

afterEach(async () => {
  // Windows can briefly retain released handles after exit; retry removal.
  if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  dir = undefined
})

describe.skipIf(!existsSync(bin))('arx-jsonrpc-agent BUILT bin (node lib/bin.js, no tsx)', () => {
  it('exits when stdin ends before the tree settles', async () => {
    dir = await mkdtemp(join(tmpdir(), 'jsonrpc-built-bin-'))
    await writeFile(join(dir, 'slow-row.mjs'), SLOW_ROW)
    await writeFile(join(dir, 'cordis.yml'), "- id: slow-row\n  name: './slow-row.mjs'\n")
    const { exitCode, timedOut, stderr } = await execa(process.execPath, [bin, './cordis.yml'], {
      cwd: dir,
      env: { ARX_CORDIS_CONFIG: '' },
      input: '',
      reject: false,
      timeout: 20_000,
    })
    expect({ exitCode, timedOut }, stderr).toEqual({ exitCode: 0, timedOut: false })
  }, 30_000)
})
