// Calendar math on local YYYY-MM-DD days: the week strip, the Days view's span, the month grid (Monday first) and the hours a day's clock spans.
import { dayOf } from '../model'
import { addDays, weekDays } from '../summary'

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const

/** Noon, so stepping and weekday reads never land on a skipped or repeated hour. */
const noon = (day: string): Date => new Date(`${day}T12:00:00`)

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 0 for Monday to 6 for Sunday. */
export const weekdayOf = (day: string): number => (noon(day).getDay() + 6) % 7

/** "Sat 5 Dec", with the year when it is not this year's. */
export function dayLabel(day: string, today: string): string {
  const d = noon(day)
  const label = `${WEEKDAYS[weekdayOf(day)]} ${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}`
  return day.slice(0, 4) === today.slice(0, 4) ? label : `${label} ${d.getFullYear()}`
}

/** "Today", "Yesterday", or the day's label. */
export function dayName(day: string, today: string): string {
  if (day === today) return 'Today'
  if (day === addDays(today, -1)) return 'Yesterday'
  return dayLabel(day, today)
}

export type StripDay = { day: string; letter: string; date: number; dots: number; today: boolean; selected: boolean }

/** Monday to Sunday around `selected`; up to three dots for the entries a day has. */
export function weekStrip(selected: string, today: string, counts: Readonly<Record<string, number>>): StripDay[] {
  return weekDays(selected).map((day, i) => ({
    day,
    letter: WEEKDAYS[i][0],
    date: noon(day).getDate(),
    dots: Math.min(3, counts[day] ?? 0),
    today: day === today,
    selected: day === selected
  }))
}

/** How many days the Days view shows: a rolling 1, 2 or 3, or the week. */
export const SPANS = [1, 2, 3, 7] as const
export type Span = (typeof SPANS)[number]
export const isSpan = (value: unknown): value is Span => SPANS.includes(value as Span)

/** The days a span shows, oldest first: 1 to 3 end on `day`; 7 is the week holding it, Monday to Sunday. */
export const spanDays = (day: string, span: Span): string[] =>
  span === 7 ? weekDays(day) : Array.from({ length: span }, (_, i) => addDays(day, i - span + 1))

/** The day ←/→ lead to: a whole span away, so windows follow one another without a gap. */
export const stepSpan = (day: string, span: Span, dir: -1 | 1): string => addDays(day, dir * span)

/** "Sat 5 – Mon 7 Dec" for a few days, "30 Nov – 6 Dec" for a week; the start leaves out the month and year the end repeats, and a year shows when not this year's. */
export function spanTitle(days: readonly string[], today: string): string {
  const first = days[0]
  const last = days[days.length - 1]
  if (first === last) return dayLabel(first, today)
  const weekday = days.length < 7
  const part = (day: string, month: boolean, year: boolean): string => {
    const d = noon(day)
    const parts = [String(d.getDate())]
    if (weekday) parts.unshift(WEEKDAYS[weekdayOf(day)])
    if (month) parts.push(MONTHS[d.getMonth()].slice(0, 3))
    if (year) parts.push(String(d.getFullYear()))
    return parts.join(' ')
  }
  const thisYear = today.slice(0, 4)
  const sameYear = first.slice(0, 4) === last.slice(0, 4)
  const start = part(first, first.slice(0, 7) !== last.slice(0, 7), !sameYear && first.slice(0, 4) !== thisYear)
  return `${start} – ${part(last, true, last.slice(0, 4) !== thisYear)}`
}

/** YYYY-MM of a day. */
export const monthOf = (day: string): string => day.slice(0, 7)

export function addMonths(month: string, n: number): string {
  const [year, m] = month.split('-').map(Number)
  const index = year * 12 + m - 1 + n
  return `${Math.floor(index / 12)}-${pad2((index % 12) + 1)}`
}

/** "December 2026" */
export function monthTitle(month: string): string {
  const [year, m] = month.split('-').map(Number)
  return `${MONTHS[m - 1]} ${year}`
}

/** The month's weeks, Monday first; null pads the days of the months around it. */
export function monthGrid(month: string): (string | null)[][] {
  const [year, m] = month.split('-').map(Number)
  const length = new Date(year, m, 0).getDate()
  const cells: (string | null)[] = Array.from({ length: weekdayOf(`${month}-01`) }, () => null)
  for (let d = 1; d <= length; d++) cells.push(`${month}-${pad2(d)}`)
  while (cells.length % 7) cells.push(null)
  return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7))
}

/** HH:MM on the local clock. */
export function timeOf(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Minutes past midnight on `day`'s wall clock: 0 for a time before the day, 1440 after it. */
export function minuteOfDay(ms: number, day: string): number {
  const at = dayOf(ms)
  if (at < day) return 0
  if (at > day) return 1440
  const d = new Date(ms)
  return d.getHours() * 60 + d.getMinutes()
}

const WORK_START = 8
const WORK_END = 18
/** The fewest hours the clock spans, so a short day still reads as a day. */
const MIN_HOURS = 6

/** Whole hours the clock shows: the day's work with an hour of air on each side (work still running and today's now count up to now), widened evenly to six hours at least and kept within the day. With nothing to show, 8 to 18. */
export function hourRange(spans: readonly { startedAt: number; endedAt: number | null }[], day: string, now: number): { start: number; end: number } {
  let first = Infinity
  let last = -Infinity
  for (const span of spans) {
    first = Math.min(first, minuteOfDay(span.startedAt, day))
    last = Math.max(last, minuteOfDay(span.endedAt ?? now, day))
  }
  if (dayOf(now) === day) {
    first = Math.min(first, minuteOfDay(now, day))
    last = Math.max(last, minuteOfDay(now, day))
  }
  if (first > last) return { start: WORK_START, end: WORK_END }
  let start = Math.max(0, Math.floor(first / 60) - 1)
  let end = Math.min(24, Math.ceil(last / 60) + 1)
  const short = MIN_HOURS - (end - start)
  if (short > 0) {
    start -= Math.floor(short / 2)
    end += Math.ceil(short / 2)
    if (start < 0) [start, end] = [0, end - start]
    if (end > 24) [start, end] = [start - (end - 24), 24]
  }
  return { start, end }
}

/** "09:30" for minutes past midnight; 1440 reads "24:00". */
export const clockTime = (minute: number): string => `${pad2(Math.floor(minute / 60))}:${pad2(minute % 60)}`
