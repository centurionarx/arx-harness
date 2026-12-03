/**
 * Operating-system fixture for the writer-lease tests: one process with its
 * own JSONL backend over the root named by argv[2]. It runs newline-delimited
 * JSON commands from stdin against the session named by argv[3] and answers
 * each command with one JSON line on stdout.
 */
import { createInterface } from 'node:readline'
import { Context } from '@arx-ai/cordis'
import SessionStore, { SessionId } from '@arx-ai/arx-session'
import type { Session } from '@arx-ai/arx-session'
import JsonlSessionPersistence from '@arx-ai/arx-session-persistence-jsonl'

type Command = { op: 'resume' } | { op: 'append'; turn: number } | { op: 'exit' }

const [root, rawId] = process.argv.slice(2)
if (root === undefined || rawId === undefined) throw new Error('usage: session-writer.ts <root> <session-id>')
const id = SessionId(rawId)
const ctx = new Context()
await ctx.plugin(SessionStore)
await ctx.plugin(JsonlSessionPersistence, { root })
let session: Session | undefined
let detach: (() => void) | undefined

function reply(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

async function run(command: Command): Promise<Record<string, unknown>> {
  switch (command.op) {
    case 'resume': {
      const preparation = await ctx.sessionPersistence.prepare(id)
      try {
        detach = ctx.sessions.enter(preparation.session)
        ctx.sessions.announce(preparation.session)
        session = preparation.session
      } finally {
        preparation[Symbol.dispose]()
      }
      // Commit the resume marker before answering, so the reply names the stored length.
      await ctx.sessions.flush(session)
      return { ok: true, events: session.events.length }
    }
    case 'append': {
      if (session === undefined) return { ok: false, message: 'no resumed session' }
      session.append('turn/start', { turn: command.turn })
      session.append('turn/end', { turn: command.turn, reason: { kind: 'completed' } })
      await ctx.sessions.flush(session)
      return { ok: true }
    }
    case 'exit':
      detach?.()
      await ctx.fiber.dispose()
      return { ok: true }
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line) as Command
  try {
    reply(await run(command))
  } catch (error) {
    const { name, message, kind } = error as Error & { kind?: unknown }
    reply({ ok: false, name, message, kind })
  }
  if (command.op === 'exit') break
}
