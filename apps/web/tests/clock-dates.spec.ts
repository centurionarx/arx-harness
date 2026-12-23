import { describe, expect, it } from 'vitest'
import { normalizeClockDates } from './clock-dates.ts'

describe('normalizeClockDates', () => {
  const evening = new Date(2026, 11, 22, 23, 59)
  const afterMidnight = new Date(2026, 11, 23, 0, 0)

  it('drops the day of the run once it is over', () => {
    expect(normalizeClockDates('- text: hi 12/22 {{clock}} and {{clock}}', evening, afterMidnight))
      .toBe('- text: hi {{clock}} and {{clock}}')
  })

  it('drops the day of the run once its year is over', () => {
    expect(normalizeClockDates('hi 2026-12-31 {{clock}}', new Date(2026, 11, 31, 23, 59), new Date(2027, 0, 1)))
      .toBe('hi {{clock}}')
  })

  it('keeps the day of the run while it lasts', () => {
    expect(normalizeClockDates('hi 12/22 {{clock}}', new Date(2026, 11, 22, 8), evening)).toBe('hi 12/22 {{clock}}')
  })

  it('keeps the day of an older message across midnight', () => {
    expect(normalizeClockDates('hi 7/25 {{clock}}', evening, afterMidnight)).toBe('hi 7/25 {{clock}}')
    // The day of the run, 2/22, ends the label 12/22.
    expect(normalizeClockDates('hi 12/22 {{clock}}', new Date(2027, 1, 22, 23, 59), new Date(2027, 1, 23)))
      .toBe('hi 12/22 {{clock}}')
  })

  it('reads an older message the same after the year changes', () => {
    const later = new Date(2027, 6, 25, 23, 59)
    expect(normalizeClockDates('hi 2026-7-25 {{clock}}', later, later)).toBe('hi 7/25 {{clock}}')
    // Crossing the anniversary must not drop the label either.
    expect(normalizeClockDates('hi 2026-7-25 {{clock}}', later, new Date(2027, 6, 26))).toBe('hi 7/25 {{clock}}')
  })

  it('keeps a label that names the current year', () => {
    expect(normalizeClockDates('hi 2026-7-25 {{clock}}', evening, afterMidnight)).toBe('hi 2026-7-25 {{clock}}')
  })

  it('leaves dates without a clock alone', () => {
    expect(normalizeClockDates('released 2026-7-25, 12/22 done', evening, afterMidnight))
      .toBe('released 2026-7-25, 12/22 done')
  })
})
