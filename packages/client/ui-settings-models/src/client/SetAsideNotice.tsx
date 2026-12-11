/**
 * The notice for stored provider entries that fail their namespace schema.
 * The Host does not use such an entry as stored and refuses every write to
 * the namespace while the document keeps it, and the entry can be absent from
 * every layer the page renders rows from. This notice names each entry by its
 * document path and removes all of them in one confirmed action: the Host
 * validates the stored section whole, so removing one of several is refused
 * like any other write.
 */

import { useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Modal } from '@arx-ai/arx-client-ui-primitives'
import type { SetAsideEntries } from './store.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/** Props of {@link SetAsideNotice}. */
export interface SetAsideNoticeProps {
  /** The entries to name, by namespace; the notice renders nothing for an empty list. */
  entries: readonly SetAsideEntries[]
  /** Whether the settings provider accepts writes. */
  writable: boolean
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Remove every listed entry; resolves to a failure message, or undefined once removed. */
  onRemove: () => Promise<string | undefined>
}

/**
 * Render the notice and its confirmed removal.
 * @param props - the entries, write availability, copy, and the removal callback.
 * @returns the notice, or null when no entry is set aside.
 */
export function SetAsideNotice(props: SetAsideNoticeProps): ReactNode {
  const { entries, writable, t } = props
  const [confirming, setConfirming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  // After the hooks: the dialog state must not depend on whether a list is shown.
  if (entries.length === 0) return null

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

  return (
    <div className={styles['setAside']} role="alert" aria-label={t('setAsideTitle')}>
      <p className={styles['notice']}>{t('setAsideIntro')}</p>
      <ul className={styles['setAsideList']}>
        {entries.flatMap(({ ns, paths }) => paths.map((path) => {
          const address = [ns, ...path].join('.')
          return <li key={address}><code>{address}</code></li>
        }))}
      </ul>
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
        {failure === undefined ? null : <p className={styles['error']}>{failure}</p>}
      </Modal>
    </div>
  )
}
