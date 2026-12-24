import { describe, expect, it } from 'vitest'
import { startResponsesFixture } from './responses-fixture.ts'

describe('Responses fixture', () => {
  it('fails at close when a request arrives after the script ended', async () => {
    const fixture = await startResponsesFixture([{ kind: 'error', status: 400, message: 'scripted' }])
    const request = async (): Promise<number> =>
      (await fetch(`${fixture.baseUrl}/responses`, { method: 'POST', body: '{}' })).status

    expect(await request()).toBe(400)
    expect(await request()).toBe(500)

    await expect(fixture.close()).rejects.toThrow('received 1 request(s) after its 1 scripted behavior(s): POST /v1/responses')
  })

  it('closes cleanly when the script covers every request', async () => {
    const fixture = await startResponsesFixture([{ kind: 'complete', text: 'done' }])
    await (await fetch(`${fixture.baseUrl}/responses`, { method: 'POST', body: '{}' })).text()

    await expect(fixture.close()).resolves.toBeUndefined()
  })
})
