/**
 * The host⇄worker wire protocol: one string-valued enum of message tags per direction, a
 * payload map giving each tag its parameters (the single source of truth), and the message
 * unions derived from them. Payloads are plain JSON by construction for structured clone. Both
 * directions are closed engine protocols whose receivers use `assertNever`; generic typed senders
 * make tag/payload mismatches compile-time errors rather than silently skipped messages.
 *
 * A script can leave its vm context and send any value as a worker message, so the host reads each one
 * through {@link parseWorkerMessage}.
 * @module @arx-ai/arx-workflow-worker-thread/protocol
 */

import { assertObjectJsonSchema } from '@arx-ai/arx-tools'
import type { ObjectJsonSchema } from '@arx-ai/arx-tools'
import { SessionId } from '@arx-ai/arx-session'
import type { WorkflowAgentEndInfo, WorkflowAgentInfo, WorkflowAgentOutcome, WorkflowResult, WorkflowStopReason } from '@arx-ai/arx-workflow'
import type { ChildResult, ChildStartRequest, ExecutionOutcome } from './types.ts'

/** Message tags the worker sends the host (the wire values are the tag strings). */
export enum WorkerToHostType {
  /** The startup handshake: the session is listening and awaits {@link HostToWorkerType.Go}. */
  Ready = 'ready',
  /** Observer narration: a `phase(title)` call. */
  Phase = 'phase',
  /** Observer narration: a `log(message)` call. */
  Log = 'log',
  /** Observer lifecycle: one `agent()` call started a child. */
  AgentStart = 'agent-start',
  /** Observer lifecycle: one `agent()` call settled. */
  AgentEnd = 'agent-end',
  /** Child RPC: start a child on the host (answered by ChildStarted or ChildStartError). */
  ChildStart = 'child-start',
  /** Child RPC: dispose a started child (answered by ChildDisposed). */
  ChildDispose = 'child-dispose',
  /** The run's single terminal result. */
  Result = 'result',
}

/** The payload each worker→host tag carries. */
export interface WorkerToHostPayloads {
  /** Ready carries nothing. */
  [WorkerToHostType.Ready]: Record<never, never>
  /** The phase title, verbatim. */
  [WorkerToHostType.Phase]: { title: string }
  /** The logged message, verbatim. */
  [WorkerToHostType.Log]: { message: string }
  /** The call's sequence number, label, phase, and child id. */
  [WorkerToHostType.AgentStart]: { info: WorkflowAgentInfo }
  /** The call identity plus its outcome. */
  [WorkerToHostType.AgentEnd]: { info: WorkflowAgentEndInfo }
  /** The RPC correlation id and the prompt plus validated options. */
  [WorkerToHostType.ChildStart]: { callId: number; request: ChildStartRequest }
  /** The RPC correlation id of the child to dispose. */
  [WorkerToHostType.ChildDispose]: { callId: number }
  /** The run's terminal outcome, with the complete stack of an `error` for the host log. */
  [WorkerToHostType.Result]: ExecutionOutcome
}

/** Message tags the host sends the worker (the wire values are the tag strings). */
export enum HostToWorkerType {
  /** Releases the startup gate: run the script body. */
  Go = 'go',
  /** Cancel the run: hooks start throwing and the script dies at its next await. */
  Cancel = 'cancel',
  /** Child RPC reply: the provider fulfilled with a published run (exactly one start reply per ChildStart). */
  ChildStarted = 'child-started',
  /** Child RPC reply: the provider's asynchronous start failed. */
  ChildStartError = 'child-start-error',
  /** Child RPC: a started child's result RESOLVED (its JSON projection). */
  ChildSettled = 'child-settled',
  /** Child RPC: a started child's result REJECTED (an infrastructure fault, rendered). */
  ChildFailed = 'child-failed',
  /** Child RPC reply: a requested disposal completed. */
  ChildDisposed = 'child-disposed',
}

/** The payload each host→worker tag carries. */
export interface HostToWorkerPayloads {
  /** Go carries nothing. */
  [HostToWorkerType.Go]: Record<never, never>
  /** The cancel reason, canonical for the whole run. */
  [HostToWorkerType.Cancel]: { reason: string }
  /** The RPC correlation id and the child agent's id (minted by the subagent seam). */
  [HostToWorkerType.ChildStarted]: { callId: number; childId: string }
  /** The RPC correlation id and the rendered start failure. */
  [HostToWorkerType.ChildStartError]: { callId: number; rendered: string }
  /** The RPC correlation id and the child's terminal result projection. */
  [HostToWorkerType.ChildSettled]: { callId: number; result: ChildResult }
  /** The RPC correlation id and the rendered infrastructure fault. */
  [HostToWorkerType.ChildFailed]: { callId: number; rendered: string }
  /** The RPC correlation id of the completed disposal. */
  [HostToWorkerType.ChildDisposed]: { callId: number }
}

