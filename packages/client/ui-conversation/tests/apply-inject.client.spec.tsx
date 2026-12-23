// @vitest-environment jsdom
// apply inject factories exercised end to end against the terminal thin
// API: the strict session API (views triple, draft mirror), the
// provide-channel input face (machine-sink submit choreography incl.
// transactional clear + failure retention), the resident API (selectWorkspace
// draft carrying), the composer-bar stop face, openDetails = select action +
// layout orchestration, and the closeDetails details API. Complements
// chat-apply.spec.tsx (registration) and selection-survival.spec.tsx (store
// axis). History opening is NOT an inject concern — the runtime sessions
// service opens on watch (sessions-service.spec.ts owns that behavior).
//
// The inject APIs are read off the ledger entries deliberately (typed at
// this spec's own contract): these cases pin factory choreography the UI
// guards would mask. Rendering-path acceptance lives in
// chat-toolview-slot.spec.tsx.

import { describe, expect, it, vi } from 'vitest'
import { SlotTestRuntime, stubSettingsScope } from '@arx-ai/arx-client-test-runtime'
import type { SessionBehaviorOverrides } from '@arx-ai/arx-client-test-runtime'
import { LocaleRuntime } from '@arx-ai/arx-client-locale/client'
import type { ISession, SessionId } from '@arx-ai/arx-client-runtime/client'
import { apply, inject } from '@arx-ai/arx-client-ui-conversation/client'
import type {
  ChatViewInjected, ComposerBarInjected, ConversationInjected, ConversationSessionHeaderInjected,
  ConversationSessionInjected, DetailsInjected,
} from '@arx-ai/arx-client-ui-conversation/client'
import type { InputState } from '../src/client/input/contract.ts'
import type { createChatStore } from '../src/client/stores.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'

const ROOT = 'root-1' as SessionId

type ChatInstance = ReturnType<ReturnType<typeof createChatStore>['create']>
type ChatActions = ChatInstance['actions']

/** ISession verb mocks, typed against the production face (['prompt'] etc. keep vitest mock ergonomics). */
function sessionFakeFor() {
  return {
    open: vi.fn(() => Promise.resolve()),
    loadOlder: vi.fn<ISession['loadOlder']>(() => Promise.resolve()),
    prompt: vi.fn<ISession['prompt']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
    cancel: vi.fn<ISession['cancel']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
  } satisfies SessionBehaviorOverrides
}

async function bench() {
  const runtime = await SlotTestRuntime.create()
  runtime.provide('connection', { api: { settings: {} }, isLoopback: false })
  // The plugin injects both; these specs exercise no settings path.
  runtime.provide('remote', { $on: () => () => {} })
  runtime.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
  const sessionFake = sessionFakeFor()
  await runtime.sessions.add({
    id: ROOT,
    summary: { title: 'R', displayTitle: 'R', cwd: '/proj' },
    session: sessionFake,
  })
  const layoutFake = { openDetails: vi.fn(), closeDetails: vi.fn() }
  runtime.provide('layout', layoutFake)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.provide('locale', locale)
  runtime.slots.installLocale(locale)

  // The AppFrame role: the conversation-package slots must be declared by a
  // live entry before apply can contribute into them.
  await runtime.root.declare({
    'conversation': { kind: 'single', scope: 'session-maybe' },
    'details': { kind: 'single', scope: 'session' },
  }, (_p: { renderSlot?: unknown }) => null)

  const feature = await runtime.mount({ inject: [...inject], apply })

  // The host face (store resolution) exists only inside the installed
  // renderer, so materialize it the way the shell does.
  runtime.renderRoot()
  const entryOf = (key: 'conversation' | 'conversation.session' | 'conversation.session.header' | 'conversation.composer.bar' | 'conversation.view' | 'details') =>
    runtime.slots.entries(key)[0]!
  /** Resolve store instance + call the inject the way the outlet would. */
  const conversationApi = (id: SessionId) => {
    const entry = entryOf('conversation.session')
    const instance = runtime.storeOf('conversation.session', id) as ChatInstance
    const injected = (entry.inject as unknown as (sessionId: SessionId, actions: ChatActions) => ConversationSessionInjected)(
      id, instance.actions)
    return { instance, injected }
  }
  const conversationHeaderApi = (id: SessionId) => {
    const entry = entryOf('conversation.session.header')
    const instance = runtime.storeOf('conversation.session.header', id) as ChatInstance
    const injected = (entry.inject as unknown as (sessionId: SessionId, actions: ChatActions) => ConversationSessionHeaderInjected)(
      id, instance.actions)
    return { instance, injected }
  }
  const residentApi = (id: SessionId | undefined) => {
    const entry = entryOf('conversation')
    return (entry.inject as unknown as (sessionId: SessionId | undefined) => ConversationInjected)(id)
  }
  const composerApi = (id: SessionId | undefined) => {
    const entry = entryOf('conversation.composer.bar')
    return (entry.inject as unknown as (sessionId: SessionId | undefined) => ComposerBarInjected)(id)
  }
  /** Same resolution for the chat entry riding the view ring. */
  const chatViewApi = (id: SessionId) => {
    const entry = entryOf('conversation.view')
    const instance = runtime.storeOf('conversation.view', id) as ChatInstance
    const injected = (entry.inject as unknown as (sessionId: SessionId, actions: ChatActions) => ChatViewInjected)(
      id, instance.actions)
    return { instance, injected }
  }
  /** Materialize the input provide contribution the way the runtime does. */
  const inputApi = (id: SessionId) => {
    const info = runtime.sessions.provideInfo(id)!
    const state = info.hooks['input'] as {
      getSnapshot: () => { draft: string }
      subscribe: (fn: () => void) => () => void
    }
    const actions = info.props['inputActions'] as {
      setDraft: (text: string) => void
      submit: () => void
    }
    return { state, actions }
  }
  return {
    runtime, feature, slots: runtime.slots, entryOf,
    conversationApi, conversationHeaderApi, residentApi, composerApi, chatViewApi, inputApi,
    sessionFake, layoutFake,
  }
}

