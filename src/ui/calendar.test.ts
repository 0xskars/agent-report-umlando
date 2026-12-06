import { assert, test } from 'orca/testing'
import { addDays } from '../summary'
import { addMonths, clockTime, dayLabel, dayName, hourRange, isSpan, minuteOfDay, monthGrid, monthTitle, spanDays, SPANS, stepSpan, timeOf, weekdayOf, weekStrip } from './calendar'

const at = (day: number, h: number, m = 0): number => new Date(2026, 11, day, h, m).getTime()

test('the week strip runs Monday to Sunday around the selected day, with up to three dots', () => {
  const strip = weekStrip('2026-12-05', '2026-12-04', { '2026-11-30': 2, '2026-12-02': 9, '2026-12-05': 7 })
  assert.deepEqual(
    strip.map((d) => d.day),
    ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']
  )
  assert.deepEqual(strip.map((d) => d.letter).join(''), 'MTWTFSS')
  assert.deepEqual(strip.map((d) => d.date), [30, 1, 2, 3, 4, 5, 6])
  assert.deepEqual(strip.map((d) => d.dots), [2, 0, 3, 0, 0, 3, 0])
  assert.deepEqual(strip.filter((d) => d.today).map((d) => d.day), ['2026-12-04'])
  assert.deepEqual(strip.filter((d) => d.selected).map((d) => d.day), ['2026-12-05'])
  assert.equal(weekStrip('2026-12-06', '2026-12-06', {})[6].day, '2026-12-06', 'a Sunday ends its own week')
})

