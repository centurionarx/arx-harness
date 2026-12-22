/** Browser half of the per-launch access credential: what each local request carries. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACCESS_HEADER, ACCESS_SUBPROTOCOL } from '../src/api-path.ts'
import { launchAccessFetch, launchAccessProtocols } from '../src/client/launch-access.ts'

afterEach(() => { vi.unstubAllGlobals() })

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetch = vi.fn(async () => new Response())
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('launch access transport', () => {
  it('leaves requests unchanged while the browser holds no key', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null })
    const fetch = stubFetch()
    const url = new URL('http://127.0.0.1:3080/api/session.list')
    const init = { method: 'POST' }
    await launchAccessFetch(url, init)
    expect(fetch).toHaveBeenCalledWith(url, init)
    expect(launchAccessProtocols()).toEqual([])
  })

  it('sends the key stored most recently, keeping the caller headers', async () => {
    let stored = 'first'
    vi.stubGlobal('localStorage', { getItem: () => stored })
    const fetch = stubFetch()
    const send = async (): Promise<Headers> => {
      await launchAccessFetch(new URL('http://127.0.0.1:3080/api/x'), { headers: { 'content-type': 'application/json' } })
      return new Headers((fetch.mock.lastCall?.[1] as RequestInit).headers)
    }
    expect((await send()).get(ACCESS_HEADER)).toBe('first')
    stored = 'second'
    const headers = await send()
    expect(headers.get(ACCESS_HEADER)).toBe('second')
    expect(headers.get('content-type')).toBe('application/json')
    expect(launchAccessProtocols()).toEqual([ACCESS_SUBPROTOCOL, 'second'])
  })

  it('sends no key when the browser blocks site storage', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new DOMException('denied', 'SecurityError') } })
    expect(launchAccessProtocols()).toEqual([])
  })

  it.each(['', 'not a key'])('treats the unusable stored value %j as no key', (stored) => {
    vi.stubGlobal('localStorage', { getItem: () => stored })
    expect(launchAccessProtocols()).toEqual([])
  })
})