describe('conversation slot inject API', () => {
  it('assembles the thin API side-effect-free', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    // Assembly has no session side effects: opening the event window belongs
    // to the runtime watch path, not the inject factory.
    expect(b.sessionFake.open).not.toHaveBeenCalled()
    expect(injected.views.list().map(v => v.id)).toEqual(['chat'])

    const chatView = b.chatViewApi(ROOT)
    chatView.injected.loadOlder()
    expect(b.sessionFake.loadOlder).toHaveBeenCalledTimes(1)
    chatView.injected.forkAt(17)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [ROOT] })
    })
    expect(b.runtime.sessions.calls).toContainEqual({
      method: 'fork', args: [{ sessionId: ROOT, atSeq: 17, increaseTitle: true }],
    })
    await b.runtime.dispose()
  })

  it('the provide-channel input face submits through the machine sink: trim, transactional clear, failure retains the draft', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    const { state, actions } = b.inputApi(ROOT)
    // Whitespace-only: the machine treats it as empty — no prompt, draft kept.
    actions.setDraft('   ')
    actions.submit()
    expect(b.sessionFake.prompt).not.toHaveBeenCalled()
    expect(state.getSnapshot().draft).toBe('   ')
    // Success: the draft clears only after the sink settles.
    actions.setDraft('hello')
    actions.submit()
    await vi.waitFor(() => {
      expect(state.getSnapshot().draft).toBe('')
    })
    expect(b.sessionFake.prompt).toHaveBeenCalledWith([{ type: 'text', text: 'hello' }], 'queue', expect.any(AbortSignal))
    // Failure: the draft is retained through the round-trip.
    b.sessionFake.prompt.mockResolvedValueOnce({ ok: false, error: { code: 'agent-busy', message: 'b', details: { reason: 'b' } } })
    actions.setDraft('retry me')
    actions.submit()
    await vi.waitFor(() => {
      expect(b.sessionFake.prompt).toHaveBeenCalledTimes(2)
    })
    await new Promise(r => setTimeout(r, 0))
    expect(state.getSnapshot().draft).toBe('retry me')
    // Failure landing after new typing: no clobber (the interleaved edit wins).
    b.sessionFake.prompt.mockResolvedValueOnce({ ok: false, error: { code: 'agent-busy', message: 'b', details: { reason: 'b' } } })
    actions.submit()
    actions.setDraft('typed during flight')
    await new Promise(r => setTimeout(r, 0))
    expect(state.getSnapshot().draft).toBe('typed during flight')
    // The provide contribution is idempotent per session: one shell identity.
    expect(b.inputApi(ROOT).state).toBe(state)
    // The draft mirror rides the conversation inject face.
    const mirrored: string[] = []
    injected.bindDraftMirror(text => mirrored.push(text))
    actions.setDraft('mirrored text')
    expect(mirrored).toEqual(['typed during flight', 'mirrored text'])
    // Stop failure is swallowed (promptError owns the display).
    b.sessionFake.cancel.mockResolvedValueOnce({ ok: false, error: { code: 'internal', message: 'x', details: {} } })
    b.composerApi(ROOT).stop!()
    await new Promise(r => setTimeout(r, 0))
    expect(b.sessionFake.cancel).toHaveBeenCalledTimes(1)
    await b.runtime.dispose()
  })

  it('keeps an image whose removal lands during its send, so a failed send can be retried', async () => {
    const b = await bench()
    const { state, actions } = b.inputApi(ROOT)
    const composer = b.composerApi(ROOT)
    const imageIds = () => (state.getSnapshot() as InputState).imageIds
    composer.addImages!([new File([Uint8Array.of(1)], 'pixel.png', { type: 'image/png' })])
    const [id] = imageIds()
    const answer = Promise.withResolvers<Awaited<ReturnType<ISession['prompt']>>>()
    b.sessionFake.prompt.mockImplementationOnce(() => answer.promise)
    actions.submit()
    composer.removeImage!(id!)
    expect(imageIds()).toEqual([id])
    expect(composer.draftImages!([id!])).toHaveLength(1)

    answer.reject(new Error('connection lost'))
    await vi.waitFor(() => { expect((state.getSnapshot() as InputState).phase).toBe('plain') })
    actions.submit()
    await vi.waitFor(() => { expect(imageIds()).toEqual([]) })
    expect(b.sessionFake.prompt).toHaveBeenCalledTimes(2)

    // Outside a send, removal releases the browser-owned file.
    composer.addImages!([new File([Uint8Array.of(1)], 'other.png', { type: 'image/png' })])
    const [other] = imageIds()
    composer.removeImage!(other!)
    expect(imageIds()).toEqual([])
    expect(composer.draftImages!([other!])).toEqual([])
    await b.runtime.dispose()
  })

  it('inject fails loud when the session resolves no binding or the scope lacks the service', async () => {
    const b = await bench()
    const entry = b.entryOf('conversation.composer.bar')
    const injectFn = entry.inject as unknown as (sessionId: SessionId | undefined) => ComposerBarInjected
    // Unknown session: the keyboard face's binding resolution answers nothing.
    expect(() => { injectFn('ghost' as SessionId).stop!() }).toThrow(/resolved no binding/)
    // No session (session-maybe absent side): machine faces absent, static
    // hooks compartment still present so the render side's hook order holds.
    const absent = injectFn(undefined)
    expect(absent.keyboard).toBeUndefined()
    expect(absent.toggleCommandMenu).toBeUndefined()
    expect(absent.stop).toBeUndefined()
    expect(absent.hooks.notices.getSnapshot()).toBeNull()
    expect(absent.hooks.lexicon.getSnapshot().size).toBe(0)
    expect(absent.hooks.menuLauncher.getSnapshot()).toBeNull()
    // A scope whose service tree lost 'conversation' (the feature fiber
    // unloaded while a retained inject closure re-runs): fails loud too.
    const stop = injectFn(ROOT).stop!
    await b.feature.dispose()
    expect(() => { stop() }).toThrow(/unavailable through the session scope/)
    await b.runtime.dispose()
  })

  it('openDetails (chat view face) writes the selection through the store actions and opens the panel', async () => {
    const b = await bench()
    const { instance, injected } = b.chatViewApi(ROOT)
    injected.openDetails({ turnSeq: 2, callId: 'c1' })
    expect(instance.store.getSnapshot().selection).toEqual({ turnSeq: 2, callId: 'c1' })
    expect(b.layoutFake.openDetails).toHaveBeenCalledTimes(1)
    // The chat view shares the conversation entry's store instance: selection
    // writes land where the skeleton and details read.
    const conv = b.conversationApi(ROOT)
    expect(conv.instance).toBe(instance)
    await b.runtime.dispose()
  })

  it('openFile (chat view face) resolves against session cwd and calls workspaces.openPath', async () => {
    const b = await bench()
    const { injected } = b.chatViewApi(ROOT)
    await injected.openFile('src/a.ts')
    await vi.waitFor(() => {
      expect(b.runtime.workspaces.calls).toContainEqual({ method: 'openPath', args: ['/proj/src/a.ts'] })
    })
    await b.runtime.dispose()
  })

  it('openFile rejects when the Host cannot open the path', async () => {
    const b = await bench()
    b.runtime.workspaces.stub('openPath', () => Promise.reject(new Error('xdg-open is not available')))
    const { injected } = b.chatViewApi(ROOT)
    await expect(injected.openFile('src/a.ts')).rejects.toThrow('xdg-open is not available')
    await b.runtime.dispose()
  })

  it('routes workspace switching through the runtime owner, carrying the draft', async () => {
    const b = await bench()
    const resident = b.residentApi(ROOT)
    // Same-session connect (the picked workspace resolves to this session):
    // no draft movement, plain re-open.
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(ROOT))
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('carry me')
    void resident.selectWorkspace('workspace-1' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls.filter(c => c.method === 'open')).toHaveLength(1)
    })
    expect(b.runtime.workspaces.calls).toContainEqual({ method: 'connectWorkspace', args: ['workspace-1'] })
    expect(state.getSnapshot().draft).toBe('carry me')
    // Cross-session connect: the draft MOVES — the old machine empties, the
    // new session's machine receives the text, then navigation lands there.
    const OTHER = 'other-1' as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(OTHER))
    void resident.selectWorkspace('workspace-2' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [OTHER] })
    })
    expect(state.getSnapshot().draft).toBe('')
    expect(b.inputApi(OTHER).state.getSnapshot().draft).toBe('carry me')
    await b.runtime.dispose()
  })

  it('selectWorkspace edge arms: no-session resident, empty-draft move, connect failure retryable', async () => {
    const b = await bench()
    // No-session resident (hero before any session): connect resolves and
    // navigation proceeds without any draft choreography.
    const noSession = b.residentApi(undefined)
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(ROOT))
    void noSession.selectWorkspace('workspace-0' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [ROOT] })
    })

    // Cross-session connect with an EMPTY draft: no move, no clearing.
    const OTHER = 'b9-other' as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    const resident = b.residentApi(ROOT)
    const { state } = b.inputApi(ROOT)
    expect(state.getSnapshot().draft).toBe('')
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(OTHER))
    void resident.selectWorkspace('workspace-3' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [OTHER] })
    })
    expect(b.inputApi(OTHER).state.getSnapshot().draft).toBe('')

    // Connect failure: the rejection propagates to the caller (the view owns
    // the rollback) and no further navigation happens.
    const opens = b.runtime.sessions.calls.filter(c => c.method === 'open').length
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.reject(new Error('offline')))
    await expect(resident.selectWorkspace('workspace-4' as never)).rejects.toThrow('offline')
    expect(b.runtime.sessions.calls.filter(c => c.method === 'open')).toHaveLength(opens)
    await b.runtime.dispose()
  })

  describe('selectWorkspace while a send is in flight', () => {
    type PromptResult = Awaited<ReturnType<ISession['prompt']>>
    const OTHER = 'switch-target' as SessionId

    /** Put text and an image in ROOT, send them, and hold the Host's answer. */
    async function sendingBench() {
      const b = await bench()
      await b.runtime.sessions.add({ id: OTHER }, { current: false })
      b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(OTHER))
      const input = (id: SessionId) => b.inputApi(id).state.getSnapshot() as InputState
      const composer = b.composerApi(ROOT)
      composer.addImages!([new File([Uint8Array.of(1)], 'pixel.png', { type: 'image/png' })])
      b.inputApi(ROOT).actions.setDraft('look at this')
      const { imageIds } = input(ROOT)
      const answer = Promise.withResolvers<PromptResult>()
      b.sessionFake.prompt.mockImplementationOnce(() => answer.promise)
      b.inputApi(ROOT).actions.submit()
      const pick = () => b.residentApi(ROOT).selectWorkspace('workspace-9' as never)
      const opened = () => b.runtime.sessions.calls.filter(c => c.method === 'open' && c.args[0] === OTHER).length
      return { b, input, composer, imageIds, answer, pick, opened }
    }

    it('refuses the switch with a notice and leaves both composers as they were', async () => {
      const { b, input, composer, imageIds, answer, pick, opened } = await sendingBench()
      await expect(pick()).rejects.toThrow('a send is in flight')
      expect(opened()).toBe(0)
      expect(composer.hooks.notices.getSnapshot()).toMatchObject({
        level: 'error', text: 'The workspace did not change because your last submission is still in progress.',
      })
      expect(input(ROOT)).toMatchObject({ draft: 'look at this', imageIds })
      expect(input(OTHER)).toMatchObject({ draft: '', imageIds: [] })

      // A send that succeeds releases the switch, and nothing is left to move.
      answer.resolve({ ok: true, value: { accepted: true } })
      await vi.waitFor(() => { expect(input(ROOT).phase).toBe('plain') })
      expect(composer.hooks.notices.getSnapshot()).toBeNull()
      await pick()
      expect(opened()).toBe(1)
      expect(input(OTHER)).toMatchObject({ draft: '', imageIds: [] })
      expect(b.sessionFake.prompt).toHaveBeenCalledTimes(1)
      await b.runtime.dispose()
    })

    it.each<[string, (answer: PromiseWithResolvers<PromptResult>) => void]>([
      ['fails', (answer) => { answer.reject(new Error('connection lost')) }],
      ['is cancelled', (answer) => {
        answer.resolve({ ok: false, error: { code: 'cancelled', message: 'cancelled', details: {} } } as unknown as PromptResult)
      }],
    ])('releases the switch when the send %s, and carries the draft and images', async (_name, settle) => {
      const { b, input, imageIds, answer, pick, opened } = await sendingBench()
      await expect(pick()).rejects.toThrow('a send is in flight')
      settle(answer)
      await vi.waitFor(() => { expect(input(ROOT).phase).toBe('plain') })
      expect(input(ROOT)).toMatchObject({ draft: 'look at this', imageIds })
      await pick()
      expect(opened()).toBe(1)
      expect(input(ROOT)).toMatchObject({ draft: '', imageIds: [] })
      expect(input(OTHER)).toMatchObject({ draft: 'look at this', imageIds })
      await b.runtime.dispose()
    })

    it('lets a second pick leave a send that does not settle, without moving its content', async () => {
      const { b, input, imageIds, answer, pick, opened } = await sendingBench()
      await expect(pick()).rejects.toThrow('a send is in flight')
      await pick()
      expect(opened()).toBe(1)
      expect(input(OTHER)).toMatchObject({ draft: '', imageIds: [] })
      answer.reject(new Error('connection lost'))
      await vi.waitFor(() => { expect(input(ROOT).phase).toBe('plain') })
      expect(input(ROOT)).toMatchObject({ draft: 'look at this', imageIds })

      // The second pick released that send only: the next one is guarded again.
      b.sessionFake.prompt.mockImplementationOnce(() => new Promise(() => {}))
      b.inputApi(ROOT).actions.submit()
      await expect(pick()).rejects.toThrow('a send is in flight')
      expect(opened()).toBe(1)
      await b.runtime.dispose()
    })

    it('clears the stored draft of a send that succeeds after the user left', async () => {
      const { b, input, answer, pick, opened } = await sendingBench()
      const { instance, injected } = b.conversationApi(ROOT)
      injected.bindDraftMirror(instance.actions.setDraft)
      expect(instance.store.getSnapshot().draft).toBe('look at this')
      await expect(pick()).rejects.toThrow('a send is in flight')
      await pick()
      expect(opened()).toBe(1)
      answer.resolve({ ok: true, value: { accepted: true } })
      await vi.waitFor(() => { expect(input(ROOT).phase).toBe('plain') })
      expect(instance.store.getSnapshot().draft).toBe('')
      await b.runtime.dispose()
    })

    it('refuses a pick whose connection was pending when the send started, and drops superseded picks', async () => {
      const b = await bench()
      const FIRST = 'first-target' as SessionId
      for (const id of [FIRST, OTHER]) await b.runtime.sessions.add({ id }, { current: false })
      const first = Promise.withResolvers<SessionId>(), second = Promise.withResolvers<SessionId>()
      b.runtime.workspaces.stub('connectWorkspace', id => id === 'workspace-8' ? first.promise : second.promise)
      const resident = b.residentApi(ROOT)
      const picks = [resident.selectWorkspace('workspace-8' as never), resident.selectWorkspace('workspace-9' as never)]
      b.inputApi(ROOT).actions.setDraft('look at this')
      b.sessionFake.prompt.mockImplementationOnce(() => new Promise(() => {}))
      b.inputApi(ROOT).actions.submit()
      second.resolve(OTHER)
      await expect(picks[1]).rejects.toThrow('a send is in flight')
      first.resolve(FIRST)
      await picks[0]
      expect(b.runtime.sessions.calls.filter(c => c.method === 'open')).toEqual([])
      await b.runtime.dispose()
    })

    it('guards a claimed command until it settles', async () => {
      const b = await bench()
      await b.runtime.sessions.add({ id: OTHER }, { current: false })
      b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(OTHER))
      const input = () => b.inputApi(ROOT).state.getSnapshot() as InputState
      const { actions } = b.inputApi(ROOT)
      actions.setDraft('/goal')
      const outcome = Promise.withResolvers<{ kind: 'error'; text: string }>()
      b.runtime.sessions.scope(ROOT)!.bail('slash/input-begin-command', {
        claim: { token: '/goal ', submit: () => outcome.promise },
        span: { start: 0, end: 5, draftRev: input().draftRev },
      } as never)
      actions.setDraft('/goal ship it')
      actions.submit()
      expect(input().phase).toBe('submitting')
      const pick = () => b.residentApi(ROOT).selectWorkspace('workspace-9' as never)
      const { notices } = b.composerApi(ROOT).hooks
      await expect(pick()).rejects.toThrow('a send is in flight')
      const refusal = notices.getSnapshot()
      actions.setDraft('/goal ship it now')
      expect(refusal).not.toBeNull()
      expect(notices.getSnapshot()).toBe(refusal)
      actions.setDraft('/goal ship it')
      outcome.resolve({ kind: 'error', text: 'refused' })
      await vi.waitFor(() => { expect(input().phase).toBe('claimed') })
      // The command's own error replaces the refusal and stays.
      expect(notices.getSnapshot()).toMatchObject({ level: 'error', text: 'refused' })
      await pick()
      expect((b.inputApi(OTHER).state.getSnapshot() as InputState).draft).toBe('/goal ship it')
      await b.runtime.dispose()
    })
  })

  it('stores a moved draft when the target view first binds its mirror', async () => {
    const b = await bench()
    const OTHER = 'unmounted-target' as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(OTHER))
    b.inputApi(ROOT).actions.setDraft('moved text')
    await b.residentApi(ROOT).selectWorkspace('workspace-9' as never)
    const { instance, injected } = b.conversationApi(OTHER)
    injected.bindDraftMirror(instance.actions.setDraft)
    expect(instance.store.getSnapshot().draft).toBe('moved text')
    await b.runtime.dispose()
  })

  it('moves a reference as the text that still sends it', async () => {
    const b = await bench()
    const OTHER = 'reference-target' as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(OTHER))
    const input = (id: SessionId) => b.inputApi(id).state.getSnapshot() as InputState
    b.inputApi(ROOT).actions.setDraft('@res')
    b.runtime.sessions.scope(ROOT)!.bail('slash/input-insert-reference', {
      reference: { source: 'reference', ref: 'notes', label: 'Research', clipboardText: '@[Research](notes)' },
      span: { start: 0, end: 4, draftRev: input(ROOT).draftRev },
    } as never)
    expect(input(ROOT)).toMatchObject({ draft: '@Research ', occurrences: [{ ref: 'notes' }] })
    await b.residentApi(ROOT).selectWorkspace('workspace-9' as never)
    expect(input(OTHER).draft).toBe('@[Research](notes) ')
    expect(input(ROOT).draft).toBe('')
    await b.runtime.dispose()
  })

  it.each(['text', 'image', 'stored text'])('selectWorkspace keeps both drafts when the target already holds %s', async (kind) => {
    const b = await bench()
    const OTHER = `occupied-${kind}` as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    b.runtime.workspaces.stub('connectWorkspace', () => Promise.resolve(OTHER))
    const input = (id: SessionId) => b.inputApi(id).state.getSnapshot() as InputState
    b.inputApi(ROOT).actions.setDraft('source text')
    if (kind === 'text') b.inputApi(OTHER).actions.setDraft('target text')
    if (kind === 'image') b.composerApi(OTHER).addImages!([new File([Uint8Array.of(1)], 'pixel.png', { type: 'image/png' })])
    // Written by an earlier page: the target's view has not mounted, so its composer has not read it yet.
    if (kind === 'stored text') b.conversationApi(OTHER).instance.actions.setDraft('target text')
    const before = input(OTHER)
    await b.residentApi(ROOT).selectWorkspace('workspace-9' as never)
    expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [OTHER] })
    expect(input(ROOT).draft).toBe('source text')
    expect(input(OTHER)).toMatchObject({ draft: before.draft, imageIds: before.imageIds })
    if (kind === 'stored text') expect(b.conversationApi(OTHER).instance.store.getSnapshot().draft).toBe('target text')
    await b.runtime.dispose()
  })

  it('scopedConversation fails loud when the session resolves no scope', async () => {
    const b = await bench()
    // The chat-view inject resolves the scoped conversation service at inject
    // time: an unlisted session hits the scope() === undefined throw directly.
    const entry = b.entryOf('conversation.view')
    const injectFn = entry.inject as unknown as (sessionId: SessionId, actions: unknown) => unknown
    expect(() => injectFn('never-listed' as SessionId, {})).toThrow(/resolved no scope/)
    await b.runtime.dispose()
  })

  it('views read face projects the ring ledger (subscribe/version through ctx.slots)', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    const before = injected.views.version()
    const listener = vi.fn()
    const unsub = injected.views.subscribe(listener)
    // A second ring rider (what ui-trajectory does in production).
    const off = b.slots.register(
      { name: 'conversation.view', id: 'chat2', order: 5, label: 'X' } as never, (() => null) as never)
    await Promise.resolve() // ledger notifications batch per microtask
    expect(listener).toHaveBeenCalled()
    expect(injected.views.version()).toBeGreaterThan(before)
    expect(injected.views.list().map(v => v.id)).toEqual(['chat', 'chat2'])
    // Label falls back to the id when a rider declares none.
    const off2 = b.slots.register(
      { name: 'conversation.view', id: 'bare', order: 6 } as never, (() => null) as never)
    expect(injected.views.list().map(v => v.label)).toEqual(['Chat', 'X', 'bare'])
    off()
    off2()
    unsub()
    await b.runtime.dispose()
  })
})

