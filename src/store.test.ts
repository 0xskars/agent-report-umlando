import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import { gunzipSync } from 'node:zlib'
import { groupEntries, preferences } from './grouping'
import { dayKey, matches, newEntry, NO_FILTER, parseDays, type Entry } from './model'
import { Worklog, readDay } from './store'
import { logText } from './summary'
import { weekStrip } from './ui/calendar'

const now = new Date(2026, 11, 5, 10).getTime()
const day = '2026-12-05'
const key = dayKey(day)
const report = (i: number, body = ''): Entry => newEntry(`report-${i}`, now + i, {
  source: 'agent', endedAt: now + i, title: `Fix dashboard filter ${i}`, project: 'acme/web', body, sessionId: `session-${i}`
})

/** Each snapshot is a possible restart, including stops between the calendar and the actual part. */
function storage(data: Record<string, JsonValue> = {}, snapshot?: (data: Record<string, JsonValue>) => void) {
  return {
    data,
    get: async (key: string) => data[key] ?? null,
    keys: async () => Object.keys(data),
    set: async (key: string, value: JsonValue) => {
      assert.ok(new TextEncoder().encode(JSON.stringify(value)).length <= 262144, 'Orca would refuse this value')
      data[key] = value
      snapshot?.({ ...data })
    },
    delete: async (key: string) => {
      delete data[key]
      snapshot?.({ ...data })
    }
  }
}

test('a malformed row never hides its neighbours or gets removed by an edit or deletion', async () => {
  const bad = { id: 'report-1', startedAt: 'unknown', note: { text: 'Keep this too' } }
  for (const part of [key, `${key}:1`]) {
    const original = [report(1), bad, report(2), null]
    const store = storage({ days: { [day]: 4, last: day }, [part]: original })
    const warnings: string[] = []
    const book = new Worklog(store, (text) => warnings.push(text))
    await book.open()
    assert.ok(warnings.some((s) => s.includes(day)))
    await book.put(report(3))
    assert.deepEqual(store.data[part], original)
    assert.deepEqual(await readDay(store, day), [report(1), report(2), report(3)])
    await book.put(report(1, 'Edited'))
    await book.remove(report(2))
    assert.deepEqual(await readDay(store, day), [report(1, 'Edited'), report(3)])
    await book.remove(report(1))
    const remaining = store.data[part]
    const raw = typeof remaining === 'string'
      ? JSON.parse(gunzipSync(Uint8Array.from(atob(remaining), (c) => c.charCodeAt(0))).toString())
      : remaining
    assert.deepEqual(raw, [bad, null])
    assert.deepEqual(book.days, { [day]: 1 })
  }
})

test('damaged parts are left untouched and do not block other parts, days or subsequent logging', async () => {
  const corrupt = `${key}:2`
  const store = storage({ [key]: [report(1)], [`${key}:1`]: 'not gzip', [corrupt]: '%%%invalid base64', days: { [day]: 3, last: day } })
  const warnings: string[] = []
  const book = new Worklog(store, (s) => warnings.push(s))
  await book.open()
  const other = newEntry('next', now + 86400000)
  await book.put(other)
  await book.put(report(2))
  await book.put(report(1, 'Updated'))
  assert.deepEqual(await book.load(other.day), [other])
  const panel: string[] = []
  assert.deepEqual(await readDay(store, day, (s) => panel.push(s)), [report(1, 'Updated'), report(2)])
  assert.ok(panel.some((s) => s.includes(day)))
  assert.ok(warnings.some((s) => s.includes(day)))
  await book.remove(report(1))
  assert.equal(store.data[corrupt], '%%%invalid base64')
  assert.equal(store.data[`${key}:1`], 'not gzip')
  assert.deepEqual(await book.load(day), [report(2)])
})

test('a one-off part read failure at startup is retried on the next read, without losing data', async () => {
  const store = storage({ [key]: [report(1)], days: { [day]: 1, last: day } })
  let failed = false
  const book = new Worklog({ ...store, get: async (k) => {
    if (k === key && !failed) {
      failed = true
      throw new Error('Temporary read error')
    }
    return store.get(k)
  } })
  await book.open()
  assert.ok(failed)
  assert.deepEqual(await book.load(day), [report(1)])
  await book.put(report(2))
  assert.deepEqual(book.days, { [day]: 2 })
  assert.deepEqual(await readDay(store, day), [report(1), report(2)])
})

