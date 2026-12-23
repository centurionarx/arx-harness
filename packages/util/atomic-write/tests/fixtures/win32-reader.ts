/**
 * Windows fixture for the publication-retry tests: holds a file open for
 * reading without delete sharing, as a scanner or indexer does, so a rename
 * over it fails with a sharing violation until the handle closes.
 */
import { toNamespacedPath } from 'node:path'

/**
 * Open `path` for reading and deny other handles delete access.
 * @param path - existing file.
 * @returns a function that closes the handle; later calls do nothing.
 */
export async function holdAgainstRename(path: string): Promise<() => void> {
  const koffi = (await import('koffi')).default
  const kernel = koffi.load('kernel32.dll')
  const open = kernel.func('void * __stdcall CreateFileW(const char16_t *path, uint32_t access, uint32_t sharing, void *attributes, uint32_t creation, uint32_t flags, void *template)') as (path: string, access: number, sharing: number, attributes: null, creation: number, flags: number, template: null) => bigint
  const close = kernel.func('int __stdcall CloseHandle(void *handle)') as (handle: bigint) => number
  // GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL.
  let handle: bigint | undefined = open(toNamespacedPath(path), 0x80000000, 3, null, 3, 0x80, null)
  if (handle === 0xffffffffffffffffn) throw new Error('win32-reader: cannot open ' + path)
  return () => {
    if (handle === undefined) return
    const closing = handle
    handle = undefined
    if (close(closing) !== 1) throw new Error('win32-reader: cannot close ' + path)
  }
}
