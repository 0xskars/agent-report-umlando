// Turns agent status changes and tool calls into work spans: one entry per stretch of work in a pane.
import { words } from './grouping'
import { cleanTitle, COMMITS_MAX, dayOf, FILES_MAX, newEntry, record, type Commit, type Entry, type Report, type Status } from './model'

/** Keep closed spans briefly for late reports, never to reopen them. */
export const GAP_MS = 30 * 60_000
/** An open span that heard nothing for this long is closed at its last word. */
export const STALE_MS = 12 * 60 * 60_000

export const LIVE_KEY = 'live'

/** A pane's current or last span, kept beside its entry. */
export type Live = {
  paneKey: string
  entryId: string
  day: string
  workspaceId: string | null
  terminalId: string | null
  agent: string | null
  /** When the agent last started working; null while it waits or after it stopped. */
  workingSince: number | null
  lastAt: number
  /** When the span ended (done); null while open. */
  closedAt: number | null
  /** Git HEAD when the span started, to find its commits and files. */
  head: string | null
  path: string | null
  shared?: boolean
  hookWorkspace?: string
  dirty?: string[]
  stateAt?: number
}

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type Outcome = 'success' | 'failure' | 'cancellation' | 'superseded' | 'interruption' | 'unconfirmed'

export type StatusChange = {
  paneKey: string
  state: AgentState
  outcome?: Outcome
  title?: string
  terminalId?: string
  sessionId?: string
  runId?: string
  stateAt?: number
}

/** Where a pane runs, from Orca's workspace list. */
export type Place = {
  workspaceId: string
  workspace: string
  /** A folder workspace can hold several repositories; entries then name the one they touched. */
  kind: 'worktree' | 'folder'
  project: string | null
  repo: string | null
  branch: string | null
  path: string
}

export function parseLives(value: unknown): Live[] {
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    const v = record(item)
    if (typeof v.paneKey !== 'string' || typeof v.entryId !== 'string' || typeof v.day !== 'string' || typeof v.lastAt !== 'number') return []
    const s = (x: unknown): string | null => (typeof x === 'string' ? x : null)
    const n = (x: unknown): number | null => (typeof x === 'number' ? x : null)
    return [
      {
        paneKey: v.paneKey,
        entryId: v.entryId,
        day: v.day,
        workspaceId: s(v.workspaceId),
        terminalId: s(v.terminalId),
        agent: s(v.agent),
        workingSince: n(v.workingSince),
        lastAt: v.lastAt,
        closedAt: n(v.closedAt),
        head: s(v.head),
        path: s(v.path),
        ...(v.shared === true && { shared: true }),
        ...(typeof v.hookWorkspace === 'string' && { hookWorkspace: v.hookWorkspace }),
        ...(Array.isArray(v.dirty) && { dirty: v.dirty.filter((f): f is string => typeof f === 'string') }),
        ...(typeof v.stateAt === 'number' && { stateAt: v.stateAt })
      }
    ]
  })
}

/** What an ended run says about where the work stands. */
export function statusOf(outcome: Outcome | undefined): Status | null {
  if (outcome === 'success') return 'done'
  if (outcome === 'failure') return 'failed'
  if (outcome === 'cancellation' || outcome === 'interruption') return 'partial'
  return null
}

export type Step = {
  live: Live
  entry: Entry
  /** A new entry was made; its day's count grows. */
  created: boolean
  /** The span ended now: time to read its commits and files. */
  ended: boolean
}

export type StepContext = {
  now: number
  newId: () => string
  /** The pane's workspace, when Orca names one. */
  place: Place | null
  agent: string | null
  head: string | null
}

const span = (live: Live, now: number): number => (live.workingSince === null ? 0 : Math.max(0, now - live.workingSince))

function retitle(entry: Entry, title: string | undefined): Entry {
  if (entry.source === 'agent' || entry.edited || !title) return entry
  const clean = cleanTitle(title, entry.agent, entry.workspace)
  return clean && clean !== entry.title ? { ...entry, title: clean } : entry
}

const fallbackTitle = (agent: string | null, place: Place | null): string =>
  place ? `${agent ?? 'Agent'} in ${place.workspace}` : `${agent ?? 'Agent'} session`

/**
 * One status change applied to a pane's span. `prev` is the pane's live record and its entry, when
 * known. Null when nothing worth storing changed.
 */
