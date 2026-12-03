// Experiment for PR "experiment: HMR exact config polling on macOS" (not for merge).
// Measures this process's CPU while chokidar watches exact config paths the way
// `registerConfig()` does, idle for a wall-clock window.
//   --scenario flat: each config's parent exists and holds --entries sibling files (depth 0).
//   --scenario missing-parent: the config's parent is missing, so the watch root is an
//     ancestor holding --entries directories of --entries files each (depth 1).
//   --chain-filter: ignore every path that is not on the chain from root to the config.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { watch } from '../../vendor/hmr/node_modules/chokidar/esm/index.js'

const { values } = parseArgs({ options: {
  label: { type: 'string', default: 'cpu' },
  poll: { type: 'boolean', default: false },
  configs: { type: 'string', default: '1' },
  scenario: { type: 'string', default: 'flat' },
  entries: { type: 'string', default: '30' },
  'chain-filter': { type: 'boolean', default: false },
  seconds: { type: 'string', default: '120' },
  out: { type: 'string', default: 'hmr-cpu.jsonl' },
} })
const entries = Number(values.entries)
const root = mkdtempSync(join(tmpdir(), 'arx-hmr-cpu-'))
const watchers = []
for (let i = 0; i < Number(values.configs); i += 1) {
  const base = join(root, `profile-${i}`)
  mkdirSync(base)
  let filename, depth
  if (values.scenario === 'flat') {
    for (let e = 0; e < entries; e += 1) writeFileSync(join(base, `sibling-${e}.txt`), 'x')
    filename = join(base, 'cordis.patch.yml')
    depth = 0
  } else {
    for (let d = 0; d < entries; d += 1) {
      mkdirSync(join(base, `dir-${d}`))
      for (let e = 0; e < entries; e += 1) writeFileSync(join(base, `dir-${d}`, `f-${e}.txt`), 'x')
    }
    filename = join(base, 'missing-profile', 'cordis.patch.yml')
    depth = 1
  }
  const chain = relative(base, filename).split(sep)
  const ignored = values['chain-filter']
    ? (path) => {
        const parts = relative(base, path).split(sep).filter(Boolean)
        return parts.length > 0 && !parts.every((part, index) => chain[index] === part)
      }
    : undefined
  const watcher = watch(base, { depth, ignoreInitial: false, usePolling: values.poll, ignored })
  await new Promise(resolve => watcher.once('ready', resolve))
  watchers.push(watcher)
}
const startCpu = process.cpuUsage()
const startWall = performance.now()
await new Promise(resolve => setTimeout(resolve, Number(values.seconds) * 1000))
const cpu = process.cpuUsage(startCpu)
const wallMs = performance.now() - startWall
await Promise.all(watchers.map(w => w.close()))
rmSync(root, { recursive: true, force: true })
const summary = {
  label: values.label, poll: values.poll, configs: Number(values.configs), scenario: values.scenario,
  entries, chainFilter: values['chain-filter'], seconds: Number(values.seconds),
  cpuPercentOfOneCore: +(((cpu.user + cpu.system) / 1000) / wallMs * 100).toFixed(3),
}
console.log(JSON.stringify(summary))
appendFileSync(values.out, JSON.stringify(summary) + '\n')
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '```json\n' + JSON.stringify(summary) + '\n```\n')
