// @vitest-environment jsdom
/** Admission of a browser before any client plugin loads: link redemption and the request for a link. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCESS_ENDED_EVENT } from '@arx-ai/arx-client-connection/src/client/launch-access.ts'
import { admitLaunch, watchLaunch } from '../src/access-gate.ts'
import { BootPage } from '../src/boot-page.ts'

/** Host double holding one live link code; a browser has access once its stored key matches. */
class Host {
  readonly spent = new Set<string>()
  live = 'live-code'
  key = 'launch-key'
  showStatus = 202
  /** False models a browser that refuses the cookie half of a grant. */
  keepsCookie = true
  offline = false
  trustsAddress = true
  requests: unknown[] = []

  readonly fetch = async (_input: unknown, init: RequestInit = {}): Promise<Response> => {
    if (this.offline) throw new TypeError('Failed to fetch')
    if (!this.trustsAddress) return new Response('forbidden', { status: 403 })
    if (init.method !== 'POST') {
      const admitted = this.keepsCookie && new Headers(init.headers).get('x-arx-access') === this.key
      return new Response(null, { status: admitted ? 204 : 401 })
    }
    const body = JSON.parse(init.body as string) as { code?: string; show?: boolean }
    this.requests.push(body)
    if (body.show === true) return new Response(null, { status: this.showStatus })
    if (body.code !== this.live) return new Response(null, { status: this.spent.has(body.code!) ? 410 : 401 })
    this.spent.add(this.live)
    this.live = 'next-code'
    return Response.json({ key: this.key })
  }
}

let host: Host
let abort: AbortController

beforeEach(() => {
  host = new Host()
  abort = new AbortController()
  vi.stubGlobal('fetch', host.fetch)
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US')
  localStorage.clear()
  history.replaceState(null, '', '/?view=1')
})

