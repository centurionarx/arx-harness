/**
 * Per-launch access credential of the local Web composition. One harness
 * process issues link codes; redeeming a code grants a browser two values that
 * are only accepted together: an HttpOnly cookie and a page key. Browsers share
 * cookies between ports of one host but keep page storage per port, so a server
 * on another loopback port can receive the cookie and never the key. All values
 * live in process memory and end with the process.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { Context } from '@arx-ai/cordis'
import { ACCESS_HEADER, ACCESS_SUBPROTOCOL, type Redemption } from './api-path.ts'
import { parseAuthority, requestHeader } from './api-request-trust.ts'

/** Largest accepted redemption body; a valid one is under 100 bytes. */
export const MAX_REDEMPTION_BODY_BYTES = 1024

/** The process ends the credential; this only keeps it across a browser restart. */
const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

/** Shortest time between two links shown on request, so a client without access cannot flood the terminal. */
const SHOW_LINK_INTERVAL_MS = 10_000

declare module '@arx-ai/cordis' {
  interface Events {
    /**
     * Local browser access changed or was asked for; the surface that owns the operator's terminal reports it.
     * @param notice - `granted` after a browser redeemed a link code; `link-requested` when a browser without access asks to show the link.
     * @mode emit
     */
    'connection/access'(notice: AccessNotice): void
  }
}

/** What happened to local browser access. It never carries the code, the cookie, or the page key. */
export type AccessNotice = 'granted' | 'link-requested'

/** 256 random bits in an alphabet valid in a URL fragment, a cookie value, and a subprotocol name. */
function secret(): string {
  return randomBytes(32).toString('base64url')
}

function matches(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false
  const actual = Buffer.from(presented)
  const wanted = Buffer.from(expected)
  return actual.byteLength === wanted.byteLength && timingSafeEqual(actual, wanted)
}

/**
 * Cookie name for the authority the browser used. The port is part of the name
 * because two harnesses on one host would otherwise overwrite each other.
 */
function cookieName(headers: IncomingHttpHeaders | Headers): string {
  const port = parseAuthority(requestHeader(headers, 'host') ?? '')?.port ?? ''
  return port === '' ? 'arx-access' : `arx-access-${port}`
}

/** Every cookie sent under the name: a server on another port can add one with a longer path, which arrives first. */
function cookieValues(headers: IncomingHttpHeaders | Headers): string[] {
  const prefix = `${cookieName(headers)}=`
  return (requestHeader(headers, 'cookie') ?? '').split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(prefix))
    .map(part => part.slice(prefix.length))
}

function pageKey(headers: IncomingHttpHeaders | Headers): string | undefined {
  const sent = requestHeader(headers, ACCESS_HEADER)
  if (sent !== undefined) return sent
  const [name, key] = (requestHeader(headers, 'sec-websocket-protocol') ?? '').split(',').map(part => part.trim())
  return name === ACCESS_SUBPROTOCOL ? key : undefined
}

/** Issues link codes and recognizes the browsers that redeemed one. */
export class LaunchAccess {
  /** Page key returned by a granted redemption. */
  readonly key = secret()
  private readonly cookie = secret()
  private readonly spent = new Set<string>()
  private live: string | undefined
  private nextShow = 0

  /**
   * Read the link code that has not been redeemed yet, issuing one when none is outstanding.
   * @returns a code that grants access once.
   */
  code(): string {
    this.live ??= secret()
    return this.live
  }

  /**
   * Spend one link code.
   * @param presented - code sent by the browser.
   * @returns whether the code granted access, was already spent, or was never issued by this launch.
   */
  redeem(presented: string): Redemption {
    if (this.live !== undefined && matches(presented, this.live)) {
      this.spent.add(this.live)
      this.live = undefined
      return 'granted'
    }
    return this.spent.has(presented) ? 'spent' : 'unknown'
  }

  /**
   * Build the cookie half of a grant.
   * @param headers - redemption request headers naming the serving authority.
   * @returns the `Set-Cookie` value.
   */
  setCookie(headers: IncomingHttpHeaders | Headers): string {
    return `${cookieName(headers)}=${this.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${String(COOKIE_MAX_AGE_SECONDS)}`
  }

  /**
   * Check that a request carries both halves of the credential.
   * @param headers - HTTP request or WebSocket handshake headers.
   * @returns true when the cookie and the page key belong to this launch.
   */
  admits(headers: IncomingHttpHeaders | Headers): boolean {
    return this.hasCookie(headers) && matches(pageKey(headers), this.key)
  }

  private hasCookie(headers: IncomingHttpHeaders | Headers): boolean {
    return cookieValues(headers).some(value => matches(value, this.cookie))
  }

  /**
   * Decide one HTTP request before its body is read. A download is an ordinary
   * link and cannot carry the page key, so GET and HEAD need only the cookie.
   * They change nothing, a download also names an unguessable session id, and
   * they are refused when the browser reports that another port started them.
   * @param request - incoming HTTP request.
   * @returns a 401 response, or undefined when the request may proceed.
   */
  refusal(request: Pick<IncomingMessage, 'method' | 'headers'>): Response | undefined {
    const { method, headers } = request
    const admitted = method === 'GET' || method === 'HEAD'
      ? this.hasCookie(headers) && requestHeader(headers, 'sec-fetch-site') !== 'same-site'
      : this.admits(headers)
    return admitted ? undefined : new Response('access required', { status: 401 })
  }

  /**
   * Serve the exchange endpoint. Codes and keys never enter an error body.
   * @param request - POST with `{ code }` to redeem or `{ show: true }` to ask for a link in the terminal, or GET to check current access.
   * @param notify - reports a grant or an accepted link request.
   * @returns 200 with the page key and cookie, 202 when the link is shown, 204 when access is current, or a refusal.
   */
  async fetch(request: Request, notify: (notice: AccessNotice) => void): Promise<Response> {
    const headers = { 'cache-control': 'no-store' }
    if (request.method === 'GET') return new Response(null, { status: this.admits(request.headers) ? 204 : 401, headers })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers })
    let body: unknown
    try {
      body = await request.json()
    } catch {
      // Only JSON parsing can reject here: the bridge has already buffered the body.
      return new Response(null, { status: 400, headers })
    }
    const { code, show } = (body ?? {}) as { code?: unknown; show?: unknown }
    if (show === true) {
      const now = Date.now()
      if (now < this.nextShow) return new Response(null, { status: 429, headers })
      this.nextShow = now + SHOW_LINK_INTERVAL_MS
      notify('link-requested')
      return new Response(null, { status: 202, headers })
    }
    if (typeof code !== 'string') return new Response(null, { status: 400, headers })
    const outcome = this.redeem(code)
    if (outcome !== 'granted') return new Response(null, { status: outcome === 'spent' ? 410 : 401, headers })
    notify('granted')
    return Response.json({ key: this.key }, { headers: { ...headers, 'set-cookie': this.setCookie(request.headers) } })
  }
}

const launches = new WeakMap<Context, LaunchAccess>()

/**
 * Resolve the credential of the running application. It is keyed by the root
 * context, so reloading the connection plugin keeps already opened browsers.
 * Re-evaluating this module during source hot reload starts a new credential.
 * @param ctx - any context of the application.
 * @returns the single credential of this launch.
 */
export function launchAccessOf(ctx: Context): LaunchAccess {
  let access = launches.get(ctx.root)
  if (access === undefined) {
    access = new LaunchAccess()
    launches.set(ctx.root, access)
  }
  return access
}
