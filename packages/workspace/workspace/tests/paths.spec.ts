import { describe, expect, it } from 'vitest'
import { posix, win32 } from 'node:path'
import { isFullyQualifiedPath } from '../src/paths.ts'

describe('isFullyQualifiedPath', () => {
  it('accepts only POSIX paths anchored at the root', () => {
    expect(isFullyQualifiedPath('/', posix)).toBe(true)
    expect(isFullyQualifiedPath('/home/work', posix)).toBe(true)
    expect(isFullyQualifiedPath('work', posix)).toBe(false)
    expect(isFullyQualifiedPath('./work', posix)).toBe(false)
    expect(isFullyQualifiedPath('', posix)).toBe(false)
  })

  it('accepts Windows drive-rooted and UNC paths only', () => {
    expect(isFullyQualifiedPath('C:\\', win32)).toBe(true)
    expect(isFullyQualifiedPath('C:\\work', win32)).toBe(true)
    expect(isFullyQualifiedPath('c:/work', win32)).toBe(true)
    expect(isFullyQualifiedPath('\\\\server\\share\\work', win32)).toBe(true)
    expect(isFullyQualifiedPath('//server/share', win32)).toBe(true)
    expect(isFullyQualifiedPath('\\\\?\\C:\\work', win32)).toBe(true)
    // Each of these resolves against a process-wide current drive or directory.
    expect(isFullyQualifiedPath('C:work', win32)).toBe(false)
    expect(isFullyQualifiedPath('C:', win32)).toBe(false)
    expect(isFullyQualifiedPath('\\work', win32)).toBe(false)
    expect(isFullyQualifiedPath('/work', win32)).toBe(false)
    expect(isFullyQualifiedPath('work', win32)).toBe(false)
    expect(isFullyQualifiedPath('', win32)).toBe(false)
  })
})
