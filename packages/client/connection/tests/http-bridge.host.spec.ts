import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { bridge } from '../src/http-bridge.ts'

describe('HTTP bridge abort', () => {
  it('destroys a declared-oversize request instead of draining it', async () => {
    const destroyed: true[] = []
    const request = Readable.from([]) as unknown as IncomingMessage
    Object.assign(request, {
      url: '/api/session.prompt',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '999999' },
      destroy: () => { destroyed.push(true) },
    })
    let status: number | undefined
    let headers: unknown
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead(code: number, values?: unknown) { status = code; headers = values; return this },
      write() { return true },
      end(this: { writableEnded: boolean }) { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    await bridge(request, response, {
      fetch: () => { throw new Error('a rejected request must never reach the handler') },
    }, 1000)
    // The socket must not stay parked draining a body the client can trickle
    // at will after the rejection — same discipline as the chunked overrun.
    expect(status).toBe(413)
    expect(headers).toMatchObject({ connection: 'close' })
    expect(destroyed).toHaveLength(1)
  })

  it('reads the rest of a response whose client has left, and ends', async () => {
    const written: unknown[] = []
    let read = 0
    // A destroyed response accepts no data and emits neither `drain` nor `close` again.
    const events = new EventEmitter()
    const response = Object.assign(events, {
      destroyed: false, writableEnded: false,
      writeHead() { return this },
      write(chunk: unknown) { written.push(chunk); this.destroyed = true; queueMicrotask(() => { events.emit('close') }); return false },
      end() { return this },
    }) as unknown as ServerResponse
    await bridge(Object.assign(Readable.from([]), { url: '/', method: 'GET', headers: {} }) as unknown as IncomingMessage, response, {
      fetch: () => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        pull(controller) { if (read === 3) controller.close(); else { read += 1; controller.enqueue(new Uint8Array(1)) } },
      }))),
    }, 1000)
    expect([read, written.length]).toEqual([3, 1])
  })

  it('aborts a pending native picker request when the browser disconnects', async () => {
    const body = JSON.stringify({
      type: 'client-request', rpcId: 'picker-1', method: 'host.pickDirectory', payload: {},
    })
    const request = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage
    Object.assign(request, {
      url: '/api/host.pickDirectory',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })

    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead() { return this },
      write() { return true },
      end() { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    let resolveStarted!: () => void
    const started = new Promise<void>((resolve) => { resolveStarted = resolve })
    let carrierSignal: AbortSignal | undefined
    const pending = bridge(request, response, {
      fetch: async (input) => {
        const fetchRequest = input
        carrierSignal = fetchRequest.signal
        resolveStarted()
        if (!fetchRequest.signal.aborted) {
          await new Promise<void>((resolve) => {
            fetchRequest.signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
        return Response.json({ aborted: fetchRequest.signal.aborted })
      },
    }, Number.MAX_SAFE_INTEGER)
    await started
    response.emit('close')
    await pending
    expect(carrierSignal?.aborted).toBe(true)
  })

  it('aborts the handler after a garbage collection that follows the dispatch', async () => {
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    const request = Object.assign(Readable.from([]), { url: '/api/stream', method: 'GET', headers: {} }) as unknown as IncomingMessage
    const response = Object.assign(new EventEmitter(), { writableEnded: false }) as unknown as ServerResponse
    const started = Promise.withResolvers<undefined>()
    let aborted = false
    // The handler keeps only the signal, as a handler that streams its response
    // does. Only the abort settles the call, so nothing but the bridge can keep
    // the Request alive across the collection.
    void bridge(request, response, {
      fetch: input => new Promise(() => {
        input.signal.addEventListener('abort', () => { aborted = true }, { once: true })
        started.resolve(undefined)
      }),
    })
    await started.promise
    // Collect from later event loop turns: the turn that created the Request
    // may still hold it on the stack.
    for (let turn = 0; turn < 3; turn++) {
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      collect()
    }
    response.emit('close')
    expect(aborted).toBe(true)
  })
})
