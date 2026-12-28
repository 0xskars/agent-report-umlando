import type { JsonValue } from 'orca/host'
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { dayKey, dayOf, newEntry, record } from './model'
import { readDay } from './store'
import { fieldBytes } from './usage'
import { confirmHtml, type Review } from './ui/space'
import * as plugin from './worker'

const day = dayOf(Date.now())
const key = dayKey(day)
const limit = 5242880
const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data, null, 2)).length
const row = (id: string, length = 0) => newEntry(id, Date.now(), { title: id, body: 'a'.repeat(length) })
let worker: TestWorker | undefined
afterEach(() => worker?.deactivate())

/** Deterministic high-entropy text, without committing a large fixture. */
function noise(length: number): string {
  let seed = 45
  return Array.from({ length }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return String.fromCharCode(48 + (seed >>> 26))
  }).join('')
}

function log(free: number, marker = 0) {
  const data: Record<string, JsonValue> = {
    server: { port: 41917, listening: true, failure: marker },
    days: { [day]: 0, last: day, cold: 0 }, [key]: [row('shrink', 19000)]
  }
  // Twelve more large reports in another part of today. No day is eligible for deletion.
  data[`${key}:1`] = Array.from({ length: 12 }, (_, i) => row(`remove-${i}`, 19800))
  data[`${key}:2`] = [row('last', 19000)]
  // A sealed last part forces the next append into a fresh one.
  data[`${key}:501`] = Array.from({ length: 128 }, (_, i) => row(`closed-${i}`))
  let count = 142
  let remaining = limit - free - bytes(data)
  while (remaining > 245000) {
    const name = `${key}:${count}`
    const entries = [row(`filler-${count}`, 239000)]
    data[name] = entries
    remaining -= fieldBytes(name, entries)
    count++
  }
  data.days = { [day]: count + 1, last: day, cold: 0 }
  const tail = `${key}:500`
  data[tail] = [row('tail')]
  data[tail] = [row('tail', limit - free - bytes(data))]
  assert.equal(limit - bytes(data), free)
  return data
}

async function start(data: Record<string, JsonValue>) {
  plugin.options.port = 0
  const host = mockHost({ results: {
    'storage.keys': () => ({ keys: Object.keys(data) }),
    'storage.get': ({ key }: { key: string }) => ({ value: data[key] ?? null }),
    'storage.set': ({ key, value }: { key: string; value: JsonValue }) => {
      if (!(key in data) && Object.keys(data).length >= 1024) throw new Error('storage exceeds the 1024-key limit')
      if (bytes({ ...data, [key]: value }) > limit) throw new Error('storage exceeds 5242880 bytes')
      data[key] = value
      return { ok: true }
    },
    'storage.delete': ({ key }: { key: string }) => { delete data[key]; return { ok: true } },
    'statusBar.update': { ok: true }, 'workspace.list': { workspaces: [], truncated: false }, 'agents.list': { agents: [] }
  } })
  const w = worker = await mountWorker(plugin, { host })
  const { url } = await w.request('server.info') as { url: string }
  const report = async (body = '', meta = {}) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'report', arguments: { title: 'New work', body }, _meta: meta } }) })
    return (await response.json() as { result: { content: { text: string }[] } }).result.content[0]!.text
  }
  return { w, report, warning: async () => record(await w.request('log.warning')) }
}

async function choose(w: TestWorker, dates: string[]) {
  await w.request('log.space', 'selection')
  const ticket = String(record(w.posts.filter((p) => p.event === 'log.ticket').at(-1)!.payload).ticket)
  const result = await w.request('log.review', { ticket, dates }) as Review & { review: string }
  return {
    result, confirmation: confirmHtml(dates, result),
    remove: () => w.request('log.delete', { ticket, review: result.review })
  }
}

test('byte preview permits partial cleanup and only promises recovery when a full-size report fits', async () => {
  const dates = ['2020-01-01', '2020-01-02', '2020-01-03']
  const data: Record<string, JsonValue> = {
    server: { port: 41917, listening: true, failure: 1 },
    days: Object.fromEntries(dates.map((d) => [d, 6]))
  }
  for (const d of dates) data[dayKey(d)] = Array.from({ length: 6 }, (_, i) =>
    newEntry(`${d}-${i}`, Date.parse(`${d}T12:00:00`), { body: 'a'.repeat(15000) }))
  for (let i = 0; i < 19; i++) data[`filler:${i}`] = 'a'.repeat(250000)
  data.tail = ''
  data.tail = 'a'.repeat(limit - bytes(data) - 2000)
  const { w, report } = await start(data)
  const partial = await choose(w, dates.slice(0, 2))
  assert.match(partial.confirmation, /Not enough to start saving again.*KiB more/)
  await partial.remove()
  assert.equal(partial.result.needed?.bytes, 257 * 1024 - (limit - bytes(data)))
  assert.match(await report(), /not saved.*full/)
  const enough = await choose(w, dates.slice(2))
  assert.equal(enough.result.needed, null)
  assert.match(enough.confirmation, /Enough to start saving again/)
  await enough.remove()
  // MCP metadata is stored too. One accepted report can actually fill almost a whole part.
  assert.match(await report('', { 'ai.opencode/sessionID': noise(255000) }), /Logged/)
  assert.ok(fieldBytes(`${key}:1`, data[`${key}:1`]) > 254 * 1024)
})