describe('details inject API', () => {
  it('details opens native files relative to the session and clears its shared preview on close', async () => {
    const b = await bench()
    try {
      const entry = b.entryOf('details')
      const conv = b.runtime.storeOf('conversation.session', ROOT)
      const details = b.runtime.storeOf('details', ROOT) as ChatInstance
      expect(details).toBe(conv)
      const injected = (entry.inject as unknown as (sessionId: SessionId, actions: ChatActions) => DetailsInjected)(
        ROOT, details.actions)
      expect(Object.keys(injected)).toEqual(['openNativeFile', 'closeDetails'])
      details.actions.setPreview({ path: 'src/a.ts' })
      await injected.openNativeFile!('src/a.ts')
      expect(b.runtime.workspaces.calls).toContainEqual({ method: 'openPath', args: ['/proj/src/a.ts'] })
      expect(details.store.getSnapshot().preview).toEqual({ path: 'src/a.ts' })
      injected.closeDetails()
      expect(details.store.getSnapshot().preview).toBeNull()
      expect(b.layoutFake.closeDetails).toHaveBeenCalledTimes(1)
    } finally {
      await b.runtime.dispose()
    }
  })
})

/** A completed turn with a visible assistant row and an exact durable start address. */
function revealChat(startSeq: number) {
  const turn = startSeq + 1
  return chatSnapshotFixture({
    nodes: [{ kind: 'assistant', seq: startSeq + 2, time: 1, turn, step: 1, blocks: [{ kind: 'text', text: 'visible result' }] }],
    turnTimings: new Map([[turn, { startTime: 1, endTime: 2 }]]),
    turnEnds: new Map([[turn, startSeq + 1]]),
  })
}

