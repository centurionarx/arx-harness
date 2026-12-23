/** Browser half of the per-launch access credential: what each local request carries. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACCESS_HEADER, ACCESS_PATH, ACCESS_SUBPROTOCOL } from '../src/api-path.ts'
import {
  ACCESS_ENDED_EVENT, launchAccessFetch, launchAccessProtocols, launchAccessState, redeemLinkCode, showLinkInTerminal,
} from '../src/client/launch-access.ts'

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

  it('announces a refusal for lack of access, and no other answer', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null })
    const ended = vi.fn()
    vi.stubGlobal('window', new EventTarget())
    window.addEventListener(ACCESS_ENDED_EVENT, ended)
    const seen: number[] = []
    for (const status of [200, 403, 401]) {
      vi.stubGlobal('fetch', async () => new Response(null, { status }))
      seen.push((await launchAccessFetch('/api/x', {})).status, ended.mock.calls.length)
    }
    expect(seen).toEqual([200, 0, 403, 0, 401, 1])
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

describe('launch access exchange', () => {
  function answer(status: number, body: unknown = null): ReturnType<typeof vi.fn> {
    const fetch = vi.fn(async () => new Response(body === null ? null : JSON.stringify(body), { status }))
    vi.stubGlobal('fetch', fetch)
    return fetch
  }

  it('stores the key of a grant and tells a used link from an unknown one', async () => {
    const setItem = vi.fn()
    vi.stubGlobal('localStorage', { setItem })
    const fetch = answer(200, { key: 'granted-key' })
    expect(await redeemLinkCode('one-use')).toBe('granted')
    expect(fetch).toHaveBeenCalledWith(ACCESS_PATH, expect.objectContaining({ method: 'POST', body: '{"code":"one-use"}' }))
    expect(setItem.mock.calls).toEqual([['arx.access', 'granted-key']])
    answer(410)
    expect(await redeemLinkCode('one-use')).toBe('spent')
    answer(401)
    expect(await redeemLinkCode('other')).toBe('unknown')
    answer(403)
    expect(await redeemLinkCode('other')).toBe('refused')
    expect(setItem).toHaveBeenCalledOnce()
  })

  it('reports a grant when the browser blocks site storage, leaving the check to the server', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
    })
    answer(200, { key: 'lost' })
    expect(await redeemLinkCode('one-use')).toBe('granted')
    answer(401)
    expect(await launchAccessState()).toBe('missing')
    answer(403)
    expect(await launchAccessState()).toBe('refused')
    answer(204)
    expect(await launchAccessState()).toBe('current')
  })

  it('asks for the link in the terminal and reports a refusal to repeat it', async () => {
    const fetch = answer(202)
    expect(await showLinkInTerminal()).toBe('shown')
    expect(fetch).toHaveBeenCalledWith(ACCESS_PATH, expect.objectContaining({ body: '{"show":true}' }))
    answer(429)
    expect(await showLinkInTerminal()).toBe('wait')
    answer(403)
    expect(await showLinkInTerminal()).toBe('refused')
  })
})
