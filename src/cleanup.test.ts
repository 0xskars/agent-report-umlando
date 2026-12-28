import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import { choices, erase, inventory, plan, recover } from './cleanup'
import { dayKey, newEntry, parseDays } from './model'
import { Worklog } from './store'
import { fieldBytes, percent, Usage } from './usage'
import { confirmHtml, listHtml, syncMonth } from './ui/space'

type Data = Record<string, JsonValue>
const bytes = (data: Data) => new TextEncoder().encode(JSON.stringify(data, null, 2)).length
const first = '2020-02-15', second = '2020-02-16', today = '2020-02-17'
const old = dayKey(first), other = dayKey(second), keep = dayKey(today)
const entry = (day: string, id: string) => newEntry(id, Date.parse(`${day}T12:00:00`), { title: `Résumé ${id}` })

function storage(data: Data, snapshot?: (data: Data) => void) {
  const reads: string[] = []
  return {
    data, reads,
    keys: async () => Object.keys(data),
    get: async (key: string) => { reads.push(key); return data[key] ?? null },
    set: async (key: string, value: JsonValue) => {
      if (!(key in data) && Object.keys(data).length >= 1024) throw new Error('storage exceeds the 1024-key limit')
      if (bytes({ ...data, [key]: value }) > 5242880) throw new Error('storage exceeds 5242880 bytes')
      data[key] = value
      snapshot?.({ ...data })
    },
    delete: async (key: string) => { delete data[key]; snapshot?.({ ...data }) },
    onDidChange: () => ({ dispose: () => {} })
  }
}

const legacy = (): Data => ({
  days: { [first]: 2, [second]: 1, [today]: 1 },
  [keep]: [entry(today, 'stay')], [other]: [entry(second, 'two')],
  [old]: [entry(first, 'one')], [`${old}:2`]: [entry(first, 'one'), entry(first, 'later')],
  [`summary:day:${first}`]: { scope: 'day', name: first, at: 1, text: 'Notes' },
  'summary:week:2020-W07': { scope: 'week', name: '2020-W07', at: 1, text: 'Week' },
  pending: [{ scope: 'day', name: first }, { scope: 'week', name: '2020-W07' }],
  live: [{ day: first }, { day: today }],
  grouping: { separate: ['one', 'stay'], proposals: [{ title: 'Group', ids: ['later', 'two', 'stay'] }] },
  server: { failure: 1, port: 41917, listening: true, url: 'http://127.0.0.1:41917/mcp' }
})

test('the meter counts the indented UTF-8 file and warns at the first byte or key at 80%', async () => {
  assert.equal(percent(4194303, 819), 79)
  assert.equal(percent(4194304, 0), 80)
  assert.equal(percent(0, 820), 80)
  assert.equal(percent(5242880, 0), 100)
  assert.equal(percent(0, 1024), 100)
  const store = storage(legacy())
  const meter = new Usage(store, () => {})
  await meter.start()
  while (await meter.measureNext()) { /* first upgrade only */ }
  assert.equal(meter.bytes, bytes(store.data))
  const book = new Worklog(meter)
  await book.open()
  for (const row of [entry(today, 'a'), entry(today, 'b'), entry(second, 'c')]) {
    await book.put(row)
    assert.equal(meter.bytes, bytes(store.data))
  }
  await meter.set(`summary:day:${first}`, { text: 'Résumé 一' })
  await meter.set('live', [])
  await store.set('ui', { appearance: 'auto' })
  await meter.preference('ui')
  assert.equal(meter.bytes, bytes(store.data))
  store.reads.length = 0
  const restarted = new Usage(store, () => {})
  await restarted.start()
  assert.equal(await restarted.measureNext(), false)
  assert.equal(restarted.bytes, bytes(store.data))
  assert.ok(!store.reads.includes(old) && !store.reads.includes(keep), 'cold history was not reread')
  const again = new Worklog(restarted)
  await again.open()
  await again.put(entry(today, 'd'))
  assert.equal(restarted.bytes, bytes(store.data))
  assert.ok(!store.reads.includes(old), 'a report must not rescan old days')
})

test('a partial downgrade calendar is corrected before checkpointing, and later starts skip those old parts', async () => {
  const data = legacy()
  data.days = { [first]: 1, [second]: 1, [today]: 1 }
  const store = storage(data)
  const meter = new Usage(store, () => {})
  await meter.start()
  const book = new Worklog(meter)
  await book.open()
  while (await meter.measureNext(book.days)) { /* upgrade */ }
  assert.equal(book.days[first], 2)
  store.reads.length = 0
  const next = new Usage(store, () => {})
  await next.start()
  const restart = new Worklog(next)
  await restart.open()
  assert.equal(restart.days[first], 2)
  assert.ok(!store.reads.includes(old) && !store.reads.includes(`${old}:2`))
  const preview = await plan(store, await inventory(store), [first], next.historicalBytes)
  const initial = bytes(data)
  await erase(store, preview)
  await next.start()
  assert.equal(initial - next.bytes, preview.bytes)
  assert.equal(next.bytes, bytes(data))
})

