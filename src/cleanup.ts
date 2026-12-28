// Only the worker applies a reviewed selection. The CLI can imitate panel requests, but it
// cannot receive the one-use ticket posted privately to the view that opened the chooser.
import type { JsonValue, StorageApi } from 'orca/host'
import { LIVE_KEY } from './capture'
import { GROUPING_KEY } from './grouping'
import { DAYS_KEY, isDay, record, SERVER_KEY } from './model'
import { parseSummary, PENDING_KEY, summaryKey } from './summary'
import { partOf, readPart } from './store'
import { fieldBytes, type Usage } from './usage'

export type DayRow = { day: string; count: number; bytes: number; damaged: boolean }
export type Day = DayRow & { ids: Set<string>; malformed: string[]; keys: string[]; revision: number; summary: number }
type Data = Record<string, JsonValue>
type Store = Pick<StorageApi, 'get' | 'keys' | 'set' | 'delete'>

const daily = (day: string) => summaryKey('day', day)
function owner(key: string): string | undefined {
  if (key.startsWith('summary:day:')) {
    const day = key.slice('summary:day:'.length)
    return isDay(day) ? day : undefined
  }
  return partOf(key)?.day
}

/** Retain IDs, never bodies, across the chooser. Read sequentially: every get parses Orca's
 * whole file. A report can run between reads; a changed selection must be reviewed again. */
export async function inventory(store: Pick<Store, 'get' | 'keys'>, changes = new Map<string, number>(), only?: Set<string>): Promise<Map<string, Day>> {
  const rows = new Map<string, Day>()
  const versions = new Map(changes)
  for (const key of await store.keys()) {
    const day = owner(key)
    if (!day || (only && !only.has(day))) continue
    let row = rows.get(day)
    if (!row) {
      row = { day, count: 0, bytes: 0, damaged: false, keys: [], ids: new Set(), malformed: [], revision: versions.get(day) ?? 0, summary: versions.get(daily(day)) ?? 0 }
      rows.set(day, row)
    }
    const value = await store.get(key)
    row.keys.push(key)
    row.bytes += fieldBytes(key, value)
    if (key === daily(day)) {
      if (!parseSummary(value)) row.damaged = true
      continue
    }
    const part = await readPart({ get: async () => value }, key)
    if (part.damaged) row.damaged = true
    for (const entry of part.entries) row.ids.add(entry.id)
    if (part.raw) for (const item of part.raw) {
      const id = record(item).id
      if (typeof id === 'string') row.malformed.push(id)
    }
  }
  for (const row of rows.values()) row.count = row.ids.size
  return rows
}

export function choices(rows: Map<string, Day>, today: string): DayRow[] {
  return [...rows.keys()].filter((day) => day < today).sort().map((day) => {
    const { count, bytes, damaged } = rows.get(day)!
    return { day, count, bytes, damaged }
  })
}

function prune(value: JsonValue, remove: (id: string) => boolean): JsonValue {
  const prefs = record(value) as Data
  const keep = (id: JsonValue) => typeof id !== 'string' || !remove(id)
  const next = { ...prefs }
  if (Array.isArray(prefs.separate)) next.separate = prefs.separate.filter(keep)
  if (Array.isArray(prefs.proposals)) next.proposals = prefs.proposals.flatMap((p): JsonValue[] => {
    const group = record(p) as Data
    if (!Array.isArray(group.ids)) return [p]
    const ids = group.ids.filter(keep)
    return ids.length === group.ids.length ? [p] : ids.length > 1 ? [{ ...group, ids }] : []
  })
  return next
}

export type Plan = {
  dates: string[]; count: number; bytes: number; damaged: boolean; ambiguous: boolean
  index: Data; next: Data; keys: string[]; changes: Data; freedKeys: number
}

/** Plan only shrinking updates to shared records. Drop unknown IDs only if no unreadable
 * day could still own them. Remember one damaged day to check after a repair. */
