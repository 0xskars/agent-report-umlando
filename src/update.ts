// The shipped version and the update check: SemVer order and one read of this repository's latest stable GitHub release.

/** This build's version; update.test.ts holds it to orca-plugin.json, so the Guide and the MCP server name what shipped. */
export const VERSION = '0.2.1'

export const REPO = '0xskars/agent-report-umlando'
/** GitHub's public REST endpoint for the newest release that is neither a draft nor a prerelease. */
export const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`
/** Umlando in Orca's plugin catalog; its Open in Orca shows the plugin in Orca's Settings → Plugins. */
export const CATALOG_URL = 'https://orca.dev/plugins/0xskars/agent-report-umlando'
/** A release's page, built from a checked version rather than a URL GitHub sends. */
export const releaseUrl = (version: string): string => `https://github.com/${REPO}/releases/tag/v${version}`

export const CHECK_TIMEOUT_MS = 8000
const MAX_BYTES = 1 << 20

export type SemVer = { major: number; minor: number; patch: number; pre: (string | number)[] }

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/

/** SemVer 2.0 with an optional leading `v`; build metadata is dropped, since it has no order. */
export function parseSemVer(text: string): SemVer | null {
  const m = text.length <= 128 ? SEMVER.exec(text) : null
  if (!m) return null
  const [major, minor, patch] = [m[1], m[2], m[3]].map(Number) as [number, number, number]
  if (![major, minor, patch].every(Number.isSafeInteger)) return null
  const pre = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
  if (pre.some((p) => typeof p === 'number' && !Number.isSafeInteger(p))) return null
  return { major, minor, patch, pre }
}

/** SemVer precedence: a prerelease sorts before its release, numeric identifiers before alphanumeric ones. */
export function compareSemVer(a: SemVer, b: SemVer): -1 | 0 | 1 {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x !== typeof y) return typeof x === 'number' ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

const show = (v: SemVer): string => `${v.major}.${v.minor}.${v.patch}${v.pre.length ? `-${v.pre.join('.')}` : ''}`

/** The stable version a `releases/latest` answer names, or null for a draft, a prerelease or anything malformed. */
export function readRelease(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null
  const r = body as Record<string, unknown>
  if (r.draft !== false || r.prerelease !== false || typeof r.tag_name !== 'string') return null
  const v = parseSemVer(r.tag_name)
  return v && !v.pre.length ? show(v) : null
}

export type FailReason = 'offline' | 'timeout' | 'rate-limited' | 'no-release' | 'unreadable' | 'unavailable'
export type Check =
  | { state: 'current' | 'newer' | 'ahead'; current: string; latest: string }
  | { state: 'failed'; current: string; reason: FailReason; retryAt: number | null }

export const FAIL_REASONS: readonly FailReason[] = ['offline', 'timeout', 'rate-limited', 'no-release', 'unreadable', 'unavailable']

/** How `current` stands against the latest stable release `latest`. */
export function verdict(current: string, latest: string): Check {
  const a = parseSemVer(current)
  const b = parseSemVer(latest)
  if (!a || !b) return { state: 'failed', current, reason: 'unreadable', retryAt: null }
  const order = compareSemVer(a, b)
  return { state: order === 0 ? 'current' : order < 0 ? 'newer' : 'ahead', current, latest: show(b) }
}

/** A failed check as the panel shows it; `retryAt` from GitHub's rate-limit headers. */
const failed = (reason: FailReason, retryAt: number | null = null): Check => ({ state: 'failed', current: VERSION, reason, retryAt })

export type Fetcher = (url: string, init: { method: 'GET'; headers: Record<string, string>; redirect: 'error'; credentials: 'omit'; signal: AbortSignal }) => Promise<Response>

/** When GitHub says to come back: `retry-after` seconds, else the rate-limit window's reset. */
function retryAt(headers: Headers, now: number): number | null {
  const after = Number(headers.get('retry-after'))
  if (after > 0) return now + after * 1000
  const reset = Number(headers.get('x-ratelimit-reset'))
  return reset > 0 ? reset * 1000 : null
}

/** One anonymous GET of the latest release, cut off after `timeoutMs`: no token, cookies or data of the person. */
export async function checkLatest(fetcher: Fetcher, timeoutMs = CHECK_TIMEOUT_MS, now = Date.now): Promise<Check> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  try {
    const response = await fetcher(LATEST_API, {
      method: 'GET',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'agent-report-umlando' },
      redirect: 'error',
      credentials: 'omit',
      signal: abort.signal
    })
    const limited = response.status === 429 || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))
    if (limited) return failed('rate-limited', retryAt(response.headers, now()))
    if (response.status === 404) return failed('no-release')
    if (!response.ok) return failed('unavailable')
    if (!response.body || Number(response.headers.get('content-length')) > MAX_BYTES) return failed('unreadable')
    // Count decoded body bytes as they arrive, even for compressed or chunked replies.
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let bytes = 0
    let text = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BYTES) return failed('unreadable')
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return failed('unreadable')
    }
    const latest = readRelease(body)
    return latest ? verdict(VERSION, latest) : failed('unreadable')
  } catch {
    return failed(abort.signal.aborted ? 'timeout' : 'offline')
  } finally {
    clearTimeout(timer)
    abort.abort() // Stop any unread body on an early return.
  }
}

/** The worker's answer, as the panel reads it; anything else is a failure to show. */
export function parseCheck(value: unknown): Check {
  const r = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  if (r.current !== VERSION) return failed('unavailable')
  if (r.state === 'current' || r.state === 'newer' || r.state === 'ahead') {
    if (typeof r.latest !== 'string' || parseSemVer(r.latest)?.pre.length !== 0) return failed('unreadable')
    return verdict(VERSION, r.latest)
  }
  const reason = FAIL_REASONS.find((f) => f === r.reason) ?? 'unavailable'
  return failed(reason, typeof r.retryAt === 'number' ? r.retryAt : null)
}
