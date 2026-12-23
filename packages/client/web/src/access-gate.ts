/**
 * Admission of a browser to the local harness launch. The access link carries a
 * one-use code in its fragment. The boot page asks for that link before any
 * client plugin loads, and a dialog asks for it when the harness restarts under
 * an open tab.
 * @module @arx-ai/arx-client-web/src/access-gate
 */
import {
  ACCESS_ENDED_EVENT, launchAccessState, redeemLinkCode, showLinkInTerminal, STORAGE_KEY,
} from '@arx-ai/arx-client-connection/src/client/launch-access.ts'
import type { BootPage } from './boot-page.ts'
import css from './boot-page.module.css'

/** Why the page asks for a link. */
type Reason = 'missing' | 'spent' | 'unknown' | 'blocked' | 'refused' | 'unreachable'

/** The Host owns the language preference and answers nothing before access, so the browser language decides. */
const COPY = {
  en: {
    title: 'This browser does not have access',
    missing: 'Each time arx starts, only a browser that opens its access link can use it. Paste the link shown in the terminal where arx is running.',
    spent: 'This link was already used, and each link works only once. If you did not use it, another program on this computer may have: restart arx to end all access.',
    unknown: 'This link does not belong to the running arx. A link stops working when arx restarts.',
    blocked: 'The link was accepted, but this browser did not keep the access. Allow cookies and site data for this address, then use a new link.',
    refused: 'arx does not accept this address. Open the address of the access link, or start arx with --trusted-host and the name used here.',
    unreachable: 'arx did not answer. Check that it is still running.',
    field: 'Access link',
    submit: 'Open arx',
    show: 'Show a link in the terminal',
    shown: 'The link is in the terminal where arx is running.',
    wait: 'A link was shown moments ago. Look in the terminal, or try again in a few seconds.',
  },
  pt: {
    title: 'Este navegador não tem acesso',
    missing: 'A cada início do arx, só o navegador que abre o link de acesso pode usá-lo. Cole o link mostrado no terminal em que o arx está rodando.',
    spent: 'Este link já foi usado, e cada link vale uma só vez. Se não foi você, outro programa deste computador pode ter usado: reinicie o arx para encerrar todos os acessos.',
    unknown: 'Este link não é do arx que está rodando. Um link deixa de valer quando o arx reinicia.',
    blocked: 'O link foi aceito, mas este navegador não guardou o acesso. Permita cookies e dados do site para este endereço e use um link novo.',
    refused: 'O arx não aceita este endereço. Abra o endereço do link de acesso ou inicie o arx com --trusted-host e o nome usado aqui.',
    unreachable: 'O arx não respondeu. Confira se ele ainda está rodando.',
    field: 'Link de acesso',
    submit: 'Abrir o arx',
    show: 'Mostrar um link no terminal',
    shown: 'O link está no terminal em que o arx está rodando.',
    wait: 'Um link foi mostrado há instantes. Veja o terminal ou tente de novo em alguns segundos.',
  },
} as const

/** Names the dialog by the heading of the request. */
const TITLE_ID = 'arx-access-title'

