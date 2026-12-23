/** Browser half of the per-launch access credential: page-key storage and its request transport. */

import { ACCESS_HEADER, ACCESS_PATH, ACCESS_SUBPROTOCOL, type Redemption } from '../api-path.ts'

/** Event on `window` after the harness refused a request for lack of access, as when it restarted under an open tab. */
export const ACCESS_ENDED_EVENT = 'arx:access-ended'

/** A serving address that the browser-trust fence refuses answers 403 to every request, with or without access. */
export type AddressRefused = 'refused'

/** `localStorage` entry holding the page key; storage is separate for each serving port. */
export const STORAGE_KEY = 'arx.access'

/**
 * Read the stored page key. Each request reads it again, so an open tab follows
 * the key another tab stored after the harness restarted.
 * @returns the key, or undefined when none is stored, storage is unavailable, or the entry cannot be a key.
 */
export function storedPageKey(): string | undefined {
  let stored: string | null
  try {
    stored = globalThis.localStorage.getItem(STORAGE_KEY)
  } catch {
    // Browsers throw when the user blocks site storage; without storage there is no key to send.
    return undefined
  }
  // Keys are base64url. Any other value would make the header or the WebSocket constructor throw.
  return stored !== null && /^[\w-]+$/.test(stored) ? stored : undefined
}

/**
 * Send one request with the page key when the browser holds one, and announce {@link ACCESS_ENDED_EVENT} on a 401.
 * @param input - request URL.
 * @param init - request options, forwarded unchanged when no key is stored.
 * @returns the HTTP response.
 */
export async function launchAccessFetch(input: URL | string, init: RequestInit): Promise<Response> {
  const response = await sendWithKey(input, init)
  if (response.status === 401) window.dispatchEvent(new Event(ACCESS_ENDED_EVENT))
  return response
}

function sendWithKey(input: URL | string, init: RequestInit): Promise<Response> {
  const key = storedPageKey()
  if (key === undefined) return globalThis.fetch(input, init)
  const headers = new Headers(init.headers)
  headers.set(ACCESS_HEADER, key)
  return globalThis.fetch(input, { ...init, headers })
}

/**
 * Subprotocols that carry the page key on a WebSocket handshake.
 * @returns the protocol name followed by the key, or an empty list without a stored key.
 */
export function launchAccessProtocols(): string[] {
  const key = storedPageKey()
  return key === undefined ? [] : [ACCESS_SUBPROTOCOL, key]
}

function post(body: Record<string, unknown>): Promise<Response> {
  return globalThis.fetch(ACCESS_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

/**
 * Redeem one link code and store the page key of a grant.
 * @param code - code taken from the access link.
 * @returns the server's verdict. A grant does not prove that the browser kept both halves; confirm with {@link launchAccessState}.
 */
export async function redeemLinkCode(code: string): Promise<Redemption | AddressRefused> {
  const response = await post({ code })
  if (response.status === 403) return 'refused'
  if (response.status === 410) return 'spent'
  if (!response.ok) return 'unknown'
  const { key } = await response.json() as { key: string }
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, key)
  } catch {
    // The browser blocks site storage; launchAccessState then reports the missing key.
  }
  return 'granted'
}

/**
 * Ask the server whether this browser holds current access.
 * @returns `current` when the cookie and the stored page key both belong to the running harness.
 */
export async function launchAccessState(): Promise<'current' | 'missing' | AddressRefused> {
  const { status } = await sendWithKey(ACCESS_PATH, {})
  return status === 204 ? 'current' : status === 403 ? 'refused' : 'missing'
}

/**
 * Ask the harness to show an access link in its terminal. The response never carries the link.
 * @returns `wait` when the harness showed one moments ago and refuses to repeat it yet.
 */
export async function showLinkInTerminal(): Promise<'shown' | 'wait' | AddressRefused> {
  const { status } = await post({ show: true })
  return status === 202 ? 'shown' : status === 403 ? 'refused' : 'wait'
}