export async function plan(store: Pick<Store, 'get'>, rows: Map<string, Day>, dates: string[], history?: number, discovery?: JsonValue): Promise<Plan> {
  const calendar = await store.get(DAYS_KEY)
  const index = record(calendar) as Data
  const next = { ...index }
  const selected = new Set(dates)
  for (const day of selected) delete next[day]
  const removed = new Set<string>()
  const kept = new Set<string>()
  const keys: string[] = []
  let bytes = 0, count = 0, damaged = false, ambiguous = ''
  for (const row of rows.values()) {
    if (selected.has(row.day)) {
      for (const id of row.ids) removed.add(id)
      for (const id of row.malformed) removed.add(id)
      keys.push(...row.keys)
      bytes += row.bytes
      count += row.count
      damaged ||= row.damaged
    } else {
      if (row.damaged) ambiguous = row.day
      for (const id of row.ids) kept.add(id)
      for (const id of row.malformed) kept.add(id)
    }
  }
  if (typeof next.last === 'string' && selected.has(next.last)) {
    delete next.last
    delete next.opening
  }
  delete next.cold
  delete next.except
  const remainingHistory = history === undefined ? undefined : history - bytes
  const changes: Data = {}
  const saved = await store.get(SERVER_KEY)
  const server = record(saved)
  if (server.failure === 2) changes[SERVER_KEY] = { ...server as Data, failure: 0 }
  // A quota refusal may have prevented publishing the server in the first place.
  // The worker recreates it after erasing the days, using one of the freed slots.
  let freedKeys = keys.length
  if (!saved && discovery) {
    freedKeys--
    bytes -= fieldBytes(SERVER_KEY, discovery)
  }
  for (const key of [PENDING_KEY, LIVE_KEY, GROUPING_KEY]) {
    const value = await store.get(key)
    if (!value) continue
    let after: JsonValue
    if (key === GROUPING_KEY) {
      const sweep = damaged || !!index.check
      after = prune(value, (id) => !kept.has(id) && (removed.has(id) || (sweep && !ambiguous)))
      if (sweep && ambiguous) next.check = ambiguous
      else delete next.check
    } else {
      if (!Array.isArray(value)) continue
      after = value.filter((v) => {
        const item = record(v)
        return key === LIVE_KEY ? !selected.has(String(item.day)) : item.scope !== 'day' || !selected.has(String(item.name))
      })
    }
    const delta = fieldBytes(key, value) - fieldBytes(key, after)
    if (delta > 0) {
      changes[key] = after
      bytes += delta
    }
  }
  if (calendar == null) freedKeys--
  else bytes += fieldBytes(DAYS_KEY, calendar)
  // A full legacy calendar may not yet have had room for its checkpoint.
  // Include the checkpoint in the preview only if the deletion pays for it.
  if (remainingHistory !== undefined) {
    next.cold = remainingHistory
    if (isDay(next.last)) next.except = ''
  }
  let cost = fieldBytes(DAYS_KEY, next)
  if (remainingHistory !== undefined && cost > bytes) {
    delete next.cold
    delete next.except
    cost = fieldBytes(DAYS_KEY, next)
  }
  bytes -= cost
  return { dates, count, bytes, damaged, ambiguous: !!next.check, index, next, keys, changes, freedKeys }
}

/** The calendar is already present even at the key limit. Replace each count with its
 * eight date digits: even the single-date marker takes no more bytes than a count of 1.
 * If a damaged day has no count, the disposable server discovery record can hold it. */
export async function erase(store: Store, p: Plan): Promise<void> {
  const mark = { ...p.index }
  for (const day of p.dates) delete mark[day]
  delete mark.cold
  delete mark.except
  mark.x = p.dates.map((day) => day.replaceAll('-', '')).join(',')
  let fallback: JsonValue | undefined
  if (fieldBytes(DAYS_KEY, mark) > fieldBytes(DAYS_KEY, p.index)) {
    fallback = p.changes[SERVER_KEY] ?? await store.get(SERVER_KEY)
    delete p.changes[SERVER_KEY]
    await store.set(SERVER_KEY, { erase: mark.x })
  } else await store.set(DAYS_KEY, mark)
  await finish(store, p)
  if (fallback !== undefined) await store.set(SERVER_KEY, fallback)
}

async function finish(store: Store, p: Plan): Promise<void> {
  // No part is removed before all its ID references are handled. Recovery is idempotent.
  for (const [key, value] of Object.entries(p.changes)) await store.set(key, value)
  for (const key of p.keys) await store.delete(key)
  delete p.next.x
  await store.set(DAYS_KEY, p.next)
}

/** Run before opening the calendar, watchers, MCP or publishing the server record. */
export async function recover(store: Store): Promise<void> {
  const index = record(await store.get(DAYS_KEY))
  const server = record(await store.get(SERVER_KEY))
  const marker = index.x ?? server.erase
  if (typeof marker === 'string' && /^\d{8}(,\d{8})*$/.test(marker)) {
    const dates = marker.split(',').map((s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`)
    if (!dates.every(isDay)) throw new Error('Unreadable day deletion record')
    const rows = await inventory(store)
    await finish(store, await plan(store, rows, dates))
    if (server.erase) await store.delete(SERVER_KEY)
  } else if (isDay(index.check)) {
    const damaged = (await inventory(store, undefined, new Set([index.check]))).get(index.check)
    if (!damaged?.damaged) await finish(store, await plan(store, await inventory(store), []))
  }
}

export function unchanged(usage: Usage, rows: Map<string, Day>, dates: string[], today: string): void {
  if (!dates.length || new Set(dates).size !== dates.length || dates.some((day) => {
    const row = rows.get(day)
    return !row || day >= today || row.revision !== (usage.changed.get(day) ?? 0) || row.summary !== (usage.changed.get(daily(day)) ?? 0)
  })) throw new Error('The selection changed. Open the list again before deleting.')
}