test('the month grid starts on Monday and pads with nulls', () => {
  const grid = monthGrid('2026-12')
  assert.equal(grid.length, 5)
  assert.deepEqual(grid[0], [null, '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'])
  assert.deepEqual(grid[4], ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', null, null, null])
  assert.equal(monthGrid('2027-02').flat().filter(Boolean).length, 28)
  assert.equal(monthGrid('2026-06')[0][0], '2026-06-01', 'June 2026 starts on a Monday')
  assert.equal(addMonths('2026-12', 1), '2027-01')
  assert.equal(addMonths('2026-01', -1), '2025-12')
  assert.equal(monthTitle('2026-12'), 'December 2026')
})

test('day stepping is safe across daylight-saving changes and month ends', () => {
  for (const day of ['2026-03-08', '2026-03-29', '2026-10-25', '2026-11-01']) {
    assert.equal(addDays(addDays(day, 1), -1), day)
    assert.equal(addDays(day, 1) > day, true)
  }
  assert.equal(addDays('2026-03-28', 1), '2026-03-29')
  assert.equal(addDays('2026-03-29', 1), '2026-03-30')
  assert.equal(addDays('2026-11-01', -1), '2026-10-31')
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(weekdayOf('2026-03-29'), 6)
})

test('spans: 1 to 3 days end on the selected day, 7 is its week, Monday to Sunday, across month and year ends', () => {
  assert.deepEqual(spanDays('2026-12-07', 1), ['2026-12-07'])
  assert.deepEqual(spanDays('2026-12-07', 3), ['2026-12-05', '2026-12-06', '2026-12-07'])
  assert.deepEqual(spanDays('2026-12-01', 3), ['2026-11-29', '2026-11-30', '2026-12-01'], 'into the month before')
  assert.deepEqual(spanDays('2026-03-01', 2), ['2026-02-28', '2026-03-01'])
  assert.deepEqual(spanDays('2027-01-01', 2), ['2026-12-31', '2027-01-01'], 'into the year before')
  assert.deepEqual(spanDays('2026-12-03', 7), ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'])
  assert.deepEqual(spanDays('2027-01-01', 7), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'], 'a week across the new year')
  assert.equal(spanDays('2026-12-06', 7)[6], '2026-12-06', 'a Sunday ends its own week')
  for (const span of SPANS) assert.equal(spanDays('2026-12-07', span).length, span)
  assert.ok(isSpan(3) && isSpan(7))
  assert.ok(!isSpan(4) && !isSpan('3') && !isSpan(null))
})

test('stepping by a span: windows follow one another without gap or overlap, across daylight-saving changes', () => {
  for (const start of ['2026-03-05', '2026-03-26', '2026-10-22', '2026-10-29']) {
    for (const span of SPANS) {
      let day = start
      for (let i = 0; i < 6; i++) {
        const next = stepSpan(day, span, 1)
        assert.equal(spanDays(next, span)[0], addDays(spanDays(day, span)[span - 1], 1), `${span} from ${day}`)
        assert.equal(stepSpan(next, span, -1), day)
        day = next
      }
    }
  }
  assert.equal(stepSpan('2026-03-28', 3, 1), '2026-03-31')
  assert.equal(stepSpan('2026-11-02', 3, -1), '2026-10-30')
  assert.equal(stepSpan('2026-12-31', 2, 1), '2027-01-02')
  assert.equal(stepSpan('2026-03-25', 7, 1), '2026-04-01', 'a week on keeps the weekday')
})

test('labels: weekday, date and month; the year only when it differs', () => {
  assert.equal(dayLabel('2026-12-05', '2026-12-06'), 'Sat 5 Dec')
  assert.equal(dayLabel('2025-12-05', '2026-12-06'), 'Fri 5 Dec 2025')
  assert.equal(dayName('2026-12-06', '2026-12-06'), 'Today')
  assert.equal(dayName('2026-12-05', '2026-12-06'), 'Yesterday')
  assert.equal(timeOf(at(5, 9, 5)), '09:05')
  assert.equal(clockTime(545), '09:05')
  assert.equal(clockTime(1440), '24:00', 'the end of the day reads as 24:00')
})

test('hour range: the day’s work with an hour of air each side, six hours at least, within the day', () => {
  const later = at(9, 12)
  assert.deepEqual(hourRange([], '2026-12-05', later), { start: 8, end: 18 }, 'nothing logged: the working day')
  assert.deepEqual(hourRange([{ startedAt: at(5, 9), endedAt: at(5, 10) }], '2026-12-05', later), { start: 7, end: 13 }, 'one hour widens evenly to six')
  assert.deepEqual(
    hourRange(
      [
        { startedAt: at(5, 6, 30), endedAt: at(5, 9) },
        { startedAt: at(5, 10), endedAt: at(5, 20, 10) }
      ],
      '2026-12-05',
      later
    ),
    { start: 5, end: 22 },
    'cropped to the work, not a fixed day'
  )
  assert.deepEqual(hourRange([{ startedAt: at(5, 13), endedAt: at(5, 17) }], '2026-12-05', later), { start: 12, end: 18 }, 'whole hours stay whole')
  assert.deepEqual(hourRange([{ startedAt: at(5, 10), endedAt: at(6, 1) }], '2026-12-05', later), { start: 9, end: 24 }, 'past midnight runs to the end of the day')
  assert.deepEqual(hourRange([{ startedAt: at(5, 0, 20), endedAt: at(5, 1) }], '2026-12-05', later), { start: 0, end: 6 }, 'kept from before midnight')
  assert.deepEqual(hourRange([{ startedAt: at(5, 22), endedAt: at(5, 23, 30) }], '2026-12-05', later), { start: 18, end: 24 }, 'kept from after midnight')
  assert.deepEqual(hourRange([{ startedAt: at(5, 9), endedAt: at(5, 10) }], '2026-12-05', at(5, 15, 20)), { start: 8, end: 17 }, 'today reaches now')
  assert.deepEqual(hourRange([{ startedAt: at(5, 9), endedAt: null }], '2026-12-05', at(5, 18, 40)), { start: 8, end: 20 }, 'running work reaches now')
  assert.equal(minuteOfDay(at(4, 23), '2026-12-05'), 0)
  assert.equal(minuteOfDay(at(5, 13, 15), '2026-12-05'), 795)
})