test('at the key limit the preview counts slots, including restoring a missing server record', async () => {
  const dates = ['2020-01-01', '2020-01-02', '2020-01-03']
  const data: Record<string, JsonValue> = { days: Object.fromEntries(dates.map((d) => [d, 1])) }
  for (const d of dates) data[dayKey(d)] = [newEntry(d, Date.parse(`${d}T12:00:00`))]
  for (let i = 4; i < 1024; i++) data[`filler:${i}`] = 0
  const { w, report } = await start(data)
  const partial = await choose(w, dates.slice(0, 1))
  assert.deepEqual(partial.result.needed, { keys: 1, bytes: 0 })
  assert.match(partial.confirmation, /Not enough to start saving again. Select another day/)
  const before = bytes(data)
  await partial.remove()
  assert.equal(before - bytes(data), partial.result.bytes)
  assert.match(await report(), /not saved.*full/)
  const enough = await choose(w, dates.slice(1, 2))
  assert.ok(enough.result.bytes < 1024)
  assert.equal(enough.result.needed, null)
  assert.match(enough.confirmation, /Enough to start saving again/)
  await enough.remove()
  assert.match(await report(), /Logged/)
})

test('a stale refusal does not lock an unmetered legacy log with room after restart', async () => {
  const data = { [key]: [row('old')], days: { [day]: 1 }, server: { port: 41917, listening: true, failure: 1 } }
  const { report, warning } = await start(data)
  assert.equal((await warning()).text, '')
  assert.match(await report(), /Logged/)
  assert.equal(data.server.failure, 0)
})

test('a refused large report also stops small new reports until enough individual entries have been removed', async () => {
  const data = log(2602)
  const { w, report, warning } = await start(data)
  assert.match(await report(noise(19000)), /not saved.*full/)
  assert.match(await report(), /not saved.*full/)
  assert.deepEqual(await w.request('log.space', 'today-only'), [])
  await w.request('entries.remove', { day, id: 'shrink' })
  assert.equal((await warning()).kind, 'full')
  assert.match(await report(), /not saved.*full/)
  for (let i = 0; i < 12; i++) await w.request('entries.remove', { day, id: `remove-${i}` })
  await w.request('entries.remove', { day, id: 'last' })
  assert.equal((await warning()).kind, 'early')
  assert.equal(record(data.server).failure, 0)
  assert.match(await report(noise(19000)), /Logged/)
  await w.deactivate()
  assert.match(await (await start(data)).report(), /Logged/)
})

test('shortening an existing entry is tried even when full and reopens logging as soon as enough space is free', async () => {
  const data = log(250000, 1)
  const { w, report, warning } = await start(data)
  assert.equal((await warning()).kind, 'full')
  await w.request('entries.update', { day, id: 'shrink', body: 'Kept this' })
  assert.equal(record((data[key] as JsonValue[])[0]).body, 'Kept this')
  assert.equal((await warning()).kind, 'early')
  assert.match(await report(), /Logged/)
})

test('a running entry closes while full without reopening the log for new entries', async () => {
  const data = log(2602, 1)
  const began = Date.now() - 60000
  data.live = [{ entryId: 'shrink', paneKey: 'p', workspaceId: 'ws', day, lastAt: began, workingSince: began, stateAt: began }]
  const { w, report, warning } = await start(data)
  await w.emit('agent.status.changed', { workspaceId: 'ws', paneKey: 'p', terminalId: 't', title: 'Finishing', state: 'done', receivedAt: began + 30000 })
  assert.equal(record((data[key] as JsonValue[])[0]).endedAt, began + 30000)
  assert.equal((await warning()).kind, 'full')
  assert.match(await report(), /not saved.*full/)
})

test('the key limit survives a shorter edit but releasing a whole part restores new reports', async () => {
  const data: Record<string, JsonValue> = { [key]: [row('old', 1000)], days: { [day]: 1, last: day, cold: 0 }, server: { port: 41917, listening: true, failure: 1 } }
  let cold = 0
  for (let i = 3; i < 1024; i++) {
    data[`history:${i}`] = 0
    cold += fieldBytes(`history:${i}`, 0)
  }
  data.days = { [day]: 1, last: day, cold }
  const { w, report, warning } = await start(data)
  await w.request('entries.update', { day, id: 'old', body: 'shorter' })
  assert.equal((await warning()).kind, 'full')
  await w.request('entries.remove', { day, id: 'old' })
  assert.equal((await warning()).kind, 'early')
  assert.match(await report(), /Logged/)
  const rows = await readDay({ get: async (k) => data[k], keys: async () => Object.keys(data) }, day)
  assert.deepEqual(rows.map((e) => e.title), ['New work'])
})