test('the chooser lists older days oldest first, counts duplicate IDs once, selects nothing and reviews actual bytes', async () => {
  const store = storage(legacy())
  const rows = await inventory(store)
  const list = choices(rows, today)
  const summary = `summary:day:${first}`
  const cost = [old, `${old}:2`, summary].reduce((n, k) => n + fieldBytes(k, store.data[k]), 0)
  assert.deepEqual(list.map((r) => r.day), [first, second])
  assert.deepEqual(list[0], { day: first, count: 2, bytes: cost, damaged: false })
  const html = listHtml(list)
  assert.ok(!html.includes('checked') && !html.includes(today))
  assert.match(html, /Copy beside More[^]*No days selected[^]*disabled>Review/)
  const approved = await plan(store, rows, [first, second])
  assert.match(confirmHtml(approved.dates, approved), /2 days · 3 entries · Frees[^]*daily summaries[^]*grouping choices[^]*can’t be undone/)
  const before = bytes(store.data)
  await erase(store, approved)
  assert.equal(before - bytes(store.data), approved.bytes)
})

test('selecting a month checks only its offered days, and individual changes update the mixed state', () => {
  const html = listHtml([first, second, '2020-03-01'].map((day) => ({ day, count: 2, bytes: 400, damaged: false })))
  assert.match(html, /Select February 2020[^]*2020-02-15[^]*2020-02-16[^]*<\/section><section>[^]*Select March 2020/)
  const month = { checked: true, indeterminate: false }
  const days = [{ checked: false }, { checked: false }]
  syncMonth(month, days, true)
  assert.deepEqual(days.map((d) => d.checked), [true, true])
  days[0]!.checked = false
  syncMonth(month, days, false)
  assert.deepEqual(month, { checked: false, indeterminate: true })
  assert.deepEqual(days.map((d) => d.checked), [false, true])
  days[0]!.checked = true
  syncMonth(month, days, false)
  assert.deepEqual(month, { checked: true, indeterminate: false })
  month.checked = false
  syncMonth(month, days, true)
  assert.deepEqual(days.map((d) => d.checked), [false, false])
})

test('at both hard limits the calendar marker fits and a stop after any write finishes the day without touching other days', async () => {
  for (const limit of ['bytes', 'keys']) {
    const data = legacy()
    if (limit === 'keys') {
      for (let i = Object.keys(data).length; i < 1024; i++) data[`filler:${i}`] = 0
    } else {
      for (let i = 0; i < 20; i++) data[`filler:${i}`] = 'x'.repeat(260000)
      data.tail = ''
      data.tail = 'x'.repeat(5242880 - bytes(data))
    }
    const snapshots: Data[] = []
    const store = storage(data, (s) => snapshots.push(s))
    const preview = await plan(store, await inventory(store), [first])
    const before = bytes(data)
    await erase(store, preview)
    assert.equal(before - bytes(data), preview.bytes)
    assert.ok(snapshots.length >= 7)
    for (const snapshot of snapshots) {
      const restarted = storage(snapshot)
      await recover(restarted)
      assert.equal(snapshot[old], undefined)
      assert.equal(snapshot[`${old}:2`], undefined)
      assert.equal(snapshot[`summary:day:${first}`], undefined)
      assert.deepEqual(snapshot['summary:week:2020-W07'], legacy()['summary:week:2020-W07'])
      assert.deepEqual(snapshot.grouping, { separate: ['stay'], proposals: [{ title: 'Group', ids: ['two', 'stay'] }] })
      assert.deepEqual(snapshot.live, [{ day: today }])
      assert.deepEqual(snapshot.pending, [{ scope: 'week', name: '2020-W07' }])
      assert.deepEqual(parseDays(snapshot.days), { [second]: 1, [today]: 1 })
      assert.deepEqual(snapshot[keep], [entry(today, 'stay')])
      assert.deepEqual(snapshot[other], [entry(second, 'two')])
    }
    // 0.2.1 writes only its array and a plain calendar. No removed part may come back.
    await store.set(other, [entry(second, 'two'), entry(second, 'downgrade')])
    await store.set('days', { ...parseDays(data.days), [second]: 2 })
    const upgraded = new Worklog(store)
    await upgraded.open()
    assert.deepEqual(await upgraded.load(first), [])
    assert.deepEqual((await upgraded.load(second)).map((e) => e.id), ['two', 'downgrade'])
  }
})

test('ambiguous choices survive deletion of one of two unreadable days and are reconciled only after repair', async () => {
  const data: Data = {
    days: { [first]: 1, [second]: 1 }, [old]: [{ id: 'bad-row' }], [`${old}:1`]: 'broken', [other]: 'unreadable',
    grouping: { separate: ['bad-row', 'lost', 'kept'], proposals: [{ title: 'Kept', ids: ['kept', 'also-kept'] }] }
  }
  const store = storage(data)
  const before = bytes(data)
  const preview = await plan(store, await inventory(store), [first])
  assert.match(confirmHtml([first], preview), /Only grouping choices[^]*unreadable day[^]*includes unreadable data/)
  await erase(store, preview)
  assert.equal(before - bytes(data), preview.bytes)
  await recover(store)
  assert.equal(data[other], 'unreadable')
  assert.deepEqual(data.grouping, { separate: ['lost', 'kept'], proposals: [{ title: 'Kept', ids: ['kept', 'also-kept'] }] })
  data[other] = [entry(second, 'kept'), entry(second, 'also-kept')]
  await recover(store)
  assert.deepEqual(data.grouping, { separate: ['kept'], proposals: [{ title: 'Kept', ids: ['kept', 'also-kept'] }] })
  assert.deepEqual(data.days, { [second]: 1 })
})