/** Take the code out of an access link, or accept a bare code. A tunnel may serve another port, so the address is ignored. */
function codeOf(text: string): string {
  return /[#&]access=([^&\s]+)/.exec(text)?.[1] ?? text.trim()
}

function hasFragmentCode(): boolean {
  return /[#&]access=/.test(location.hash)
}

/** Read the code from the address and remove it, so it stays out of history, bookmarks, and copied addresses. */
function takeFragmentCode(): string | undefined {
  if (!hasFragmentCode()) return undefined
  const code = codeOf(location.hash)
  history.replaceState(history.state, '', location.pathname + location.search)
  return code
}

/**
 * Redeem a code when one is given, then ask the server whether both halves work.
 * An already used code is not an error for a browser that has access.
 */
async function attempt(code: string | undefined): Promise<Reason | undefined> {
  try {
    const outcome = code === undefined ? undefined : await redeemLinkCode(code)
    const state = await launchAccessState()
    if (state === 'current') return undefined
    return outcome === 'granted' ? 'blocked' : outcome ?? state
  } catch {
    // fetch rejects only when no response arrived, and the exchange answers carry fixed bodies.
    return 'unreachable'
  }
}

/**
 * Wait until this browser may use the running harness.
 * @param page - surface that shows the request for a link: the boot page, or a dialog over the application.
 * @param signal - ends the wait when the boot is disposed.
 * @returns after access is confirmed, or after the abort.
 */
export async function admitLaunch(page: Pick<BootPage, 'showContent' | 'showLoading'>, signal: AbortSignal): Promise<void> {
  let first: Reason | undefined
  // A link may open in this tab while the server still answers, before the listeners below exist.
  do first = await attempt(takeFragmentCode())
  while (hasFragmentCode() && !signal.aborted)
  if (first === undefined || signal.aborted) return
  const copy = navigator.language.toLowerCase().startsWith('pt') ? COPY.pt : COPY.en

  const form = document.createElement('form')
  form.className = css.access ?? ''
  form.lang = copy === COPY.pt ? 'pt-BR' : 'en'
  form.dataset.arxAccess = ''
  const title = document.createElement('h1')
  title.className = css.accessTitle ?? ''
  title.id = TITLE_ID
  title.textContent = copy.title
  const status = document.createElement('p')
  status.className = css.accessText ?? ''
  status.setAttribute('role', 'status')
  const label = document.createElement('label')
  label.className = css.accessText ?? ''
  label.textContent = copy.field
  const field = document.createElement('input')
  field.className = css.accessField ?? ''
  field.type = 'text'
  field.required = true
  field.autocomplete = 'off'
  field.spellcheck = false
  label.append(field)
  const submit = document.createElement('button')
  submit.className = css.accessButton ?? ''
  submit.type = 'submit'
  submit.textContent = copy.submit
  const show = document.createElement('button')
  show.className = css.accessButton ?? ''
  show.type = 'button'
  show.textContent = copy.show
  form.append(title, status, label, submit, show)

  const report = (reason: Reason): void => {
    form.dataset.arxAccess = reason
    status.textContent = copy[reason]
  }
  report(first)
  page.showContent(form)
  field.focus()

  const waiting = new AbortController()
  await new Promise<void>((resolve) => {
    const listening = { signal: waiting.signal }
    const enter = async (code: string | undefined): Promise<void> => {
      const reason = await attempt(code)
      if (reason === undefined) resolve()
      // Another tab's storage change must not replace the explanation of this tab's own attempt.
      else if (code !== undefined) report(reason)
    }
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      const code = codeOf(field.value)
      field.value = ''
      void enter(code)
    })
    show.addEventListener('click', () => {
      void showLinkInTerminal().then(
        (outcome) => {
          if (outcome === 'refused') report(outcome)
          else status.textContent = copy[outcome]
        },
        () => { report('unreachable') },
      )
    })
    // Opening the link in this same tab changes only the fragment and does not reload the page.
    window.addEventListener('hashchange', () => {
      const code = takeFragmentCode()
      if (code !== undefined) void enter(code)
    }, listening)
    // Another tab of this address redeemed a link.
    window.addEventListener('storage', (event) => { if (event.key === STORAGE_KEY) void enter(undefined) }, listening)
    signal.addEventListener('abort', () => { resolve() }, listening)
  })
  waiting.abort()
  page.showLoading()
}

/**
 * Ask for a link again when an open tab loses access or opens a new link. The
 * application stays mounted under a dialog, so unsent text survives; its own
 * reconnect loop resumes once the browser has access.
 * @param signal - ends the watch and any open dialog when the boot is disposed.
 */
export function watchLaunch(signal: AbortSignal): void {
  let asking = false
  const ask = (): void => {
    if (asking) return
    asking = true
    // One dialog per request: a removed dialog stays marked as open, and showModal() rejects it.
    const dialog = document.createElement('dialog')
    dialog.className = css.accessDialog ?? ''
    dialog.setAttribute('aria-labelledby', TITLE_ID)
    // The browser may close a modal dialog on Escape; nothing below it works without access.
    dialog.addEventListener('close', () => { if (dialog.isConnected) dialog.showModal() })
    void admitLaunch({
      showContent: (content) => {
        dialog.append(content)
        document.body.append(dialog)
        dialog.showModal()
      },
      showLoading: () => { dialog.remove() },
    }, signal).finally(() => { asking = false })
  }
  window.addEventListener(ACCESS_ENDED_EVENT, ask, { signal })
  window.addEventListener('hashchange', () => { if (hasFragmentCode()) ask() }, { signal })
}
