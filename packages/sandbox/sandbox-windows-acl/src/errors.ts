/**
 * Fail-closed Win32 error type. Every backend API failure raises this with the
 * API name and the exact Win32 code; the original POC silently ignored every
 * failed call and would run children UNRESTRICTED (fail-open) — that is the
 * failure mode this class exists to prevent.
 * @module @arx-ai/arx-sandbox-windows-acl/errors
 */

export class Win32Error extends Error {
  /** The failing Win32 API name, e.g. `CreateRestrictedToken`. */
  readonly api: string
  /** The Win32 error code (`GetLastError` for BOOL APIs, the HRESULT-style return for ACL APIs). */
  readonly win32Code: number

  /**
   * @param api - the failing Win32 API name.
   * @param win32Code - the Win32 error code.
   * @param detail - context appended to the default message.
   * @param explain - builds the complete message from the default one, for an error the user can fix.
   */
  constructor(api: string, win32Code: number, detail?: string, explain: (summary: string) => string = summary => summary) {
    super(explain(`${api} failed (Win32 ${win32Code})${detail === undefined ? '' : `: ${detail}`}`))
    this.name = 'Win32Error'
    this.api = api
    this.win32Code = win32Code
  }
}
