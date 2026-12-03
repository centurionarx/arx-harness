// Experiment for PR "experiment: HMR first config event on macOS" (not for merge).
// Measures whether the first write after a watcher reports ready is observed,
// mirroring `registerConfig()` in vendor/hmr/src/index.ts (chokidar, depth 0,
// ignoreInitial false, await 'ready', then write the exact file), and the same
// sequence on a raw `fs.watch` directory watcher.
import { mkdtempSync, rmSync, writeFileSync, watch as fsWatch, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { watch as chokidarWatch } from '../../vendor/hmr/node_modules/chokidar/esm/index.js'

const { values } = parseArgs({
  options: {
    label: { type: 'string', default: 'run' },
    mode: { type: 'string', default: 'chokidar' },
    minutes: { type: 'string', default: '3' },
    concurrency: { type: 'string', default: '1' },
    'delay-ms': { type: 'string', default: '0' },
    'timeout-ms': { type: 'string', default: '10000' },
    out: { type: 'string', default: 'hmr-probe.jsonl' },
  },
})
const mode = values.mode
const deadline = Date.now() + Number(values.minutes) * 60_000
const concurrency = Number(values.concurrency)
const delayMs = Number(values['delay-ms'])
const timeoutMs = Number(values['timeout-ms'])
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function waitFor(predicate, ms) {
  return new Promise((resolve) => {
    const started = performance.now()
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(performance.now() - started) }
      else if (performance.now() - started >= ms) { clearInterval(timer); resolve(null) }
    }, 2)
  })
}

async function once() {
  const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-probe-'))
  const filename = join(dir, 'plugins.yml')
  const events = []
  const t = { start: performance.now() }
  let close
  if (mode === 'chokidar' || mode === 'chokidar-poll') {
    const watcher = chokidarWatch(dir, { depth: 0, ignoreInitial: false, usePolling: mode === 'chokidar-poll' })
    const onEvent = kind => path => { if (path === filename) events.push({ kind, at: performance.now() }) }
    watcher.on('add', onEvent('add')).on('change', onEvent('change')).on('unlink', onEvent('unlink'))
    await new Promise((resolve, reject) => { watcher.once('ready', resolve); watcher.once('error', reject) })
    close = () => watcher.close()
  } else {
    const watcher = fsWatch(dir, (kind, name) => { if (name === 'plugins.yml') events.push({ kind, at: performance.now() }) })
    close = async () => watcher.close()
  }
  t.ready = performance.now()
  if (delayMs > 0) await sleep(delayMs)
  t.write = performance.now()
  writeFileSync(filename, 'one', { flag: 'wx' })
  const first = await waitFor(() => events.length > 0, timeoutMs)
  let secondWrite = null
  if (first === null) {
    // Did the watcher become live later? A second write tells a dropped first
    // event apart from a watcher that never delivers anything.
    writeFileSync(filename, 'two')
    secondWrite = await waitFor(() => events.length > 0, timeoutMs)
  }
  await close()
  rmSync(dir, { recursive: true, force: true })
  return {
    label: values.label, mode, delayMs, concurrency,
    readyMs: +(t.ready - t.start).toFixed(2),
    firstEventMs: first === null ? null : +first.toFixed(2),
    lost: first === null,
    secondWriteMs: secondWrite === null ? null : +secondWrite.toFixed(2),
    firstKind: events[0]?.kind ?? null,
  }
}

const results = []
async function worker() {
  while (Date.now() < deadline) {
    const r = await once()
    results.push(r)
    appendFileSync(values.out, JSON.stringify(r) + '\n')
  }
}
await Promise.all(Array.from({ length: concurrency }, worker))
const lost = results.filter(r => r.lost)
const lat = results.filter(r => !r.lost).map(r => r.firstEventMs).sort((a, b) => a - b)
const pct = p => lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : null
const summary = {
  label: values.label, mode, delayMs, concurrency,
  iterations: results.length, lost: lost.length,
  lostRate: results.length ? +(lost.length / results.length).toFixed(4) : null,
  lostThenSecondSeen: lost.filter(r => r.secondWriteMs !== null).length,
  latencyMs: { p50: pct(0.5), p90: pct(0.9), p99: pct(0.99), max: lat.at(-1) ?? null },
}
console.log(JSON.stringify(summary))
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '```json\n' + JSON.stringify(summary, null, 2) + '\n```\n')
