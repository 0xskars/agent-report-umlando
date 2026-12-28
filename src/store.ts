// The worker and both views read the same parts. Only the worker writes them.
import type { JsonValue } from 'orca/host'
import { parseLives, type Live } from './capture'
import { dayKey, DAYS_KEY, isDay, parseDays, parseEntries, record, type Entry } from './model'

type Storage = {
  get(key: string): Promise<unknown>
  keys(): Promise<string[]>
  set(key: string, value: JsonValue): Promise<void>
  delete(key: string): Promise<void>
}

type Part = { key: string; entries: Entry[] }
const MAX_BYTES = 256 * 1024
// Bound recompression on each append, even on a day of very short or very similar reports.
const PART_LENGTH = 128

/** Part zero stays a plain array for 0.2.1. New entries go only into numbered parts. */
export function partOf(key: string): { day: string; n: number } | null {
  const match = /^day:(\d{4}-\d{2}-\d{2})(?::([1-9]\d*))?$/.exec(key)
  return match && isDay(match[1]) ? { day: match[1], n: Number(match[2] ?? 0) } : null
}

function partKeys(keys: Iterable<string>, day: string): string[] {
  const prefix = dayKey(day)
  return [...keys].filter((k) => k.startsWith(prefix) && partOf(k)?.day === day).sort((a, b) => partOf(a)!.n - partOf(b)!.n)
}

async function through(bytes: BlobPart, stream: CompressionStream | DecompressionStream): Promise<ArrayBuffer> {
  return new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()
}

/** Base64 JSON is ASCII, so two quotes are the only overhead against Orca's compact JSON limit. */
async function pack(entries: Entry[]): Promise<string | null> {
  const zipped = new Uint8Array(await through(JSON.stringify(entries), new CompressionStream('gzip')))
  if (4 * Math.ceil(zipped.length / 3) + 2 > MAX_BYTES) return null
  let binary = ''
  for (let i = 0; i < zipped.length; i += 0x8000) binary += String.fromCharCode(...zipped.subarray(i, i + 0x8000))
  return btoa(binary)
}

async function readPart(store: Pick<Storage, 'get'>, key: string): Promise<Part> {
  let value = await store.get(key)
  if (typeof value === 'string') {
    const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
    value = JSON.parse(new TextDecoder().decode(await through(bytes, new DecompressionStream('gzip'))))
  }
  const entries = parseEntries(value)
  if (!Array.isArray(value) || entries.length !== value.length) throw new Error(`Cannot read ${key}. Its entries have not been changed.`)
  return { key, entries }
}

/** A move always writes forward before removing the old copy. The last copy wins even after a stop. */
export function entriesIn(parts: readonly Part[]): Entry[] {
  const byId = new Map<string, Entry>()
  for (const part of parts) for (const entry of part.entries) byId.set(entry.id, entry)
  return [...byId.values()]
}

export async function readDay(store: Pick<Storage, 'get' | 'keys'>, day: string): Promise<Entry[]> {
  return entriesIn(await Promise.all(partKeys(await store.keys(), day).map((key) => readPart(store, key))))
}

/** One writer, serialized by the worker. Cache just the last day, so an append never rereads the whole history. */
export class Worklog {
  private keys = new Set<string>()
  private cached?: { day: string; parts: Promise<Part[]> }
  readonly days: Record<string, number> = {}
  private store: Storage

  constructor(store: Storage) {
    this.store = store
  }

  async open(): Promise<Live | undefined> {
    const index = await this.store.get(DAYS_KEY)
    Object.assign(this.days, parseDays(index))
    this.keys = new Set(await this.store.keys())
    const last = record(index).last
    const recount = new Set<string>()
    if (isDay(last)) recount.add(last)
    for (const key of this.keys) {
      const part = partOf(key)
      if (!part) continue
      // An older writer drops `last` and counts only its own array on any day it touches.
      if (!this.days[part.day] || (!last && part.n && this.keys.has(dayKey(part.day)))) recount.add(part.day)
    }
    for (const day of recount) this.count(day, (await this.load(day)).length)
    // The process can stop after creating the span but before saving its live pointer.
    const [opening] = parseLives([record(index).opening])
    if (opening && opening.day === last && (await this.load(opening.day)).some((e) => e.id === opening.entryId && e.endedAt === null)) return opening
  }

  private count(day: string, n: number): void {
    if (n) this.days[day] = n
    else delete this.days[day]
  }

  private async parts(day: string): Promise<Part[]> {
    if (this.cached?.day === day) return this.cached.parts
    const parts = Promise.all(partKeys(this.keys, day).map((key) => readPart(this.store, key)))
    this.cached = { day, parts }
    return parts
  }

  async load(day: string): Promise<Entry[]> {
    return entriesIn(await this.parts(day))
  }

  private async replace(part: Part, entries: Entry[]): Promise<boolean> {
    if (!entries.length) {
      await this.store.delete(part.key)
      this.keys.delete(part.key)
    } else {
      const legacy = !partOf(part.key)!.n
      const value = legacy ? entries : await pack(entries)
      if (value === null || (legacy && new TextEncoder().encode(JSON.stringify(value)).length > MAX_BYTES)) return false
      await this.store.set(part.key, value)
      this.keys.add(part.key)
    }
    part.entries = entries
    return true
  }

  /** Remove older copies first, so a stop during deletion never resurrects an old edit. */
  private async removeCopies(parts: Part[], id: string): Promise<void> {
    for (const part of parts) {
      const rest = part.entries.filter((e) => e.id !== id)
      if (rest.length !== part.entries.length && !(await this.replace(part, rest))) throw new Error('The remaining entries exceed one storage value')
    }
  }

  async remove(entry: Entry): Promise<void> {
    const parts = await this.parts(entry.day)
    const n = entriesIn(parts).length - 1
    // Removing a day from the index first cannot grow a full legacy file. Missing counts are restored on open.
    const { [entry.day]: _old, ...others } = this.days
    await this.store.set(DAYS_KEY, others)
    await this.removeCopies(parts, entry.id)
    this.count(entry.day, n)
    this.cached = undefined
    if (n) await this.store.set(DAYS_KEY, { ...this.days })
  }

  async put(entry: Entry, opening?: Live): Promise<void> {
    const { day, id } = entry
    const parts = await this.parts(day)
    const holds = parts.filter((part) => part.entries.some((e) => e.id === id))
    const current = holds.at(-1)
    if (current && await this.replace(current, current.entries.map((e) => e.id === id ? entry : e))) return
    const last = parts.at(-1)
    const n = last ? partOf(last.key)!.n : 0
    const count = (this.days[day] ?? 0) + 1
    // Only the last append can have a projected count out of step with the part after a stop.
    if (!current) await this.store.set(DAYS_KEY, { ...this.days, [day]: count, last: day, ...(opening && { opening }) })
    if (!last || !n || current === last || last.entries.length >= PART_LENGTH || !(await this.replace(last, [...last.entries, entry]))) {
      const next = { key: `${dayKey(day)}:${n + 1}`, entries: [] }
      if (!(await this.replace(next, [entry]))) throw new Error('This entry exceeds one storage value even after compression')
      parts.push(next)
    }
    if (!current) this.count(day, count)
    else await this.removeCopies(holds, id)
  }
}