export function stepStatus(prev: { live: Live; entry: Entry } | null, change: StatusChange, ctx: StepContext): Step | null {
  const { now } = ctx
  if (prev && now < (prev.live.stateAt ?? prev.live.lastAt)) return null
  if (prev && conflicts(prev.entry, change)) {
    if (change.state !== 'working') return null
    prev = null
  }
  if (prev && prev.live.closedAt === null) {
    const { live, entry } = prev
    const terminalId = change.terminalId ?? entry.terminalId
    const sessionId = change.sessionId ?? entry.sessionId
    const runId = change.runId ?? entry.runId
    const identityChanged = terminalId !== entry.terminalId || sessionId !== entry.sessionId || runId !== entry.runId
    const next = { ...live, terminalId, lastAt: now, stateAt: change.stateAt ?? now }
    const identified = { ...entry, terminalId, sessionId, ...(runId && { runId }) }
    if (change.state === 'working') {
      const titled = retitle(entry, change.title)
      if (live.workingSince !== null && titled === entry && !identityChanged) return null
      const resumed = { ...identified, title: titled.title }
      if (titled !== entry && !entry.capturedTitle && !entry.title.endsWith(` in ${entry.workspace}`)) resumed.capturedTitle = entry.title
      delete resumed.paused
      return { live: { ...next, workingSince: live.workingSince ?? now }, entry: resumed, created: false, ended: false }
    }
    const activeMs = entry.activeMs + span(live, now)
    if (change.state === 'done') {
      delete identified.paused
      const titled = entry.title === fallbackTitle(entry.agent, ctx.place) || entry.title.endsWith(` in ${entry.workspace}`) ? retitle(identified, change.title) : identified
      return {
        live: { ...next, workingSince: null, closedAt: now },
        entry: { ...titled, activeMs, endedAt: now, status: entry.status ?? statusOf(change.outcome), ...(change.outcome && { outcome: change.outcome }) },
        created: false,
        ended: true
      }
    }
    if (live.workingSince === null && entry.paused === change.state && !identityChanged) return null
    return { live: { ...next, workingSince: null }, entry: { ...identified, activeMs, paused: change.state }, created: false, ended: false }
  }

  if (change.state !== 'working' || (prev && now <= prev.live.lastAt)) return null
  const id = ctx.newId()
  const { place, agent } = ctx
  const entry = retitle(
    newEntry(id, now, {
      title: fallbackTitle(agent, place),
      project: place?.project ?? null,
      repo: place?.repo ?? null,
      workspaceId: place?.workspaceId ?? null,
      workspace: place?.workspace ?? null,
      branch: place?.branch ?? null,
      agent,
      paneKey: change.paneKey,
      terminalId: change.terminalId ?? null,
      sessionId: change.sessionId ?? null,
      ...(change.runId && { runId: change.runId })
    }),
    change.title
  )
  return {
    live: {
      paneKey: change.paneKey,
      entryId: id,
      day: entry.day,
      workspaceId: place?.workspaceId ?? null,
      terminalId: change.terminalId ?? null,
      agent,
      workingSince: now,
      lastAt: now,
      stateAt: change.stateAt ?? now,
      closedAt: null,
      head: ctx.head,
      path: place?.path ?? null
    },
    entry,
    created: true,
    ended: false
  }
}

/** Closes spans that went quiet and expires late-report candidates. */
export function sweep(lives: readonly Live[], now: number): { keep: Live[]; stale: Live[] } {
  const keep: Live[] = []
  const stale: Live[] = []
  for (const live of lives) {
    if (live.closedAt !== null) {
      if (now - live.closedAt <= GAP_MS) keep.push(live)
    } else if (now - live.lastAt > STALE_MS) stale.push(live)
    else keep.push(live)
  }
  return { keep, stale }
}

/** Whether another pane's span in the same workspace overlapped one begun at `startedAt`: still open, or ended since. */
export function overlapsOthers(lives: readonly Live[], live: Live, startedAt: number): boolean {
  return live.workspaceId !== null && lives.some((l) => l.paneKey !== live.paneKey && l.workspaceId === live.workspaceId && (l.closedAt === null || l.closedAt >= startedAt))
}

/** An entry whose span went quiet, ended at its last word. */
export function closeStale(entry: Entry, live: Live): Entry {
  if (entry.endedAt !== null) return entry
  const closed = { ...entry, endedAt: live.lastAt, activeMs: entry.activeMs + span(live, live.lastAt) }
  delete closed.paused
  return closed
}

const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch|str_replace|create_file|patch)$/i

