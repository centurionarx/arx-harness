/**
 * Cancellation of a provider response's body that does not depend on `fetch`
 * delivering the abort.
 * @module @arx-ai/arx-web/abortable-response
 */

/**
 * Tie a response's body to the signal its request was sent with. On Node 22,
 * once a request sent with `redirect: 'error'` has its response headers, only
 * weak references link the caller's signal to the transfer: after a garbage
 * collection, an abort neither rejects the body read nor closes the
 * connection. Node 24 and later keep that link. The pipe holds the signal
 * itself, so an abort always rejects the read with the signal's reason and
 * cancels the transfer.
 * @param response - unread response of a `fetch` call that was given `signal`.
 * @param signal - the caller's cancellation, if any.
 * @returns the response itself when there is nothing to cancel, otherwise one
 *   with the same status, headers, and body bytes and an empty `url`.
 */
export function abortableResponse(response: Response, signal: AbortSignal | undefined): Response {
  if (signal === undefined || response.body === null) return response
  return new Response(response.body.pipeThrough(new TransformStream(), { signal }), response)
}
