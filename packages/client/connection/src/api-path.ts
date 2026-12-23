/**
 * The /api URL prefix — single source for both halves of the web transport.
 * The node half registers this prefix on the web server; both halves share the
 * event paths below for the browser WebSocket downlinks.
 */

/** Route prefix owning every api request (`/api` and `/api/<anything>`). */
export const API_PATH = '/api'

/** Browser mux-frame WebSocket pathname. */
export const MUX_EVENTS_PATH = `${API_PATH}/events.mux`

/** Browser host-frame WebSocket pathname. */
export const HOST_EVENTS_PATH = `${API_PATH}/events.host`

/**
 * Exchange endpoint of the per-launch access credential: POST redeems a link
 * code, GET reports whether the request already carries access.
 */
export const ACCESS_PATH = `${API_PATH}/access`

/** Request header carrying the page key of the per-launch access credential. */
export const ACCESS_HEADER = 'x-arx-access'

/**
 * WebSocket subprotocol offered ahead of the page key, because a browser cannot
 * set a header on an upgrade. The server selects this name, so its handshake
 * response never repeats the key.
 */
export const ACCESS_SUBPROTOCOL = 'arx.access'

/** Outcome of presenting one link code. `spent` means this launch issued it and it was already redeemed. */
export type Redemption = 'granted' | 'spent' | 'unknown'
