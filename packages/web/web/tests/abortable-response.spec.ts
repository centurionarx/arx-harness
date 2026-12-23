import { describe, expect, it, vi } from 'vitest'
import { abortableResponse } from '@arx-ai/arx-web'

describe('abortableResponse', () => {
  it('returns the response itself without a signal or without a body', () => {
    const plain = new Response('body')
    expect(abortableResponse(plain, undefined)).toBe(plain)
    const empty = new Response(null, { status: 204 })
    expect(abortableResponse(empty, new AbortController().signal)).toBe(empty)
  })

  it('keeps the status, headers, and body of a response it ties to a signal', async () => {
    const response = abortableResponse(
      new Response('slow down', { status: 429, statusText: 'Too Many', headers: { 'retry-after': '7' } }),
      new AbortController().signal,
    )
    expect(response).toMatchObject({ status: 429, statusText: 'Too Many' })
    expect(response.headers.get('retry-after')).toBe('7')
    await expect(response.text()).resolves.toBe('slow down')
  })

  it('rejects the body read and cancels the transfer on an abort the transport never observes', async () => {
    const cancel = vi.fn()
    const controller = new AbortController()
    const response = abortableResponse(new Response(new ReadableStream({
      start(body) { body.enqueue(new TextEncoder().encode('partial')) },
      cancel,
    })), controller.signal)
    const read = response.text()
    const reason = new Error('stopped')
    controller.abort(reason)
    await expect(read).rejects.toBe(reason)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason)
  })
})