/** Path a tool call names, relative to the workspace when inside it. */
function toolPath(input: unknown, root: string | null): string | null {
  const v = record(input)
  const raw = [v.file_path, v.path, v.notebook_path, v.filePath].find((p): p is string => typeof p === 'string' && p.length > 0)
  if (!raw) return null
  if (root && raw.startsWith(`${root.replace(/[\\/]+$/, '')}/`)) return raw.slice(root.replace(/[\\/]+$/, '').length + 1)
  return raw
}

/** A file an agent edited, from a tool call Orca reported; null for other tools. */
export function editedFile(tool: string, input: unknown, root: string | null): string | null {
  return EDIT_TOOLS.test(tool) ? toolPath(input, root) : null
}

/** An entry with more files and commits, newest commits first, capped. */
export function withWork(entry: Entry, work: { files?: readonly string[]; commits?: readonly Commit[] }): Entry {
  const files = [...new Set([...entry.files, ...(work.files ?? [])])].slice(0, FILES_MAX)
  const seen = new Set(entry.commits.map((c) => c.sha))
  const added = (work.commits ?? []).filter((c) => !seen.has(c.sha) && seen.add(c.sha))
  return files.length === entry.files.length && !added.length ? entry : { ...entry, files, commits: [...added, ...entry.commits].slice(0, COMMITS_MAX) }
}

export type Candidate = { live: Live; entry: Entry }

/** A reused terminal or pane is not proof that this is the same run. */
export function conflicts(entry: Entry, change: Pick<StatusChange, 'sessionId' | 'terminalId' | 'runId'> & { workspaceId?: string | null }): boolean {
  return (['sessionId', 'terminalId', 'runId', 'workspaceId'] as const).some((k) => entry[k] && change[k] && entry[k] !== change[k])
}

/** Only unique, compatible evidence counts; never rank concurrent agents by recency. */
export function reportTarget(candidates: readonly Candidate[], place: Place | null, now: number, report: Report, agent: string | null, nested: string | null): Candidate | null {
  const matches = candidates.filter(({ live, entry }) => {
    if (report.cwd && !place) return false
    if (place && place.workspaceId !== entry.workspaceId) return false
    if (agent && entry.agent && entry.agent !== agent) return false
    if (live.closedAt !== null && (now - live.closedAt > GAP_MS || now < live.closedAt)) return false
    if (live.lastAt > now || conflicts(entry, report)) return false
    if (report.paneKey && report.paneKey !== entry.paneKey) return false
    const identity = Boolean(report.paneKey || (report.sessionId && entry.sessionId) || (report.runId && entry.runId))
    if (!identity && (!place || dayOf(now) !== entry.day)) return false
    if (place?.kind === 'folder') {
      const roots = new Set(entry.files.map((f) => f.split('/')[0]))
      if (nested && roots.size && (!roots.has(nested) || roots.size !== 1) && entry.project === place.project) return false
      if (!identity && (!nested || (!roots.has(nested) && entry.project !== nested))) return false
    }
    return true
  })
  const runs = report.runId ? matches.filter(({ entry }) => entry.runId === report.runId) : []
  const exact = runs.length ? runs : matches.filter(({ entry }) => report.sessionId && entry.sessionId === report.sessionId)
  const pool = exact.length ? exact : matches
  const title = words(report.title)
  const titled = pool.filter(({ entry }) => {
    const tokens = words(entry.title)
    let count = 0
    for (const t of title) if (tokens.has(t)) count++
    return count >= 2 || (count === 1 && (title.size === 1 || tokens.size === 1))
  })
  if (titled.length === 1 && (pool.length === 1 || exact.length || report.paneKey || nested)) return titled[0]!
  if (pool.length !== 1) return null
  const hit = pool[0]!
  if (exact.length || report.paneKey || nested) return hit
  if (hit.live.closedAt !== null || hit.live.workingSince === null) return null
  return hit.entry.title.endsWith(` in ${hit.entry.workspace}`) || !words(hit.entry.title).size ? hit : null
}

/** The workspace a path is in: the longest workspace path that holds it. */
export function placeOfPath<P extends { path: string }>(places: readonly P[], cwd: string): P | null {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const target = norm(cwd)
  let best: P | null = null
  let length = -1
  for (const place of places) {
    const real = record(place).real
    const root = norm(typeof real === 'string' ? real : place.path)
    if (target !== root && !target.startsWith(`${root}/`)) continue
    if (root.length === length) best = null
    else if (root.length > length) {
      best = place
      length = root.length
    }
  }
  return best
}
