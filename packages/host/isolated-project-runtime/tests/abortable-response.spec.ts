import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import { once } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { abortableResponse } from '../src/abortable-response.ts'
import { collectGarbage } from './collect-garbage.ts'

describe('a response whose body is still open', () => {
  let origin: URL
  const send = async (signal: AbortSignal) => abortableResponse(await fetch(origin, { redirect: 'error', signal }), signal)
  let respond: (response: ServerResponse) => void
  const server = createServer((_request, response) => { respond(response) })
  beforeAll(async () => {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('fixture listener unavailable')
    origin = new URL('http://127.0.0.1:' + String(address.port))
  })
  afterAll(async () => { server.closeAllConnections(); server.close(); await once(server, 'close') })

  it('ends with the abort reason after a garbage collection and closes the connection', async () => {
    const closed = Promise.withResolvers<undefined>()
    respond = (response) => { response.once('close', () => { closed.resolve(undefined) }); response.flushHeaders() }
    const caller = new AbortController(), reason = new Error('fixture cancellation')
    const read = (await send(caller.signal)).body?.getReader().read()
    // The fetch call's own stack keeps its request reachable until a later event-loop turn.
    for (let turn = 0; turn < 3; turn++) await nextTurn()
    collectGarbage()
    caller.abort(reason)
    await expect(read).rejects.toBe(reason)
    await closed.promise
  })

  it('keeps the status, headers and bytes of a completed response, including one without a body', async () => {
    const signal = new AbortController().signal
    respond = (response) => { response.writeHead(409, { 'x-fixture': 'kept' }); response.end('refused') }
    const refused = await send(signal)
    expect([refused.status, refused.headers.get('x-fixture'), await refused.text()]).toEqual([409, 'kept', 'refused'])
    respond = (response) => { response.writeHead(204); response.end() }
    const empty = await send(signal)
    expect([empty.status, empty.body]).toEqual([204, null])
  })
})
