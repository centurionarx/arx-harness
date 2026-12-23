/**
 * Remove what the capture date adds to English message clocks. The app shows a
 * bare clock for a message from today, `M/D` before the clock for an earlier
 * day of this year, and `Y-M-D` before the clock for another year.
 *
 * - The day of `oldest` is removed only once that day is over: a run that
 *   crosses midnight reads its own messages back as yesterday's. Until then the
 *   label stays, because a dated message from today is a defect.
 * - A label from another year loses the year, so the day of a committed fixture
 *   stays in the golden and reads the same after the year changes. A label with
 *   the current year stays, because the app omits that year.
 * @param snapshot - aria text whose clocks are already `{{clock}}`.
 * @param oldest - the earliest date this run gives a message that has no recorded date.
 * @param now - the capture instant.
 * @returns the snapshot with date labels that do not depend on `now`.
 */
export function normalizeClockDates(snapshot: string, oldest: Date, now: Date): string {
  let dated = snapshot
  if (now.toDateString() !== oldest.toDateString()) {
    const [year, month, day] = [oldest.getFullYear(), oldest.getMonth() + 1, oldest.getDate()]
    const label = year === now.getFullYear() ? `${month}/${day}` : `${year}-${month}-${day}`
    dated = dated.replace(new RegExp(`(?<!\\d)${label} (?=\\{\\{clock\\}\\})`, 'g'), '')
  }
  return dated.replace(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?= \{\{clock\}\})/g,
    (label, year, month, day) => Number(year) === now.getFullYear() ? label : `${month}/${day}`)
}
