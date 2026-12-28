import type { JsonValue, StorageApi } from 'orca/host'
import { LIVE_KEY } from './capture'
import { GROUPING_KEY } from './grouping'
import { DAYS_KEY, isDay, PROJECTS_KEY, record, SERVER_KEY } from './model'
import { PENDING_KEY } from './summary'
import { partOf } from './store'

const globals = new Set([DAYS_KEY, SERVER_KEY, LIVE_KEY, PROJECTS_KEY, PENDING_KEY, GROUPING_KEY, 'ui', 'guide.seen'])
const encoder = new TextEncoder()

/** Orca writes the entire object with two-space indentation. Replace the four bytes of
 * outer braces/newlines with the two bytes between fields (comma and newline). */
export function fieldBytes(key: string, value: unknown): number {
  return encoder.encode(JSON.stringify({ [key]: value }, null, 2)).length - 2
}

export function percent(bytes: number, keys: number): number {
  return Math.floor(100 * Math.max(bytes / 5242880, keys / 1024))
}

/** The calendar checkpoints the size of cold history, excluding the day about to change.
 * A stop on either side of a part write is safe: the next start measures that day and the
 * handful of shared fields, never every day. An older writer drops the checkpoint. */
export class Usage {
  private raw: StorageApi
  private sizes = new Map<string, number>()
  private history = 0
  private shared = 0
  private hot = ''
  private known = false
  private index: Record<string, JsonValue> = {}
  private keysNow = new Set<string>()
  private notify: () => void
  private stale = new Set<string>()
  readonly changed = new Map<string, number>()

  constructor(raw: StorageApi, notify: () => void) {
    this.raw = raw
    this.notify = notify
  }

  get bytes(): number { return this.history + this.shared + 2 }
  get used(): number { return percent(this.bytes, this.keysNow.size) }
  get historicalBytes(): number | undefined { return this.known ? this.history : undefined }
  get(key: string) { return this.raw.get(key) }
  keys() { return this.raw.keys() }

  private group(key: string): string {
    return partOf(key)?.day ?? key
  }

  private remember(key: string, size: number): void {
    const delta = size - (this.sizes.get(key) ?? 0)
    if (globals.has(key)) this.shared += delta
    else this.history += delta
    if (size) {
      this.keysNow.add(key)
      this.sizes.set(key, size)
    } else {
      this.keysNow.delete(key)
      this.sizes.delete(key)
    }
    this.stale.delete(key)
  }

  async start(): Promise<void> {
    this.index = record(await this.get(DAYS_KEY)) as Record<string, JsonValue>
    this.keysNow = new Set(await this.keys())
    this.hot = String(this.index.except ?? this.index.last ?? '')
    this.known = typeof this.index.cold === 'number'
    this.history = this.known ? Number(this.index.cold) : 0
    this.shared = 0
    this.sizes.clear()
    this.stale.clear()
    for (const key of this.keysNow) {
      if (globals.has(key) || this.group(key) === this.hot) {
        const value = key === DAYS_KEY ? this.index : await this.get(key)
        this.remember(key, fieldBytes(key, value))
      } else if (!this.known) this.stale.add(key)
    }
    this.known ||= !this.stale.size
    this.notify()
  }

  /** One legacy field per turn, behind queued reports. A write to an unmeasured field
   * already tells us its new size, so it needn't be read at all. */
  async measureNext(days?: Record<string, number>): Promise<boolean> {
    if (this.known) return false
    const key = this.stale.values().next().value
    if (key) this.remember(key, fieldBytes(key, await this.get(key)))
    this.notify()
    if (this.stale.size) return true
    this.known = true
    // Use the worker's reconciled counts, not a downgraded writer's partial calendar.
    if (this.keysNow.has(DAYS_KEY) && this.bytes + 32 <= 5242880) await this.calendar({ ...this.index, ...days }, this.hot)
    return false
  }

  async preference(key: string): Promise<void> {
    const value = await this.get(key)
    this.remember(key, value === null ? 0 : fieldBytes(key, value))
    this.notify()
  }

  /** A cold field's old bytes are already in the checkpoint, not yet in the map. */
  private async size(key: string): Promise<number> {
    if (!this.keysNow.has(key)) return 0
    if (!this.sizes.has(key)) this.sizes.set(key, fieldBytes(key, await this.get(key)))
    return this.sizes.get(key)!
  }

  private async calendar(value: Record<string, JsonValue>, hot: string): Promise<void> {
    const next = { ...value }
    if (this.index.check) next.check = this.index.check
    delete next.except
    delete next.cold
    if (this.known) {
      let cold = this.history
      if (hot === this.hot && typeof this.index.cold === 'number') cold = this.index.cold
      else if (hot) for (const key of this.keysNow) if (this.group(key) === hot) cold -= await this.size(key)
      next.cold = cold
      if (hot && hot !== next.last) next.except = hot
    }
    await this.raw.set(DAYS_KEY, next)
    this.index = next
    this.hot = hot
    this.remember(DAYS_KEY, fieldBytes(DAYS_KEY, next))
    this.notify()
  }

  private async prepare(key: string): Promise<void> {
    if (globals.has(key)) return
    const group = this.group(key)
    if (this.known && group !== this.hot) await this.calendar(this.index, group)
    this.changed.set(group, (this.changed.get(group) ?? 0) + 1)
  }

  async set(key: string, value: JsonValue): Promise<void> {
    if (key === DAYS_KEY) {
      const index = value as Record<string, JsonValue>
      return this.calendar(index, isDay(index.last) ? index.last : this.hot)
    }
    await this.prepare(key)
    await this.raw.set(key, value)
    this.remember(key, fieldBytes(key, value))
    this.notify()
  }

  async delete(key: string): Promise<void> {
    await this.prepare(key)
    await this.raw.delete(key)
    this.remember(key, 0)
    this.notify()
  }
}