afterEach(() => {
  abort.abort()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function start(): { page: BootPage; done: Promise<void>; settled: () => boolean } {
  const container = document.createElement('div')
  document.body.append(container)
  const page = new BootPage(container)
  let finished = false
  const done = admitLaunch(page, abort.signal).then(() => { finished = true })
  return { page, done, settled: () => finished }
}

async function form(reason: string): Promise<HTMLFormElement> {
  return await vi.waitFor(() => {
    const found = document.querySelector<HTMLFormElement>(`[data-arx-access="${reason}"]`)
    if (found === null) throw new Error(`no access form with reason ${reason}`)
    return found
  })
}

function submit(target: HTMLFormElement, text: string): void {
  target.querySelector('input')!.value = text
  target.requestSubmit()
}

const status = (): string => document.querySelector('[role="status"]')?.textContent ?? ''

describe('access gate', () => {
  it('redeems the code of the address and removes it before the application loads', async () => {
    history.replaceState(null, '', '/?view=1#access=live-code')
    const { done } = start()
    expect(location.href).toMatch(/\/\?view=1$/)
    await done
    expect(host.requests).toEqual([{ code: 'live-code' }])
    expect(document.querySelector('[data-arx-access]')).toBeNull()
  })

  it('lets a browser with access pass, with or without a used link', async () => {
    localStorage.setItem('arx.access', host.key)
    await start().done
    expect(host.requests).toEqual([])
    host.spent.add('old-code')
    history.replaceState(null, '', '/#access=old-code')
    await start().done
    expect(document.querySelector('[data-arx-access]')).toBeNull()
  })

  it('says that a link was already used and may have been taken, then accepts another link', async () => {
    host.spent.add('taken-code')
    history.replaceState(null, '', '/#access=taken-code')
    const { done, settled } = start()
    const access = await form('spent')
    expect(status()).toMatchInlineSnapshot('"This link was already used, and each link works only once. If you did not use it, another program on this computer may have: restart arx to end all access."')
    expect(settled()).toBe(false)
    // A tunnel serves another port than the printed link names; only the code matters.
    submit(access, 'http://127.0.0.1:9999/#access=live-code')
    await done
    expect(document.querySelector('[data-arx-access]')).toBeNull()
    expect(document.querySelector('[data-arx-boot-spinner]')).not.toBeNull()
  })

  it('explains each other refusal', async () => {
    const { done } = start()
    const access = await form('missing')
    submit(access, 'of-another-launch')
    await form('unknown')
    host.keepsCookie = false
    submit(access, ' live-code ')
    await form('blocked')
    host.offline = true
    submit(access, 'next-code')
    await form('unreachable')
    host.offline = false
    host.keepsCookie = true
    submit(access, 'next-code')
    await done
  })

  it('asks the harness to show the link without receiving it', async () => {
    start()
    const access = await form('missing')
    const show = access.querySelector<HTMLButtonElement>('button[type="button"]')!
    show.click()
    await vi.waitFor(() => { expect(status()).toBe('The link is in the terminal where arx is running.') })
    host.showStatus = 429
    show.click()
    await vi.waitFor(() => { expect(status()).toContain('moments ago') })
    host.offline = true
    show.click()
    await form('unreachable')
    expect(host.requests).toEqual([{ show: true }, { show: true }])
  })

  it('names an address the harness does not accept, whatever the user tries', async () => {
    host.trustsAddress = false
    start()
    const access = await form('refused')
    expect(status()).toContain('--trusted-host')
    submit(access, 'live-code')
    access.querySelector<HTMLButtonElement>('button[type="button"]')!.click()
    await new Promise(resolve => setTimeout(resolve, 0))
    await form('refused')
    expect(status()).toContain('--trusted-host')
  })

  it('continues when the link opens in the same tab', async () => {
    const { done } = start()
    await form('missing')
    location.hash = '#other'
    location.hash = '#access=live-code'
    await done
    expect(location.hash).toBe('')
  })

  it('continues when another tab redeems a link, keeping the current explanation until then', async () => {
    host.spent.add('taken-code')
    history.replaceState(null, '', '/#access=taken-code')
    const { done } = start()
    await form('spent')
    const stored = (key: string): void => { window.dispatchEvent(new StorageEvent('storage', { key })) }
    const checks = vi.spyOn(globalThis, 'fetch')
    stored('theme')
    expect(checks).not.toHaveBeenCalled()
    stored('arx.access')
    await new Promise(resolve => setTimeout(resolve, 0))
    await form('spent')
    localStorage.setItem('arx.access', host.key)
    stored('arx.access')
    await done
    checks.mockClear()
    stored('arx.access')
    expect(checks).not.toHaveBeenCalled()
  })

  it('speaks Portuguese to a Portuguese browser', async () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('pt-BR')
    start()
    const access = await form('missing')
    expect(access.lang).toBe('pt-BR')
    expect(access.textContent).toMatchInlineSnapshot('"Este navegador não tem acessoA cada início do arx, só o navegador que abre o link de acesso pode usá-lo. Cole o link mostrado no terminal em que o arx está rodando.Link de acessoAbrir o arxMostrar um link no terminal"')
  })

  it('ends the wait when the boot is disposed', async () => {
    const { done } = start()
    await form('missing')
    abort.abort()
    await done
  })
})

describe('access watch', () => {
  beforeEach(() => {
    // jsdom has the dialog element without its modal methods.
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        if (this.open) throw new DOMException('the dialog is already open', 'InvalidStateError')
        this.open = true
      },
    })
    watchLaunch(abort.signal)
  })
  afterEach(() => { Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal') })

  const ended = (): void => { window.dispatchEvent(new Event(ACCESS_ENDED_EVENT)) }
  const dialog = (): HTMLDialogElement | null => document.querySelector('dialog')

  it('asks for a link over the application when the harness restarts, and leaves after access', async () => {
    ended()
    const access = await form('missing')
    ended()
    expect(document.querySelectorAll('dialog')).toHaveLength(1)
    dialog()!.open = false
    dialog()!.dispatchEvent(new Event('close'))
    expect(dialog()!.open).toBe(true)
    submit(access, 'live-code')
    await vi.waitFor(() => { expect(dialog()).toBeNull() })

    host.key = 'key-of-the-next-launch'
    ended()
    submit(await form('missing'), 'next-code')
    await vi.waitFor(() => { expect(dialog()).toBeNull() })
  })

  it('redeems a link opened in the tab, and shows nothing when it gives access', async () => {
    location.hash = '#other'
    location.hash = '#access=live-code'
    await vi.waitFor(() => { expect(localStorage.getItem('arx.access')).toBe(host.key) })
    expect(location.hash).toBe('')
    expect(dialog()).toBeNull()
  })

  it('takes a link opened while the first check still waits for the server', async () => {
    const answer = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(host.fetch).mockReturnValueOnce(answer.promise))
    ended()
    const changed = new Promise((resolve) => { window.addEventListener('hashchange', resolve, { once: true }) })
    location.hash = '#access=live-code'
    await changed
    answer.resolve(new Response(null, { status: 401 }))
    await vi.waitFor(() => { expect(localStorage.getItem('arx.access')).toBe(host.key) })
    expect(location.hash).toBe('')
    expect(dialog()).toBeNull()
  })

  it('leaves a removed dialog closed', async () => {
    ended()
    const access = await form('missing')
    const removed = dialog()!
    submit(access, 'live-code')
    await vi.waitFor(() => { expect(dialog()).toBeNull() })
    removed.open = false
    removed.dispatchEvent(new Event('close'))
    expect(removed.open).toBe(false)
  })

  it('stops with the boot', async () => {
    ended()
    await form('missing')
    abort.abort()
    await vi.waitFor(() => { expect(dialog()).toBeNull() })
    ended()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(dialog()).toBeNull()
  })
})
