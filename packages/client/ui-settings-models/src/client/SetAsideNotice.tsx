/**
 * The notice for stored provider entries that fail their namespace schema.
 * The Host does not use such an entry as stored and refuses every write to
 * the namespace while the document keeps it, and the entry can be absent from
 * every layer the page renders rows from. This notice names each entry by its
 * document path and removes all of them in one confirmed action: the Host
 * validates the stored section whole, so removing one of several is refused
 * like any other write. The confirmation dialog lists the same entries the
 * confirmed write removes. The owner mounts the notice only while there is an
 * entry, so the dialog ends with the entries; while it stays mounted, a change
 * of the listed entries clears the failure text, which answered the earlier list.
 */

import { useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Modal } from '@arx-ai/arx-client-ui-primitives'
import type { SetAsideEntries, SetAsideRemovalFailure } from './store.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/** Props of {@link SetAsideNotice}. */
export interface SetAsideNoticeProps {
  /** The entries to name, by namespace; the owner passes at least one. */
  entries: readonly SetAsideEntries[]
  /** Whether the settings provider accepts writes. */
  writable: boolean
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Remove every listed entry; resolves to the failure, or undefined once removed. */
  onRemove: () => Promise<SetAsideRemovalFailure | undefined>
  /** The element that takes focus when the dialog closes after the notice is gone. */
  returnFocus: () => HTMLElement | null
}

/**
 * Render the notice and its confirmed removal.
 * @param props - the entries, write availability, copy, and the removal callback.
 * @returns the notice.
 */
export function SetAsideNotice(props: SetAsideNoticeProps): ReactNode {
  const { entries, writable, t } = props
  const [confirming, setConfirming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [failure, setFailure] = useState<SetAsideRemovalFailure | undefined>(undefined)
  const addresses = entries.flatMap(({ ns, paths }) => paths.map(path => [ns, ...path].join('.')))
  const [listed, setListed] = useState(addresses.join('\n'))
  if (listed !== addresses.join('\n')) {
    setListed(addresses.join('\n'))
    setFailure(undefined)
  }

  const close = (): void => {
    if (removing) return
    setConfirming(false)
    setFailure(undefined)
  }

  const confirm = (): void => {
    setRemoving(true)
    setFailure(undefined)
    void props.onRemove()
      .then((outcome) => {
        if (outcome === undefined) setConfirming(false)
        else setFailure(outcome)
      })
      .finally(() => { setRemoving(false) })
  }

  const list = (
    <ul className={styles['setAsideList']}>
      {addresses.map(address => <li key={address}><code>{address}</code></li>)}
    </ul>
  )

  return (
    <div className={styles['setAside']} role="group" aria-label={t('setAsideTitle')}>
      <p className={styles['notice']}>{t('setAsideIntro')}</p>
      {list}
      <p className={styles['advancedHint']}>{t('setAsideEffect')}</p>
      <button
        type="button"
        className={styles['dangerButton']}
        disabled={!writable}
        onClick={() => { setConfirming(true) }}
      >
        {t('setAsideRemove')}
      </button>
      <Modal
        open={confirming}
        onClose={close}
        title={t('setAsideConfirmTitle')}
        closeLabel={t('close')}
        description={t('setAsideConfirmDescription')}
        className={styles['deleteDialog'] as string}
        returnFocus={props.returnFocus}
        footer={(
          <>
            <Button variant="outline" autoFocus disabled={removing} onClick={close}>
              {t('cancel')}
            </Button>
            <Button
              variant="outline"
              className={styles['deleteConfirm']}
              disabled={removing}
              onClick={confirm}
            >
              {t(removing ? 'setAsideRemoving' : 'setAsideRemove')}
            </Button>
          </>
        )}
      >
        <div className={styles['setAsideDialogList']}>{list}</div>
        {failure === undefined
          ? null
          : <p className={styles['error']} role="alert">{failureText(failure, t)}</p>}
      </Modal>
    </div>
  )
}

function failureText(failure: SetAsideRemovalFailure, t: SetAsideNoticeProps['t']): string {
  switch (failure.kind) {
    case 'conflict': return t('setAsideConflict')
    case 'rejected': return t('setAsideRejected')
    case 'failed': return failure.message
    /* v8 ignore next -- closed-union default only defends future source widening */
    default: return assertNever(failure)
  }
}

/* v8 ignore next 3 -- closed-union default only defends future source widening */
function assertNever(_value: never): never {
  throw new Error('unexpected set-aside removal failure')
}
