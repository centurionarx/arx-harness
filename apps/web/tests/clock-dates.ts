/**
 * Remove what the capture date adds to English message clocks. The app shows a
 * bare clock for a message from today, `M/D` before the clock for an earlier
 * day of this year, and `Y-M-D` before the clock for another year.
 *
 * - The day the test started is removed only once that day is over: a run that
 *   crosses midnight reads its own messages back as yesterday's. Before
 *   midnight the label stays, because a dated message from today is a defect.
 * - A label with a year loses the year, so the day of a committed fixture stays
 *   in the golden and reads the same after the year changes.
 * @param snapshot - aria text whose clocks are already `{{clock}}`.
 * @param started - when the test started, before it recorded any message.
 * @param now - the capture instant.
 * @returns the snapshot with date labels that do not depend on `now`.
 */
export function normalizeClockDates(snapshot: string, started: Date, now: Date): string {
  let dated = snapshot
  if (now.toDateString() !== started.toDateString()) {
    const [year, month, day] = [started.getFullYear(), started.getMonth() + 1, started.getDate()]
    const label = year === now.getFullYear() ? `${month}/${day}` : `${year}-${month}-${day}`
    dated = dated.replace(new RegExp(`(?<!\\d)${label} (?=\\{\\{clock\\}\\})`, 'g'), '')
  }
  return dated.replace(/(?<!\d)\d{4}-(\d{1,2})-(\d{1,2})(?= \{\{clock\}\})/g, '$1/$2')
}
