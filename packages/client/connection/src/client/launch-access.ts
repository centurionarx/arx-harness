/** Browser half of the per-launch access credential: page-key storage and its request transport. */

import { ACCESS_HEADER, ACCESS_SUBPROTOCOL } from '../api-path.ts'
import type { RpcFetch } from './rpc.ts'

/** `localStorage` entry holding the page key; storage is separate for each serving port. */
const STORAGE_KEY = 'arx.access'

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
 * Send one request with the page key when the browser holds one.
 * @param input - request URL.
 * @param init - request options, forwarded unchanged when no key is stored.
 * @returns the HTTP response.
 */
export const launchAccessFetch: RpcFetch = (input, init) => {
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
