// MessageText is the literal-text primitive for user and steering content; assistant output uses MarkdownText.
// It renders inline, so a message can alternate text runs with reference chips on one line.

import css from './MessageText.module.css'

export function MessageText({ text }: { text: string }) {
  return <span className={css.text}>{text}</span>
}
