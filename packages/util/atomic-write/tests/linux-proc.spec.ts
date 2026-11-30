import { describe, expect, it } from 'vitest'
import { NO_LINUX_IDENTITY, parseStat, procBelongsTo, processEnded, sharesLinuxProcessSpace } from '../src/linux-proc.ts'
import type { LinuxIdentity } from '../src/linux-proc.ts'

/** A stat line whose command name holds spaces and parentheses, as /proc allows. */
function statLine(state: string, start: string): string {
  const afterState = ['1', '1', '1', '0', '-1', '4194304', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', start, '1000']
  return `4242 (node (worker) x) ${state} ${afterState.join(' ')}\n`
}

const local: LinuxIdentity = { bootId: 'boot-a', pidNamespace: 'pid:[1]', timeNamespace: 'time:[1]', start: '100' }

describe('parseStat', () => {
  it('reads the state and the start ticks after a command name with parentheses', () => {
    expect(parseStat(statLine('S', '98765'))).toEqual({ state: 'S', start: '98765' })
  })

  it.each([
    ['a truncated line', '4242 (node) S 1 1'],
    ['a line without fields', '4242 (node)'],
    ['an empty line', ''],
  ])('rejects %s', (_case, line) => {
    expect(parseStat(line)).toBeUndefined()
  })
})

describe('procBelongsTo', () => {
  it('accepts a status whose NSpid lists only this pid', () => {
    expect(procBelongsTo('Name:\tnode\nNSpid:\t4242\nPPid:\t1\n', 4242)).toBe(true)
  })

  it.each([
    ['an ancestor namespace', 'NSpid:\t9000\t4242\n'],
    ['another process', 'NSpid:\t17\n'],
    ['a kernel without NSpid', 'Name:\tnode\n'],
  ])('rejects a status from %s', (_case, status) => {
    expect(procBelongsTo(status, 4242)).toBe(false)
  })
})

describe('sharesLinuxProcessSpace', () => {
  it('accepts the same boot and namespaces', () => {
    expect(sharesLinuxProcessSpace({ ...local, start: '7' }, local)).toBe(true)
  })

  it.each([
    ['an unknown local boot id', { ...local }, { ...local, bootId: null }],
    ['another boot', { ...local, bootId: 'boot-b' }, local],
    ['another PID namespace', { ...local, pidNamespace: 'pid:[2]' }, local],
    ['another time namespace', { ...local, timeNamespace: 'time:[2]' }, local],
    ['an owner without Linux fields', NO_LINUX_IDENTITY, local],
  ])('rejects %s', (_case, owner, here) => {
    expect(sharesLinuxProcessSpace(owner, here)).toBe(false)
  })
})

describe('processEnded', () => {
  it.each([
    ['a zombie', { state: 'Z', start: '100' }, true],
    ['a dead task', { state: 'X', start: '100' }, true],
    ['a later process on the same pid', { state: 'S', start: '200' }, true],
    ['the recorded process', { state: 'R', start: '100' }, false],
  ])('judges %s', (_case, current, ended) => {
    expect(processEnded(current, '100')).toBe(ended)
  })
})