describe('cross-view reveal ownership and optional preview', () => {
  it('reveals the exact loaded turn and selects Chat, declining an absent binding', async () => {
    const b = await bench()
    try {
      await b.runtime.sessions.updateSnapshot(ROOT, (draft) => {
        draft.chat = revealChat(100)
        draft.openState = 'open'
        draft.hasMore = false
      })
      const { instance, injected } = b.conversationApi(ROOT)
      instance.actions.setView('outline')
      expect(await injected.revealTurn!(100)).toBe(true)
      expect(instance.store.getSnapshot()).toMatchObject({ view: 'chat', reveal: { nodeKey: 'fixture:assistant:102' } })
      await b.runtime.sessions.remove(ROOT)
      expect(await injected.revealTurn!(100)).toBe(false)
    } finally { await b.runtime.dispose() }
  })

  it.each(['cancelled', 'switched', 'replaced', 'superseded'] as const)(
    'a pending older-page reveal cannot navigate after its ownership is %s', async (reason) => {
      const b = await bench()
      try {
        await b.runtime.sessions.updateSnapshot(ROOT, (draft) => {
          draft.chat = revealChat(100)
          draft.openState = 'open'
          draft.hasMore = true
        })
        const { instance, injected } = b.conversationApi(ROOT)
        instance.actions.setView('outline')
        let finishPage: () => void = () => {}
        const page = new Promise<void>((resolve) => { finishPage = resolve })
        b.sessionFake.loadOlder.mockReturnValueOnce(page)
        const pending = injected.revealTurn!(0)
        expect(b.sessionFake.loadOlder).toHaveBeenCalledOnce()
        if (reason === 'cancelled') injected.cancelRevealTurn!()
        if (reason === 'switched') await b.runtime.sessions.setCurrent(undefined)
        if (reason === 'replaced') {
          await b.runtime.sessions.remove(ROOT)
          await b.runtime.sessions.add({ id: ROOT })
        }
        if (reason === 'superseded') expect(await injected.revealTurn!(100)).toBe(true)
        if (reason !== 'replaced') await b.runtime.sessions.updateSnapshot(ROOT, (draft) => { draft.chat = revealChat(0) })
        finishPage()
        expect(await pending).toBe(false)
        expect(instance.store.getSnapshot().view).toBe(reason === 'superseded' ? 'chat' : 'outline')
        expect(instance.store.getSnapshot().reveal).toEqual(reason === 'superseded' ? { nodeKey: 'fixture:assistant:102' } : undefined)
      } finally { await b.runtime.dispose() }
    },
  )

  it('checks cancellation again after locating an already-loaded row', async () => {
    const b = await bench()
    try {
      await b.runtime.sessions.updateSnapshot(ROOT, (draft) => { draft.chat = revealChat(0); draft.openState = 'open' })
      const { instance, injected } = b.conversationApi(ROOT)
      const pending = injected.revealTurn!(0)
      injected.cancelRevealTurn!()
      expect(await pending).toBe(false)
      expect(instance.store.getSnapshot().reveal).toBeUndefined()
    } finally { await b.runtime.dispose() }
  })

  it('previews supported documents, falls back to the native opener, and clears previews when inspecting a call', async () => {
    const b = await bench()
    try {
      const supports = vi.fn((path: string) => path.endsWith('.md'))
      b.runtime.provide('chatFilePreview', { supports })
      const { instance, injected } = b.chatViewApi(ROOT)
      await injected.openFile('report.md')
      expect(instance.store.getSnapshot().preview).toEqual({ path: 'report.md' })
      expect(b.layoutFake.openDetails).toHaveBeenCalledOnce()
      expect(b.runtime.workspaces.calls.filter(call => call.method === 'openPath')).toHaveLength(0)
      await injected.openFile('archive.zip')
      expect(b.runtime.workspaces.calls).toContainEqual({ method: 'openPath', args: ['/proj/archive.zip'] })
      expect(supports.mock.calls).toEqual([['report.md'], ['archive.zip']])
      injected.openDetails({ turnSeq: 2, callId: 'c1' })
      expect(instance.store.getSnapshot()).toMatchObject({ preview: null, selection: { turnSeq: 2, callId: 'c1' } })
    } finally { await b.runtime.dispose() }
  })
})
