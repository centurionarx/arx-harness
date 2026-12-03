// EXPERIMENT ONLY (branch experiment/hmr-config-poll, not for merge): measures the
// real vendored `registerConfig()` when the first write follows its resolution.
// Inert unless HMR_PROBE_SECONDS is set. HMR_PROBE_INTERVAL sets
// configPollInterval; a huge value leaves only the native watcher.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@arx-ai/cordis'
import Hmr from '@arx-ai/cordis-plugin-hmr'
import Loader from '@arx-ai/cordis-plugin-loader'
import Timer from '@arx-ai/cordis-plugin-timer'
import { describe, it } from 'vitest'

const seconds = Number(process.env.HMR_PROBE_SECONDS ?? 0)
const interval = Number(process.env.HMR_PROBE_INTERVAL ?? 500)
const concurrency = Number(process.env.HMR_PROBE_CONCURRENCY ?? 1)
const label = process.env.HMR_PROBE_LABEL ?? 'probe'
const out = process.env.HMR_PROBE_OUT ?? 'hmr-probe.jsonl'
const mode = process.env.HMR_PROBE_MODE ?? 'events'
const nativePolling = process.env.HMR_PROBE_NATIVE_POLLING === '1'

async function boot(dir: string): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(dir).href + '/'
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0, configPollInterval: interval, ...nativePolling ? { usePolling: true } : {} })
  return ctx
}

function waitFor(test: () => boolean, ms: number): Promise<number | null> {
  return new Promise((resolve) => {
    const started = performance.now()
    const timer = setInterval(() => {
      if (test()) { clearInterval(timer); resolve(performance.now() - started) }
      else if (performance.now() - started >= ms) { clearInterval(timer); resolve(null) }
    }, 2)
  })
}

describe.runIf(seconds > 0)('experiment: real registerConfig first event', () => {
  it('first write after resolution', { timeout: (seconds + 120) * 1000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'arx-hmr-real-probe-'))
    const ctx = await boot(root)
    const deadline = Date.now() + seconds * 1000
    const results: { lost: boolean; ms: number | null }[] = []
    let n = 0
    async function worker() {
      while (Date.now() < deadline) {
        const dir = join(root, `case-${n += 1}`)
        mkdirSync(dir)
        const filename = join(dir, 'cordis.patch.yml')
        const seen: string[] = []
        const dispose = await ctx.hmr.registerConfig(filename, () => {
          try { seen.push(readFileSync(filename, 'utf8')) } catch { seen.push('missing') }
        })
        writeFileSync(filename, 'one', { flag: 'wx' })
        const ms = await waitFor(() => seen.includes('one'), 3_000)
        results.push({ lost: ms === null, ms })
        await dispose()
        rmSync(dir, { recursive: true, force: true })
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker))
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
    const lat = results.filter(r => !r.lost).map(r => r.ms!).sort((a, b) => a - b)
    const pct = (p: number) => lat.length ? +lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]!.toFixed(1) : null
    const summary = { label, interval, nativePolling, concurrency, iterations: results.length, lost: results.filter(r => r.lost).length,
      latencyMs: { p50: pct(0.5), p90: pct(0.9), p99: pct(0.99), max: lat.length ? +lat.at(-1)!.toFixed(1) : null } }
    console.log('HMR_PROBE ' + JSON.stringify(summary))
    appendFileSync(out, JSON.stringify(summary) + '\n')
  })

  it('idle CPU', { timeout: (seconds + 120) * 1000 }, async () => {
    if (mode !== 'cpu') return
    const configs = Number(process.env.HMR_PROBE_CONFIGS ?? 1)
    const scenario = process.env.HMR_PROBE_SCENARIO ?? 'flat'
    const root = mkdtempSync(join(tmpdir(), 'arx-hmr-real-cpu-'))
    const ctx = await boot(root)
    for (let i = 0; i < configs; i += 1) {
      const base = join(root, `profile-${i}`)
      mkdirSync(base)
      for (let d = 0; d < 30; d += 1) {
        if (scenario === 'flat') writeFileSync(join(base, `f-${d}.txt`), 'x')
        else {
          mkdirSync(join(base, `dir-${d}`))
          for (let e = 0; e < 30; e += 1) writeFileSync(join(base, `dir-${d}`, `f-${e}.txt`), 'x')
        }
      }
      const filename = scenario === 'flat' ? join(base, 'cordis.patch.yml') : join(base, 'missing', 'cordis.patch.yml')
      if (scenario === 'flat') writeFileSync(filename, '- id: x\n')
      await ctx.hmr.registerConfig(filename, () => {})
    }
    const cpu0 = process.cpuUsage()
    const t0 = performance.now()
    await new Promise(resolve => setTimeout(resolve, seconds * 1000))
    const cpu = process.cpuUsage(cpu0)
    const summary = { label, interval, configs, scenario, seconds,
      cpuPercentOfOneCore: +(((cpu.user + cpu.system) / 1000) / (performance.now() - t0) * 100).toFixed(3) }
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
    console.log('HMR_PROBE ' + JSON.stringify(summary))
    appendFileSync(out, JSON.stringify(summary) + '\n')
  })
})
