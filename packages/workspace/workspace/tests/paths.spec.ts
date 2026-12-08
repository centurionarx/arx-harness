import { describe, expect, it } from 'vitest'
import { posix, win32 } from 'node:path'
import { defaultWorkspaceTitle, isFullyQualifiedPath } from '../src/paths.ts'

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
    expect(isFullyQualifiedPath('\\\\.\\C:\\work', win32)).toBe(true)
    expect(isFullyQualifiedPath('//?/C:/work', win32)).toBe(true)
    // A bare UNC prefix passes this test; realpath then rejects it as missing.
    expect(isFullyQualifiedPath('\\\\', win32)).toBe(true)
    // Each of these resolves against a process-wide current drive or directory.
    expect(isFullyQualifiedPath('C:work', win32)).toBe(false)
    expect(isFullyQualifiedPath('C:', win32)).toBe(false)
    expect(isFullyQualifiedPath('\\work', win32)).toBe(false)
    expect(isFullyQualifiedPath('/work', win32)).toBe(false)
    expect(isFullyQualifiedPath('work', win32)).toBe(false)
    expect(isFullyQualifiedPath('', win32)).toBe(false)
  })

  it('titles a path by its last segment, or a root by the whole path', () => {
    expect(defaultWorkspaceTitle('/home/work', posix)).toBe('work')
    expect(defaultWorkspaceTitle('/', posix)).toBe('/')
    expect(defaultWorkspaceTitle('C:\\work', win32)).toBe('work')
    expect(defaultWorkspaceTitle('C:\\', win32)).toBe('C:\\')
    // A UNC root's last segment is its share name.
    expect(defaultWorkspaceTitle('\\\\server\\share\\', win32)).toBe('share')
  })
})