test('1,000 different ordinary reports fit one day, including all text after restart', async () => {
  const store = storage()
  const book = new Worklog(store)
  await book.open()
  let seed = 17
  const entries = Array.from({ length: 1000 }, (_, i) => {
    let text = ''
    while (text.length < 1300) text += `${(seed = seed * 16807 % 2147483647).toString(36)} `
    return report(i, text.slice(0, 1300))
  })
  for (const e of entries) await book.put(e)
  assert.ok(new TextEncoder().encode(JSON.stringify(store.data, null, 2)).length < 5242880)
  const restarted = new Worklog(store)
  await restarted.open()
  assert.deepEqual(restarted.days, { [day]: entries.length })
  assert.deepEqual(await restarted.load(day), entries)
  assert.deepEqual(await readDay(store, day), entries)
})

test('old, mixed and new days keep their calendar, filters, summaries, grouping, edits and removals', async () => {
  for (const legacy of [0, 1, 2]) {
    const entries = [report(1, 'First note'), report(2, 'Second note')]
    const store = storage(legacy ? { [key]: entries.slice(0, legacy), days: { [day]: legacy } } : {})
    const book = new Worklog(store)
    await book.open()
    for (const entry of entries.slice(legacy)) await book.put(entry)
    assert.equal(weekStrip(day, day, book.days).find((d) => d.selected)?.dots, 2)
    const rows = await readDay(store, day)
    assert.deepEqual(rows.filter((e) => matches(e, { ...NO_FILTER, session: 'session-2' }, now)), [entries[1]])
    assert.match(logText(rows), /First note[^]*Second note/)
    const prefs = preferences({ proposals: [{ title: 'Dashboard', ids: rows.map((e) => e.id) }] })
    assert.deepEqual(groupEntries(rows, prefs).flatMap((g) => g.entries).map((e) => e.id).sort(), ['report-1', 'report-2'])
    assert.equal(groupEntries(rows, prefs)[0]?.title, 'Dashboard')
    for (const entry of rows) await book.put({ ...entry, title: `Edited ${entry.id}` })
    assert.deepEqual((await book.load(day)).map((e) => e.title), ['Edited report-1', 'Edited report-2'])
    await book.remove(rows[0]!)
    assert.deepEqual((await readDay(store, day)).map((e) => e.body), ['Second note'])
    await book.remove(rows[1]!)
    assert.deepEqual(await readDay(store, day), [])
    assert.deepEqual(book.days, {})
  }
})

test('an interrupted append, growing edit, cleanup or removal never hides or doubles a report', async () => {
  const rows = Array.from({ length: 16 }, (_, i) => report(i, 'a'.repeat(15400)))
  const snapshots: Record<string, JsonValue>[] = []
  const store = storage({ [key]: rows, days: { [day]: rows.length } }, (data) => snapshots.push(data))
  const book = new Worklog(store)
  await book.open()
  const extra = report(16, 'New note')
  await book.put(extra)
  const edited = { ...rows[0]!, body: '漢'.repeat(20000), edited: true }
  await book.put(edited)
  const moved = snapshots.find((s) => (s[key] as Entry[]).length === rows.length && s[`${key}:1`] !== snapshots[1]![`${key}:1`] && s[`${key}:1`])
  assert.ok(moved, 'the larger edit was stored before removing the original')
  const interrupted = storage({ ...moved }, (data) => snapshots.push(data))
  const again = new Worklog(interrupted)
  await again.open()
  await again.remove(edited)
  for (const [i, data] of snapshots.entries()) {
    const restarted = new Worklog(storage(data))
    await restarted.open()
    const all = await restarted.load(day)
    assert.equal(restarted.days[day], all.length)
    assert.deepEqual(all.filter((e) => e.id !== edited.id && e.id !== extra.id), rows.slice(1))
    assert.deepEqual(all.filter((e) => e.id === extra.id), i === 0 ? [] : [extra])
    assert.deepEqual(all.filter((e) => e.id === edited.id), i >= snapshots.length - 2 ? [] : [i < 2 ? rows[0] : edited])
  }
})

test('downgrade writes the old array and count; reopening keeps both generations and does not scan unrelated days', async () => {
  const store = storage({ [key]: [report(1)], days: { [day]: 1 } })
  const book = new Worklog(store)
  await book.open()
  await book.put(report(2))
  const packed = store.data[`${key}:1`]
  await store.set(key, [...store.data[key] as Entry[], report(3)])
  await store.set('days', { ...parseDays(store.data.days), [day]: 2, '2026-12-01': 1 })
  await store.set('day:2026-12-01', [report(0)])
  const reads: string[] = []
  const updated = new Worklog({ ...store, get: (k) => { reads.push(k); return store.get(k) } })
  await updated.open()
  assert.ok(!reads.includes('day:2026-12-01'))
  assert.equal(updated.days[day], 3)
  assert.equal(store.data[`${key}:1`], packed)
  assert.deepEqual((await updated.load(day)).map((e) => e.id).sort(), ['report-1', 'report-2', 'report-3'])
})
