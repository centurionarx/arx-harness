/**
 * Response body that keeps following the request signal.
 * @module arx-isolated-project-runtime/abortable-response
 */

/**
 * Makes a `fetch` response's body end when the request signal aborts. For a request with `redirect: 'error'`, Node 22
 * stops applying the signal to an unfinished body once the request object is garbage-collected.
 *
 * @param response The response as `fetch` resolved it, with an unread body.
 * @param signal The signal that the request was sent with.
 * @returns The response with its status, headers and body bytes. After an abort, body reads reject with the signal's reason,
 * at the latest after one chunk that had already arrived, and the connection closes once that chunk is read.
 */
export function abortableResponse(response: Response, signal: AbortSignal): Response {
  return response.body === null ? response : new Response(response.body.pipeThrough(new TransformStream(), { signal }), response)
}