/**
 * One worker→host message of tag `T`; unparameterized, the closed union over
 * every tag (a discriminated union — `switch` on `type` narrows).
 */
export type WorkerToHostMessage<T extends WorkerToHostType = WorkerToHostType> =
  { [K in T]: { type: K } & WorkerToHostPayloads[K] }[T]

/**
 * One host→worker message of tag `T`; unparameterized, the closed union over
 * every tag (a discriminated union — `switch` on `type` narrows).
 */
export type HostToWorkerMessage<T extends HostToWorkerType = HostToWorkerType> =
  { [K in T]: { type: K } & HostToWorkerPayloads[K] }[T]

const STOP_REASONS: ReadonlySet<unknown> = new Set<WorkflowStopReason>(['completed', 'cancelled', 'error'])
const AGENT_OUTCOMES: ReadonlySet<unknown> = new Set<WorkflowAgentOutcome>(['completed', 'failed', 'cancelled'])

/** Longest logged stack of a script error, in characters: an untrusted worker decides its content. */
const MAX_DIAGNOSTIC_CHARS = 16 * 1024

/** A payload field that violates the protocol; {@link parseWorkerMessage} is the only catcher. */
class InvalidField extends Error {}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new InvalidField('expected an object')
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidField('expected a string')
  return value
}

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new InvalidField('expected a non-negative integer')
  return value as number
}

/** Copy the named string fields that are present. */
function optionalText<K extends string>(source: Record<string, unknown>, ...keys: K[]): { [P in K]?: string } {
  const copy: { [P in K]?: string } = {}
  for (const key of keys) {
    if (source[key] !== undefined) copy[key] = text(source[key])
  }
  return copy
}

function agentInfo(info: Record<string, unknown>): WorkflowAgentInfo {
  return {
    seq: count(info.seq),
    label: text(info.label),
    ...optionalText(info, 'phase'),
    childId: SessionId(text(info.childId)),
  }
}

function childRequest(value: unknown): ChildStartRequest {
  const request = record(value)
  const { schema } = request
  if (schema !== undefined) assertObjectJsonSchema(schema)
  return {
    prompt: text(request.prompt),
    ...schema === undefined ? {} : { schema: schema satisfies ObjectJsonSchema },
    ...optionalText(request, 'provider', 'model'),
  }
}

function workflowResult(value: unknown): WorkflowResult {
  const result = record(value)
  if (!STOP_REASONS.has(result.stopReason)) throw new InvalidField('unknown stop reason')
  return {
    value: result.value ?? null,
    stopReason: result.stopReason as WorkflowStopReason,
    ...optionalText(result, 'error'),
    agentsStarted: count(result.agentsStarted),
  }
}

function parse(value: unknown): WorkerToHostMessage {
  const message = record(value)
  const type = message.type as WorkerToHostType
  switch (type) {
    case WorkerToHostType.Ready:
      return { type }
    case WorkerToHostType.Phase:
      return { type, title: text(message.title) }
    case WorkerToHostType.Log:
      return { type, message: text(message.message) }
    case WorkerToHostType.AgentStart:
      return { type, info: agentInfo(record(message.info)) }
    case WorkerToHostType.AgentEnd: {
      const info = record(message.info)
      if (!AGENT_OUTCOMES.has(info.outcome)) throw new InvalidField('unknown agent outcome')
      return { type, info: { ...agentInfo(info), outcome: info.outcome as WorkflowAgentOutcome } }
    }
    case WorkerToHostType.ChildStart:
      return { type, callId: count(message.callId), request: childRequest(message.request) }
    case WorkerToHostType.ChildDispose:
      return { type, callId: count(message.callId) }
    case WorkerToHostType.Result: {
      const result = workflowResult(message.result)
      if (message.diagnostic === undefined) return { type, result }
      if (result.stopReason !== 'error') throw new InvalidField('diagnostic without an error')
      return { type, result, diagnostic: text(message.diagnostic).slice(0, MAX_DIAGNOSTIC_CHARS) }
    }
    default:
      // The tag comes from the worker, so an unknown one is invalid input rather than a missing case.
      throw new InvalidField(`unknown message type ${String(type satisfies never)}`)
  }
}

/**
 * Validate one value received from the worker and copy the protocol's fields out of it.
 * @param value - the received value; nothing about it is assumed.
 * @returns the message, or `undefined` when the value violates the protocol.
 */
export function parseWorkerMessage(value: unknown): WorkerToHostMessage | undefined {
  try {
    return parse(value)
  } catch {
    // InvalidField or the schema check's JsonSchemaError; data from a port or JSON has no accessors that could throw.
    return undefined
  }
}
