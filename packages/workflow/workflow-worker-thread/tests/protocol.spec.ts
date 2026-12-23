import { describe, expect, it } from 'vitest'
import { WorkerToHostType, parseWorkerMessage } from '../src/protocol.ts'

const start = { seq: 1, label: 'scan', childId: 'child' }

describe('parseWorkerMessage', () => {
  it.each([
    { type: WorkerToHostType.Ready },
    { type: WorkerToHostType.Phase, title: 'Scan' },
    { type: WorkerToHostType.Log, message: '' },
    { type: WorkerToHostType.AgentStart, info: start },
    { type: WorkerToHostType.AgentStart, info: { ...start, phase: 'Scan' } },
    { type: WorkerToHostType.AgentEnd, info: { ...start, outcome: 'failed' } },
    { type: WorkerToHostType.ChildStart, callId: 1, request: { prompt: 'p' } },
    { type: WorkerToHostType.ChildStart, callId: 1, request: { prompt: 'p', provider: 'a', model: 'b', schema: { type: 'object' } } },
    { type: WorkerToHostType.ChildDispose, callId: 1 },
    { type: WorkerToHostType.Result, result: { value: { a: [1] }, stopReason: 'completed', agentsStarted: 0 } },
    { type: WorkerToHostType.Result, result: { value: null, stopReason: 'error', error: 'why', agentsStarted: 2 }, diagnostic: 'stack' },
  ])('accepts $type and copies its fields', (message) => {
    expect(parseWorkerMessage(message)).toEqual(message)
    expect(parseWorkerMessage({ ...message, extra: 1 })).toEqual(message)
  })

  it('reads a missing result value as null', () => {
    const result = { stopReason: 'completed', agentsStarted: 0 }
    expect(parseWorkerMessage({ type: WorkerToHostType.Result, result }))
      .toEqual({ type: WorkerToHostType.Result, result: { ...result, value: null } })
  })

  it.each([
    ['not an object', 1],
    ['null', null],
    ['no type', {}],
    ['unknown type', { type: 'go' }],
    ['non-string title', { type: WorkerToHostType.Phase, title: 1 }],
    ['non-string log', { type: WorkerToHostType.Log, message: {} }],
    ['start without info', { type: WorkerToHostType.AgentStart }],
    ['negative seq', { type: WorkerToHostType.AgentStart, info: { ...start, seq: -1 } }],
    ['fractional seq', { type: WorkerToHostType.AgentStart, info: { ...start, seq: 1.5 } }],
    ['non-string phase', { type: WorkerToHostType.AgentStart, info: { ...start, phase: 1 } }],
    ['unknown outcome', { type: WorkerToHostType.AgentEnd, info: { ...start, outcome: 'won' } }],
    ['non-string prompt', { type: WorkerToHostType.ChildStart, callId: 1, request: { prompt: [] } }],
    ['unsupported schema', { type: WorkerToHostType.ChildStart, callId: 1, request: { prompt: 'p', schema: { type: 'string' } } }],
    ['non-string model', { type: WorkerToHostType.ChildStart, callId: 1, request: { prompt: 'p', model: {} } }],
    ['string callId', { type: WorkerToHostType.ChildDispose, callId: '1' }],
    ['unknown stop reason', { type: WorkerToHostType.Result, result: { stopReason: 'won', agentsStarted: 0 } }],
    ['diagnostic of a completed run', { type: WorkerToHostType.Result, result: { stopReason: 'completed', agentsStarted: 0 }, diagnostic: 'stack' }],
    ['non-string diagnostic', { type: WorkerToHostType.Result, result: { stopReason: 'error', agentsStarted: 0 }, diagnostic: 1 }],
    ['non-string error', { type: WorkerToHostType.Result, result: { stopReason: 'error', error: 1, agentsStarted: 0 } }],
  ])('rejects %s', (_name, message) => {
    expect(parseWorkerMessage(message)).toBeUndefined()
  })
})
