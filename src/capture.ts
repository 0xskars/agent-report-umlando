// Turns agent status changes and tool calls into work spans: one entry per stretch of work in a pane.
import { cleanTitle, COMMITS_MAX, dayOf, FILES_MAX, newEntry, record, type Commit, type Entry, type Status } from './model'

/** Work that resumes within this long after a pane went done continues the same entry. */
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
        path: s(v.path)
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
  if (entry.source === 'agent' || !title) return entry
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
  if (prev && prev.live.closedAt === null) {
    const { live, entry } = prev
    if (change.state === 'working') {
      const titled = retitle(entry, change.title)
      if (live.workingSince !== null && titled === entry) return null
      return {
        live: { ...live, workingSince: live.workingSince ?? now, lastAt: now },
        entry: { ...titled, terminalId: change.terminalId ?? titled.terminalId, sessionId: change.sessionId ?? titled.sessionId },
        created: false,
        ended: false
      }
    }
    const activeMs = entry.activeMs + span(live, now)
    if (change.state === 'done') {
      return {
        live: { ...live, workingSince: null, lastAt: now, closedAt: now },
        entry: { ...retitle(entry, change.title), activeMs, endedAt: now, status: entry.status ?? statusOf(change.outcome), sessionId: change.sessionId ?? entry.sessionId },
        created: false,
        ended: true
      }
    }
    if (live.workingSince === null) return null
    return { live: { ...live, workingSince: null, lastAt: now }, entry: { ...entry, activeMs }, created: false, ended: false }
  }

  if (change.state !== 'working') return null

  if (prev && prev.live.closedAt !== null && now - prev.live.closedAt <= GAP_MS && dayOf(now) === prev.live.day) {
    return {
      live: { ...prev.live, workingSince: now, lastAt: now, closedAt: null },
      entry: { ...retitle(prev.entry, change.title), endedAt: null, status: null },
      created: false,
      ended: false
    }
  }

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
      sessionId: change.sessionId ?? null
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
      closedAt: null,
      head: ctx.head,
      path: place?.path ?? null
    },
    entry,
    created: true,
    ended: false
  }
}

/** Closes spans that went quiet, and forgets ended ones too old to resume. */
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
export const closeStale = (entry: Entry, live: Live): Entry =>
  entry.endedAt !== null ? entry : { ...entry, endedAt: live.lastAt, activeMs: entry.activeMs + (live.workingSince === null ? 0 : Math.max(0, live.lastAt - live.workingSince)) }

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
  const commits = [...(work.commits ?? []).filter((c) => !seen.has(c.sha)), ...entry.commits].slice(0, COMMITS_MAX)
  return files.length === entry.files.length && commits.length === entry.commits.length ? entry : { ...entry, files, commits }
}

/**
 * The span a report belongs to: in its workspace, the one working now, else one still open, else
 * the latest that ended within the gap. Without a workspace, only a single working span counts.
 */
export function reportTarget(lives: readonly Live[], workspaceId: string | null, now: number): Live | null {
  const latest = (list: Live[]): Live | null => list.sort((a, b) => b.lastAt - a.lastAt)[0] ?? null
  if (!workspaceId) {
    const working = lives.filter((l) => l.closedAt === null && l.workingSince !== null)
    return working.length === 1 ? working[0]! : null
  }
  const mine = lives.filter((l) => l.workspaceId === workspaceId)
  return (
    latest(mine.filter((l) => l.closedAt === null && l.workingSince !== null)) ??
    latest(mine.filter((l) => l.closedAt === null)) ??
    latest(mine.filter((l) => l.closedAt !== null && now - l.closedAt <= GAP_MS))
  )
}

/** The workspace a path is in: the longest workspace path that holds it. */
export function placeOfPath<P extends { path: string }>(places: readonly P[], cwd: string): P | null {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '')
  const target = norm(cwd)
  let best: P | null = null
  for (const place of places) {
    const root = norm(place.path)
    if ((target === root || target.startsWith(`${root}/`)) && (!best || root.length > norm(best.path).length)) best = place
  }
  return best
}
