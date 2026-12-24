/** The systemd host against a recording `systemctl` and plain files in place of the control groups, and its polkit rule. */
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { workspaceVolumeName } from '@arx-ai/arx-project-storage'
import { systemdHost } from '../src/systemd-host.ts'

const volume = workspaceVolumeName({ userId: 'u', projectId: 'p', workspaceId: 'w' } as Parameters<typeof workspaceVolumeName>[0])
let root: string
let group: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'arx-systemd-host-'))
  group = join(root, 'slice', `arx-worker@${volume}.service`)
  await mkdir(group, { recursive: true })
  await writeFile(join(root, 'systemctl'), `#!/bin/sh\necho "$@" >> '${root}/log'\n[ ! -e '${root}/hang' ] || exec sleep 60\n[ ! -e '${root}/fail' ]\n`)
  await chmod(join(root, 'systemctl'), 0o755)
  vi.stubEnv('PATH', root + delimiter + String(process.env.PATH))
})
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })

const host = (commandTimeoutMs = 10_000) =>
  systemdHost({ commandTimeoutMs, socketDirectory: '/run/arx-worker', controlGroup: join(root, 'slice') })
const calls = async () => (await readFile(join(root, 'log'), 'utf8')).trim().split('\n')

// systemd exists on Linux only, and Windows cannot run the recording script.
describe.skipIf(process.platform === 'win32')('systemd worker host', () => {
  it('starts the socket of the volume and returns its path', async () => {
    expect(await host().start(volume)).toBe(`/run/arx-worker/${volume}.sock`)
    expect(await calls()).toEqual([`--no-ask-password start arx-worker@${volume}.socket`])
  })

  it('confirms a stop only when the control group is gone or empty', async () => {
    await writeFile(join(group, 'cgroup.events'), 'populated 1\nfrozen 0\n')
    await expect(host().stop(volume)).rejects.toThrow('worker processes remain after the stop')
    await writeFile(join(group, 'cgroup.events'), 'populated 0\nfrozen 0\n')
    await host().stop(volume)
    await rm(join(group, 'cgroup.events'))
    await host().stop(volume)
    expect(new Set(await calls())).toEqual(new Set([`--no-ask-password stop arx-worker@${volume}.socket arx-worker@${volume}.service`]))
    // Any other read error leaves the state unknown.
    await mkdir(join(group, 'cgroup.events'))
    await expect(host().stop(volume)).rejects.toThrow('EISDIR')
  })

  it('stops every instance and checks the whole slice', async () => {
    await writeFile(join(root, 'slice', 'cgroup.events'), 'populated 1\n')
    await expect(host().stopAll()).rejects.toThrow('worker processes remain after the stop')
    expect(await calls()).toEqual(['--no-ask-password stop arx-worker@*.socket arx-worker@*.service'])
  })

  it('rejects when systemctl fails or does not finish', async () => {
    await writeFile(join(root, 'hang'), '')
    await expect(host(100).start(volume)).rejects.toThrow()
    await rm(join(root, 'hang'))
    await writeFile(join(root, 'fail'), '')
    await expect(host().start(volume)).rejects.toThrow()
    await expect(host().stop(volume)).rejects.toThrow()
  })
})

describe.skipIf(process.platform === 'win32')('worker unit', () => {
  it('names the reason when the user of the worker can read its program file', async () => {
    const unit = await readFile(new URL('../systemd/arx-worker@.service', import.meta.url), 'utf8')
    const program = join(root, 'worker-node')
    const check = /^ExecStartPre=\/bin\/sh -c '(.*)'$/m.exec(unit)![1]!.replaceAll('\\"', '"').replaceAll('/opt/arx/node/libexec/worker-node', program)
    expect(spawnSync('/bin/sh', ['-c', check], { encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' })
    await writeFile(program, '')
    expect(spawnSync('/bin/sh', ['-c', check], { encoding: 'utf8' }))
      .toMatchObject({ status: 1, stderr: `${program} must not be readable: set its mode to 0711\n` })
  })
})

describe('polkit rule', () => {
  it('lets the supervisor start and stop worker instances and nothing else', async () => {
    type Rule = (action: { id: string; lookup: (key: string) => string }, subject: { user: string }) => string | undefined
    const rules: Rule[] = []
    runInNewContext(await readFile(new URL('../systemd/50-arx-supervisor.rules', import.meta.url), 'utf8'),
      { polkit: { addRule: (rule: Rule) => { rules.push(rule) }, Result: { YES: 'yes' } } })
    const decide = (unit: string, verb = 'start', user = 'arx-supervisor', id = 'org.freedesktop.systemd1.manage-units') =>
      rules.map(rule => rule({ id, lookup: key => ({ unit, verb })[key] ?? '' }, { user }))
    const service = `arx-worker@${volume}.service`
    for (const [unit, verb] of [[service, 'stop'], [`arx-worker@${volume}.socket`, 'start']] as const) expect(decide(unit, verb)).toEqual(['yes'])
    for (const refused of [decide('ssh.service'), decide('arx-supervisor.service'), decide(`arx-worker@${volume}.service.d`),
      decide(`x-${service}`), decide(service, 'restart'), decide(service, 'start', 'arx-control'),
      decide(service, 'start', 'arx-supervisor', 'org.freedesktop.systemd1.manage-unit-files')]) expect(refused).toEqual([undefined])
  })
})
