// The work log's only writer: agent events, the MCP tools agents call and panel requests all land here.
import type { HostParams, JsonValue } from 'orca/host'
import { Worklog } from './store'
import { choices, erase, inventory, plan, recover, unchanged, type Day } from './cleanup'
import { Usage } from './usage'
import { GROUPING_KEY } from './grouping'
import type { OrcaWorkerApi, PanelCaller } from 'orca/worker'
import { createHash, randomUUID } from 'node:crypto'
import { ORGANIZE_MS } from './organize'
import { organizer } from './organizer'
import { mkdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import {
  closeStale,
  conflicts,
  GAP_MS,
  editedFile,
  LIVE_KEY,
  overlapsOthers,
  parseLives,
  placeOfPath,
  reportTarget,
  stepStatus,
  sweep,
  withWork,
  type Live,
  type Place,
  type StatusChange
} from './capture'
import { branchOf, commitsSince, dirtyFiles, headOf, remoteOf, reposIn, topOf, workSince } from './git'
import { answer, type ToolHandlers } from './mcp'
import {
  AGENT_SETTING,
  applyReport,
  AUTO_SETTING,
  cleanTitle,
  dayOf,
  InvalidInput,
  isDay,
  newEntry,
  parsePatch,
  parseReport,
  parseProjects,
  PROJECTS_KEY,
  record,
  SERVER_KEY,
  type Commit,
  type Entry
} from './model'
import { PORT, serve } from './server'
import { checkLatest, VERSION, type Check, type Fetcher } from './update'
import {
  addDays,
  AUTO_AGENT,
  FALLBACK_AGENT,
  isScope,
  logFile,
  logFileText,
  NO_PROJECT,
  parsePending,
  parseTarget,
  PENDING_KEY,
  PENDING_MS,
  scopeDays,
  SUMMARY_AGENTS,
  summaryFile,
  summaryKey,
  summaryName,
  SUMMARY_DIR,
  summaryPrompt,
  weekDays,
  type Pending,
  type Scope,
  type TargetSession
} from './summary'

export const STATUS_ITEM = 'today'

/** The large view's tab: an empty file the journal editor opens by name, kept out of git. */
export const JOURNAL_FILE = '.umlando/Worklog'
const JOURNAL_IGNORE = '.umlando/.gitignore'
const JOURNAL_IGNORE_TEXT = '# Umlando: the worklog tab and summary files here stay out of git.\n*\n'
/** What the ignore file held before summaries were written here; upgraded when found. */
const OLD_IGNORE_TEXT = '# Umlando: the large view opens Worklog as a tab; it stays empty and out of git.\nWorklog\n.gitignore\n'

/** Storage key of the flag set once the panel has asked whether to show the Guide. */
export const GUIDE_SEEN_KEY = 'guide.seen'

/** Agents `agent.resume` takes; a plain set, so the typings of an older or newer Orca still compile. */
type ResumeAgent = HostParams<'agent.resume'>['agent']
const RESUMABLE: ReadonlySet<string> = new Set([
  'claude', 'codebuddy', 'codex', 'qoder', 'qoder-cn', 'qwen-code', 'antigravity', 'opencode', 'opencode2', 'pi', 'mimo-code', 'droid', 'grok',
  'devin', 'omp', 'prime-agent', 'copilot', 'cursor', 'kimi', 'muse', 'zcode', 'dsh', 'jcode', 'kiro', 'hermes', 'gemini'
])
const isResumable = (agent: string | null): agent is ResumeAgent => !!agent && RESUMABLE.has(agent)

const PLACES_TTL_MS = 5000
const STATUS_REFRESH_MS = 10 * 60_000

/** Test seams: the port the MCP server takes (tests pass 0 for a free one), how often an asked summary is looked for, how long a launched session may stay done, or a new terminal unlisted, before its ask is dropped, and the update check's fetch. */
export const options: { port: number; pollMs: number; graceMs: number; organizeMs: number; fetch: Fetcher } = {
  port: PORT,
  pollMs: 3000,
  graceMs: 10_000,
  organizeMs: ORGANIZE_MS,
  fetch: (url, init) => fetch(url, init)
}

let stopAll: (() => Promise<void>) | undefined

export async function deactivate(): Promise<void> {
  await stopAll?.()
  stopAll = undefined
}

const invalid = (message: string): Error => Object.assign(new Error(message), { code: 'invalid_params' })
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const newId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

/** Request input checks throw InvalidInput; panels get it as invalid_params. */
function checked<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    throw error instanceof InvalidInput ? invalid(error.message) : error
  }
}

async function ensureFile(path: string, text: string): Promise<void> {
  try {
    await readFile(path, 'utf8')
  } catch {
    await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true })
    await writeFile(path, text, { flag: 'wx' }).catch(() => undefined)
  }
}

/** Keeps `.umlando/` out of git in a workspace, upgrading the ignore file older versions wrote. */
async function ensureIgnore(root: string): Promise<void> {
  const path = `${root}/${JOURNAL_IGNORE}`
  if ((await readFile(path, 'utf8').catch(() => null)) === OLD_IGNORE_TEXT) await writeFile(path, JOURNAL_IGNORE_TEXT)
  else await ensureFile(path, JOURNAL_IGNORE_TEXT)
}

/** Guesses the agent from its terminal title when Orca does not say. */
function agentFromTitle(title: string | undefined): string | null {
  if (!title) return null
  if (/^\W*claude\b/i.test(title)) return 'claude'
  if (/^\W*(oc\b|opencode)/i.test(title)) return 'opencode'
  if (/π/.test(title)) return 'omp'
  if (/^\W*codex\b/i.test(title)) return 'codex'
  return null
}

/** The agent and session an MCP client names in its request metadata, such as `ai.opencode/sessionID`. */
function fromMeta(meta: Record<string, unknown>): { agent: string | null; sessionId: string | null } {
  let agent: string | null = null
  for (const [key, value] of Object.entries(meta)) {
    const match = /^ai\.([a-z0-9-]+)\/(.+)$/i.exec(key)
    if (!match) continue
    agent = match[1]!.toLowerCase()
    if (/^session(?:_?id)?$/i.test(match[2]!) && typeof value === 'string' && value) return { agent, sessionId: value }
  }
  return { agent, sessionId: null }
}

const baseName = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? path

function dayLabel(day: string): string {
  return new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
}

function scopeLabel(scope: Scope, day: string, project: string | null): string {
  if (scope === 'day') return dayLabel(day)
  if (scope === 'week') {
    const days = weekDays(day)
    const short = (d: string): string => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
    return `the week of ${short(days[0]!)} to ${short(days[6]!)} ${days[6]!.slice(0, 4)}`
  }
  return `${project ?? 'work without a project'} over the ${scopeDays('project', day).length} days to ${dayLabel(day)}`
}

export default function activate(orca: OrcaWorkerApi): void {
  let queue: Promise<unknown> = Promise.resolve()
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(async () => {
      if (!full) return fn()
      // Reconcile only after the complete operation, never between the projected
      // calendar and the actual part, or just because a smaller write succeeded.
      const before = usage.bytes
      const measured = usage.historicalBytes !== undefined
      const result = await fn()
      if (full && usage.canResume && (!measured || usage.bytes < before)) {
        full = false
        if (warning === fullMessage) warning = ''
        changed()
        await usage.set(SERVER_KEY, discovery(warning ? 2 : 0)).catch(announce)
      }
      return result
    })
    queue = run.catch(() => undefined)
    return run
  }

  let warning = ''
  let full = false
  let dismissed = false
  let lastNotice = ''
  const fullMessage = 'Your work log is full. New entries aren’t being saved.'
  const refused = 'Report not saved. The work log is full. The user needs to free space in the Umlando panel.'
  const notice = () => {
    const used = usage.used
    if (full || used >= 100) return { kind: 'full', text: fullMessage }
    const early = !dismissed && used >= 80
    return {
      kind: early ? 'early' : 'error',
      text: [early ? `Your work log is ${used}% full.` : '', warning].filter(Boolean).join(' ')
    }
  }
  const updateStatus = (): void => {
    const { kind, text } = notice()
    const count = log.days[dayOf(Date.now())] ?? 0
    const label = kind === 'full' ? 'Work log full · Not saving' : kind === 'early' ? `Work log ${usage.used}% full` : text ? 'Work log error' : count ? `${count} today` : 'Worklog'
    const tooltip = kind === 'early' || kind === 'full' ? `${text} Free space in the Umlando panel.` : text || `Umlando: ${count ? `${count} logged today` : 'nothing logged today'}`
    void orca.host.call('statusBar.update', {
      id: STATUS_ITEM, text: label, tooltip: tooltip.slice(0, 256), visible: true
    }).catch((error: unknown) => orca.log(`Could not update the status bar item: ${message(error)}`))
  }
  const changed = (): void => {
    if (usage.used >= 100) full = true
    if (usage.used < 80) dismissed = false
    const state = notice()
    if (lastNotice === state.text) return
    lastNotice = state.text
    orca.panels.post('log.warning', state)
    updateStatus()
  }
  const usage = new Usage(orca.storage, changed)
  orca.storage.onDidChange(({ key }) => {
    if (key === GROUPING_KEY || key === 'ui') void serial(() => usage.preference(key)).catch(announce)
  })

  // A panel may be closed when a capture fails. Reserve one digit in the server record for the next start.
  // Store the port once, not also in a URL: the space saved pays for a legacy log's byte counter.
  const discovery = (failure: number) => ({ port: server.port, listening: server.listening, failure, ...(server.error && { error: server.error }) })
  const announce = async (error: unknown): Promise<void> => {
    const reason = message(error)
    full ||= /storage exceeds/i.test(reason)
    warning = full ? fullMessage : `Work log error: ${reason}`
    orca.log(`${warning} (${reason})`)
    changed()
    if (server.listening && openingLog) {
      await usage.set(SERVER_KEY, discovery(full ? 1 : 2))
        .catch((e: unknown) => orca.log(`Could not persist the warning: ${message(e)}`))
    }
  }
  const warn = async (error: unknown): Promise<never> => {
    await announce(error)
    throw new Error(warning)
  }
  const save = (key: string, value: JsonValue): Promise<void> => usage.set(key, value).catch(warn)
  orca.panels.handle('view.refused', (reason) => serial(async () => {
    await announce(new Error(`View preferences were not saved: ${String(reason).slice(0, 200)}`))
    return null
  }))
  const log = new Worklog(usage, (text) => {
    orca.log(text)
    if (full || warning === text) return
    warning = text
    changed()
  })
  // A failed index read must not poison every event until the next restart.
  let openingLog: Promise<void> | undefined
  let measuring: ReturnType<typeof setTimeout> | undefined
  const measure = (): void => {
    measuring = setTimeout(() => {
      void serial(() => usage.measureNext(log.days)).then((more) => { if (more) measure() }, announce)
    }, 0)
  }
  const opened = (): Promise<void> => openingLog ??= (async () => {
    await recover(orca.storage)
    await usage.start()
    const opening = await log.open()
    clearTimeout(measuring)
    measure()
    if (!opening) return
    const lives = await loadLives()
    if (!lives.some((l) => l.entryId === opening.entryId)) await usage.set(LIVE_KEY, [...lives, opening]).catch(announce)
  })().catch((error: unknown) => {
    openingLog = undefined
    return warn(error)
  })
  const loadDay = async (day: string): Promise<Entry[]> => {
    await opened()
    return log.load(day)
  }
  orca.panels.handle('entries.days', () => serial(async () => {
    await opened()
    return log.days
  }))
  orca.panels.handle('log.warning', () => notice())
  orca.panels.handle('log.dismiss', () => serial(async () => {
    if (notice().kind === 'full') return null
    if (warning) await save(SERVER_KEY, discovery(0))
    dismissed = true
    warning = ''
    changed()
    return null
  }))
  const loadLives = async (): Promise<Live[]> => parseLives(await orca.storage.get(LIVE_KEY))
  const loadPending = async (): Promise<Pending[]> => parsePending(await orca.storage.get(PENDING_KEY))

  /** Stores an entry on its day, adding it when new; keeps the calendar's count right. */
  const putEntry = async (entry: Entry, opening?: Live): Promise<string> => {
    await opened()
    if (full && !(await log.load(entry.day)).some((e) => e.id === entry.id)) throw new Error(fullMessage)
    await log.put(entry, opening).catch(warn)
    updateStatus()
    if (entry.project && entry.endedAt !== null) {
      try {
        const projects = parseProjects(await orca.storage.get(PROJECTS_KEY))
        if ((projects[entry.project] ?? 0) < entry.startedAt) await usage.set(PROJECTS_KEY, { ...projects, [entry.project]: entry.startedAt })
      } catch (error) {
        // The entry is durable: do not tell an agent to submit it twice.
        await announce(error)
        return ` Project list not updated. ${warning}`
      }
    }
    return ''
  }

  const findEntry = async (day: string, id: string): Promise<Entry | null> => (await loadDay(day)).find((e) => e.id === id) ?? null

  const entryOf = async (input: unknown): Promise<Entry> => {
    const { day, id } = record(input)
    if (!isDay(day)) throw invalid('day must be a date such as 2026-12-05')
    if (typeof id !== 'string' || !id) throw invalid('id must be an entry id from that day')
    const entry = await findEntry(day, id)
    if (!entry) throw invalid(`no entry ${id} on ${day}`)
    return entry
  }

  // Workspaces as entries name them, refreshed when one is missing; repo names are read from git once per path.
  let places: (Place & { real: string })[] = []
  let placesAt = 0
  const repos = new Map<string, string | null>()
  const listPlaces = async (force = false): Promise<(Place & { real: string })[]> => {
    if (!force && Date.now() - placesAt < PLACES_TTL_MS) return places
    const { workspaces } = await orca.host.call('workspace.list')
    places = await Promise.all(
      workspaces
        .filter((w) => w.hostId === null || w.hostId === 'local')
        .map(async (w) => {
          if (!repos.has(w.path)) repos.set(w.path, await remoteOf(w.path))
          return {
            workspaceId: w.id,
            workspace: w.name,
            kind: w.kind,
            project: w.project ?? w.name,
            repo: repos.get(w.path) ?? null,
            branch: w.branch,
            path: w.path,
            real: await realpath(w.path).catch(() => w.path)
          }
        })
    )
    placesAt = Date.now()
    return places
  }
  const placeOf = async (workspaceId: string | null): Promise<Place | null> => {
    if (!workspaceId) return null
    const find = (list: Place[]): Place | null => list.find((p) => p.workspaceId === workspaceId) ?? null
    return find(await listPlaces()) ?? find(await listPlaces(true))
  }

  const remoteFor = async (path: string): Promise<string | null> => {
    if (!repos.has(path)) repos.set(path, await remoteOf(path))
    return repos.get(path) ?? null
  }

  /** A repository as entries name it: the project Orca shows for it, else its folder name. */
  const labelRepo = async (top: string): Promise<{ project: string; repo: string | null; branch: string | null }> => {
    const real = await realpath(top).catch(() => top)
    const known = (await listPlaces()).find((p) => p.real === real && p.kind === 'worktree')
    return { project: known?.project ?? baseName(real), repo: await remoteFor(real), branch: await branchOf(real) }
  }

  /** The repository a path is in, when it is not simply the workspace's own: a repo inside a folder workspace, or outside any workspace. */
  const repoAt = async (cwd: string, place: (Place & { real: string }) | null) => {
    const top = await topOf(cwd)
    if (!top) return null
    const real = await realpath(top).catch(() => top)
    if (place && place.kind === 'worktree' && place.real === real) return null
    return { root: baseName(real), label: await labelRepo(real) }
  }

  /** In a folder workspace, the one repository a span committed to or edited files in; null when none or several. With `ownOnly`, its edits alone count and no commits come along. */
  const folderRepo = async (
    folder: string,
    entry: Entry,
    ownOnly: boolean
  ): Promise<{ project: string; repo: string | null; branch: string | null; commits: Commit[]; files: string[] } | null> => {
    const repoPaths = await reposIn(folder)
    const touched = new Set(entry.files.map((f) => f.split('/')[0]))
    const found = await Promise.all(repoPaths.map(async (path) => ({ path, work: ownOnly ? { commits: [], files: [] } : await commitsSince(path, entry.startedAt) })))
    const hits = found.filter((f) => f.work.commits.length > 0 || touched.has(baseName(f.path)))
    const hit = hits[0]
    if (!hit || hits.length > 1) return null
    return { ...(await labelRepo(hit.path)), commits: hit.work.commits, files: hit.work.files }
  }

  const agentOf = async (workspaceId: string | null, change: StatusChange) => {
    if (!workspaceId || !change.terminalId) return null
    const listed = await orca.host.call('agents.list', { workspaceId }).catch(() => null)
    const agents = listed?.agents.filter((a) => a.terminalId === change.terminalId && (!change.sessionId || !a.sessionId || a.sessionId === change.sessionId))
    return agents?.length === 1 ? agents[0] : null
  }

  /** The session's own title, cleaned like a terminal title; null when nothing readable is left. */
  const sessionTitle = async (entry: Entry): Promise<string | null> => {
    if (!entry.sessionId) return null
    const listed = await orca.host.call('agent.listSessions', { limit: 50 }).catch(() => null)
    const raw = listed?.sessions.find((s) => s.sessionId === entry.sessionId)?.title
    return (raw && cleanTitle(raw, entry.agent, entry.workspace)) || null
  }

  /** Always close quiet entries before forgetting the corresponding live records. */
  const tidy = async (now: number): Promise<Live[]> => {
    const lives = await loadLives()
    const { keep, stale } = sweep(lives, now)
    for (const live of stale) {
      const entry = await findEntry(live.day, live.entryId)
      if (entry) await putEntry(closeStale(entry, live))
    }
    if (keep.length !== lives.length) await save(LIVE_KEY, keep)
    return keep
  }

  // Keep a bounded event watermark even for a done that arrived before its start.
  const watermarks = new Map<string, number>()

  const onStatus = (change: StatusChange & { workspaceId: string | null; hookWorkspace: string | null; receivedAt: number }): Promise<void> =>
    serial(async () => {
      if ((await orca.settings.get(AUTO_SETTING)) === false) return
      const now = change.stateAt ?? change.receivedAt
      const stamp = JSON.stringify([change.paneKey, change.sessionId, change.runId])
      if (now < (watermarks.get(stamp) ?? 0)) return
      watermarks.delete(stamp)
      watermarks.set(stamp, now)
      if (watermarks.size > 512) watermarks.delete(watermarks.keys().next().value!)
      const lives = await tidy(change.receivedAt)
      let live: Live | undefined
      for (const l of lives) if (l.paneKey === change.paneKey) live = l
      if (live && now < (live.stateAt ?? live.lastAt)) return
      let entry = live ? await findEntry(live.day, live.entryId) : null
      // Pre-0.2 captures did not distinguish user edits from automatic titles.
      if (entry?.source === 'auto' && live?.stateAt === undefined) entry = { ...entry, edited: true }
      const replaced = live && entry && conflicts(entry, change)
      if (replaced && change.state !== 'working') return
      if (replaced && live && entry && live.closedAt === null) {
        await putEntry(closeStale(entry, live))
        live.closedAt = live.lastAt
        live.workingSince = null
      }
      const opening = change.state === 'working' && (!live || !entry || live.closedAt !== null)
      const place = opening ? await placeOf(change.workspaceId).catch(() => null) : null
      const root = place?.kind === 'worktree' ? place.path : null
      const [listed, head, dirty] = await Promise.all([
        opening ? agentOf(change.workspaceId, change) : null,
        root ? headOf(root) : null,
        root ? dirtyFiles(root) : undefined
      ])
      const agent = opening ? listed?.agent ?? agentFromTitle(change.title) : live?.agent ?? null
      if (listed && listed.stateStartedAt <= change.receivedAt) {
        change.sessionId ??= listed.sessionId ?? undefined
        if (!cleanTitle(change.title ?? '', agent, place?.workspace ?? null)) change.title = listed.task?.title ?? change.title
      }
      const step = stepStatus(live && entry && !replaced ? { live, entry } : null, change, { now, newId, place, agent, head })
      if (!step) return
      let next = step.entry
      if (step.created) {
        if (change.hookWorkspace) step.live.hookWorkspace = change.hookWorkspace
        if (next.sessionId || next.runId) {
          const pending = (await loadDay(next.day)).filter((e) =>
            e.reportedAt && e.reportedAt >= now && e.reportedAt - now <= GAP_MS && !e.capturedTitle && !e.edited &&
            e.startedAt === e.endedAt && (!e.paneKey || e.paneKey === change.paneKey) &&
            (!e.workspaceId || e.workspaceId === change.workspaceId) && (!e.agent || !agent || e.agent === agent) &&
            !conflicts(e, change) && (e.runId && e.runId === next.runId || e.sessionId && e.sessionId === next.sessionId) &&
            (!e.repo || e.repo === next.repo) && (!e.project || e.project === next.project))
          if (pending.length === 1) {
            const report = pending[0]!
            step.live.entryId = report.id
            next = { ...next, ...report, capturedTitle: next.title, startedAt: now, endedAt: null, agent: report.agent ?? agent,
              workspace: next.workspace, workspaceId: next.workspaceId, branch: next.branch, repo: next.repo, project: next.project,
              paneKey: next.paneKey, terminalId: next.terminalId, sessionId: next.sessionId ?? report.sessionId }
          }
        }
        if (dirty) step.live.dirty = dirty
        if (change.workspaceId && !next.workspaceId) next.workspaceId = step.live.workspaceId = change.workspaceId
        for (const other of lives) {
          const path = step.live.path
          const nested = path && other.path && (path === other.path || path.startsWith(`${other.path}/`) || other.path.startsWith(`${path}/`))
          if (other.closedAt !== null || (!nested && (!next.workspaceId || other.workspaceId !== next.workspaceId))) continue
          other.shared = step.live.shared = true
        }
      }
      if (step.ended) {
        const where = await placeOf(next.workspaceId).catch(() => null)
        const shared = step.live.shared || overlapsOthers(lives, step.live, next.startedAt)
        if (where?.kind === 'worktree' && step.live.path && !shared) next = withWork(next, await workSince(step.live.path, step.live.head, step.live.dirty))
        if (where?.kind === 'folder' && !next.edited) {
          const hit = await folderRepo(where.path, next, shared)
          if (hit && (next.project === where.project || next.project === hit.project)) next = withWork({ ...next, project: hit.project, repo: hit.repo, branch: hit.branch }, hit)
        }
        if (next.sessionId && !next.sessionTitle) next = { ...next, sessionTitle: await sessionTitle(next) }
        const fromSession = next.sessionTitle && cleanTitle(next.sessionTitle, next.agent, next.workspace)
        if (!next.edited && next.source === 'auto' && fromSession && next.title.endsWith(` in ${next.workspace}`)) next = { ...next, title: fromSession }
        delete step.live.dirty
      }
      await putEntry(next, step.created ? step.live : undefined)
      await save(LIVE_KEY, [...lives.filter((l) => l.entryId !== next.id), step.live])
    })

  /** Terminals given an asked summary, with when each reported done; null while working on it, `ARMING` until a session that was already idle starts on it. */
  const ARMING = -1
  const followed = new Map<string, number | null>()

  orca.events.on('agent.status.changed', (event) => {
    const state = event.mainAgent?.state ?? event.state
    const terminal = event.terminalId
    const was = terminal ? followed.get(terminal) : undefined
    if (terminal && was !== undefined) followed.set(terminal, state !== 'done' ? null : was === null ? Date.now() : was)
    return onStatus({
      paneKey: event.paneKey,
      workspaceId: event.workspaceListId ?? event.workspaceId,
      hookWorkspace: event.workspaceId,
      state,
      outcome: event.mainAgent?.outcome,
      title: event.title,
      terminalId: event.terminalId,
      sessionId: event.sessionId,
      receivedAt: event.receivedAt,
      stateAt: event.mainAgent?.stateStartedAt && event.mainAgent.stateStartedAt <= event.receivedAt ? event.mainAgent.stateStartedAt : event.receivedAt,
      runId: typeof record(event).runId === 'string' ? String(record(event).runId) : undefined
    }).catch((error: unknown) => orca.log(`Could not record an agent status: ${message(error)}`))
  })

  const handledEdits = new Set<string>()
  orca.hooks.on('agent.tool.after', (event) => {
    if (!event.terminalId || !editedFile(event.tool, event.input, null)) return
    const receivedAt = Date.now()
    void serial(async () => {
      if ((await orca.settings.get(AUTO_SETTING)) === false) return
      if (event.callId) {
        const key = JSON.stringify([event.terminalId, event.callId])
        if (handledEdits.has(key)) return
        handledEdits.add(key)
        if (handledEdits.size > 512) handledEdits.delete(handledEdits.values().next().value!)
      }
      const lives = await loadLives()
      const active = lives.filter((l) => l.terminalId === event.terminalId && l.closedAt === null &&
        (!event.workspaceId || !l.workspaceId || event.workspaceId === l.workspaceId || event.workspaceId === l.hookWorkspace))
      const live = active.length === 1 ? active[0] : null
      const file = live && editedFile(event.tool, event.input, live.path)
      if (!live || !file) return
      const entry = await findEntry(live.day, live.entryId)
      if (!entry) return
      const next = withWork(entry, { files: [file] })
      if (next !== entry) {
        await putEntry(next)
        live.lastAt = Math.max(live.lastAt, receivedAt)
        await save(LIVE_KEY, lives)
      }
    }).catch((error: unknown) => orca.log(`Could not record a tool call: ${message(error)}`))
  })

  // Asked summaries: one poll chain each, by storage key; `terminalId` names a launched session followed for done.
  const watchers = new Map<string, { timer: ReturnType<typeof setTimeout>; terminalId: string | null }>()
  const unwatch = (key: string): void => {
    const watcher = watchers.get(key)
    if (!watcher) return
    clearTimeout(watcher.timer)
    if (watcher.terminalId) followed.delete(watcher.terminalId)
    watchers.delete(key)
  }

  /** Deletes the work log file an ask wrote for its agent. */
  const removeLog = async (asked: Pending): Promise<void> => {
    if (asked.file) await unlink(logFile(asked.file)).catch(() => undefined)
  }

  type Selection = { panel: PanelCaller; ticket: string; rows: Map<string, Day>; dates: string[]; expires: number; review?: string; enough?: boolean }
  const reviewDays = async (rows: Map<string, Day>, dates: string[]) => {
    // An upgrade may still be measuring legacy history when the chooser opens.
    while (full && usage.historicalBytes === undefined) await usage.measureNext(log.days)
    const result = await plan(orca.storage, rows, dates, usage.historicalBytes, discovery(0))
    const needed = full ? usage.shortfall(result.bytes, result.freedKeys) : undefined
    return { result, needed }
  }
  const selections = new Map<string, Selection>()
  const selection = (panel: PanelCaller, ticket: unknown): Selection => {
    const current = selections.get(panel.id)
    if (!current || current.panel.surface !== panel.surface || current.panel.contributionId !== panel.contributionId ||
        current.ticket !== ticket || current.expires < Date.now()) throw invalid('Open Choose days to delete again.')
    return current
  }
  orca.panels.handle('log.space', async (nonce, { panel, signal }) => {
    if (typeof nonce !== 'string' || !nonce || nonce.length > 64) throw invalid('Open Choose days to delete in Umlando.')
    await serial(opened)
    const rows = await inventory(orca.storage, usage.changed)
    if (signal.aborted) return []
    for (const [id, s] of selections) if (s.expires < Date.now()) selections.delete(id)
    const ticket = randomUUID()
    selections.set(panel.id, { panel, ticket, rows, dates: [], expires: Date.now() + 10 * 60_000 })
    // A dev request can supply an arbitrary panel ID. Never return the ticket in its response.
    orca.panels.post('log.ticket', { nonce, ticket }, { panel: panel.id })
    return choices(rows, dayOf(Date.now()))
  })
  orca.panels.handle('log.review', (input, { panel }) => serial(async () => {
    const { ticket, dates } = record(input)
    const current = selection(panel, ticket)
    if (!Array.isArray(dates) || !dates.every(isDay)) throw invalid('Choose the days to delete.')
    unchanged(usage, current.rows, dates, dayOf(Date.now()))
    const { result: { count, bytes, damaged, ambiguous }, needed } = await reviewDays(current.rows, dates)
    current.dates = dates
    current.review = randomUUID()
    current.enough = needed === null
    return { count, bytes, damaged, ambiguous, ...(needed !== undefined && { needed }), review: current.review }
  }))
  orca.panels.handle('log.delete', (input, { panel }) => serial(async () => {
    const { ticket, review } = record(input)
    const { rows, dates, review: approvedReview, enough } = selection(panel, ticket)
    if (!approvedReview || approvedReview !== review) throw invalid('Review the selected days again.')
    selections.delete(panel.id)
    unchanged(usage, rows, dates, dayOf(Date.now()))
    // The selection may have stayed open across a report. Never count its new IDs as orphans.
    const refresh = new Set([...usage.changed].filter(([day, v]) => isDay(day) && rows.get(day)?.revision !== v).map(([day]) => day))
    if (refresh.size) for (const [day, row] of await inventory(orca.storage, usage.changed, refresh)) rows.set(day, row)
    const { result: approved, needed } = await reviewDays(rows, dates)
    if (enough && needed) throw invalid('Available space changed. Open the list again to check how much to delete.')
    const cancelled = (await loadPending()).filter((p) => p.scope === 'day' && dates.includes(p.name))
    selections.clear()
    orca.panels.post('log.removing', dates)
    // Never publish a new discovery record or reuse cached parts over an unfinished erase.
    openingLog = undefined
    clearTimeout(measuring)
    try {
      await erase(orca.storage, approved)
      for (const p of cancelled) {
        unwatch(summaryKey(p.scope, p.name))
        await removeLog(p)
      }
      warning = ''
      dismissed = false
      await opened()
      // If the legacy log had no checkpoint, finish sizing the remaining days
      // before letting a queued report observe the old refusal.
      while (full && usage.historicalBytes === undefined && usage.used < 100) await usage.measureNext(log.days)
      if (!await usage.get(SERVER_KEY)) await save(SERVER_KEY, discovery(full ? 1 : 0))
      changed()
      updateStatus()
      return { bytes: approved.bytes }
    } catch (error) {
      return warn(error)
    } finally {
      orca.panels.post('log.removed', dates)
    }
  }))

  /** Removes an asked summary's pending item, after `keep` (in the same turn), then its poll and log file; null when none was asked for, or (with `at`) it was asked again since. */
  const takePending = async (scope: Scope, name: string, at?: number, keep?: (asked: Pending) => Promise<unknown>): Promise<Pending | null> => {
    const asked = await serial(async () => {
      const pending = await loadPending()
      const found = pending.find((p) => p.scope === scope && p.name === name && (at === undefined || p.at === at))
      if (!found) return null
      await keep?.(found)
      await save(PENDING_KEY, pending.filter((p) => p !== found))
      return found
    })
    if (!asked) return null
    unwatch(summaryKey(scope, name))
    await removeLog(asked)
    return asked
  }

  /** Stores an asked summary and drops its pending item; null when none was asked for, or (with `at`) it was asked again since. */
  const storeSummary = (scope: Scope, name: string, text: string, at?: number): Promise<Pending | null> =>
    takePending(scope, name, at, (asked) => save(summaryKey(scope, name), { scope, name, text: text.trim(), at: Date.now(), agent: asked.agent }))

  /** Polls for the file an asked summary's agent writes and takes it once its size holds between two polls; drops the ask when it times out, its terminal closes, or its session finished working on it and wrote nothing. */
  const watch = (asked: Pending): void => {
    const { file, terminalId, workspaceId } = asked
    const key = summaryKey(asked.scope, asked.name)
    // A session busy when asked may finish its earlier work first, so only its terminal closing ends the ask.
    const follow = asked.queued ? null : terminalId
    unwatch(key)
    if (follow) followed.set(follow, asked.launched ? null : ARMING)
    let size = -1
    let seen = false
    /** Takes the file as it is, when it holds text. */
    const store = async (): Promise<boolean> => {
      const text = file ? await readFile(file, 'utf8').catch(() => '') : ''
      if (!text.trim()) return false
      if (file && (await storeSummary(asked.scope, asked.name, text, asked.at))) await unlink(file).catch(() => undefined)
      return true
    }
    /** Whether its agent can no longer answer: its session finished working on it, or the terminal is closed (or never showed). */
    const gone = async (): Promise<boolean> => {
      if (!terminalId || !workspaceId) return false
      const doneAt = follow ? followed.get(follow) : null
      if (typeof doneAt === 'number' && doneAt !== ARMING && Date.now() - doneAt >= options.graceMs) return true
      const listed = await orca.host.call('terminal.list', { workspaceId }).catch(() => null)
      if (!listed) return false
      if (listed.terminals.some((t) => t.id === terminalId)) {
        seen = true
        return false
      }
      return !listed.truncated && (seen || Date.now() - asked.at >= options.graceMs)
    }
    const poll = async (): Promise<boolean> => {
      if (!(await loadPending()).some((p) => p.scope === asked.scope && p.name === asked.name && p.at === asked.at)) return false
      const now = file
        ? await stat(file).then(
            (s) => s.size,
            () => -1
          )
        : -1
      const steady = now > 0 && now === size
      size = now
      if (steady && (await store())) return false
      if (Date.now() - asked.at < PENDING_MS && !(await gone())) return true
      // Nobody writes any more: a file left behind still counts.
      if (!(await store())) await takePending(asked.scope, asked.name, asked.at)
      return false
    }
    const next = (): void => {
      const timer = setTimeout(() => {
        void poll()
          .catch((error: unknown) => {
            orca.log(`Could not follow an asked summary: ${message(error)}`)
            return true
          })
          .then((again) => {
            if (watchers.get(key)?.timer !== timer) return
            if (again) next()
            else unwatch(key)
          })
      }, options.pollMs)
      watchers.set(key, { timer, terminalId: follow })
    }
    next()
  }

  const tools: ToolHandlers = {
    report: (args, meta) => serial(async () => {
      const now = Date.now()
      const report = parseReport(args)
      const caller = fromMeta(meta)
      if (caller.sessionId && report.sessionId && caller.sessionId !== report.sessionId) throw new InvalidInput('Conflicting session IDs')
      if (caller.sessionId) report.sessionId = caller.sessionId
      const cwd = report.cwd ? await realpath(report.cwd).catch(() => report.cwd!) : null
      const place = cwd ? (placeOfPath(await listPlaces(), cwd) ?? placeOfPath(await listPlaces(true), cwd)) : null
      const nested = cwd ? await repoAt(cwd, place) : null
      const lives = (await orca.settings.get(AUTO_SETTING)) === false ? [] : await tidy(now)
      const recent = lives.filter((l) => place ? l.workspaceId === place.workspaceId : !cwd && (report.sessionId || report.paneKey || report.runId))
      const today = dayOf(now)
      const days = new Set([today, ...recent.map((l) => l.day)])
      if (report.reportId || now - new Date(`${today}T00:00:00`).getTime() < GAP_MS) days.add(addDays(today, -1))
      const entries = (await Promise.all([...days].map(loadDay))).flat()
      const byId = new Map(entries.map((e) => [e.id, e]))
      const candidates = recent.flatMap((live) => {
        const entry = byId.get(live.entryId)
        if (!entry || (nested && entry.repo && nested.label.repo && entry.repo !== nested.label.repo)) return []
        if (nested && entry.project !== place?.project && entry.project !== nested.label.project) return []
        return [{ live, entry }]
      })
      const target = reportTarget(candidates, place, now, report, caller.agent, nested?.root ?? null)
      const current = target?.entry
      const key = createHash('sha256').update(JSON.stringify([caller.agent, { ...report, cwd }])).digest('hex')
      const duplicate = entries.find((e) => {
        if (e.reportKey !== key) return false
        if (report.reportId) return true
        if (!e.reportedAt || now - e.reportedAt >= GAP_MS) return false
        if (!current) return Boolean(report.runId || (report.sessionId && candidates.length === 0))
        return current.id === e.id || (current.source === 'agent' && e.paneKey === current.paneKey && e.reportedAt >= current.startedAt)
      })
      if (duplicate) return `Already logged "${duplicate.title}" on ${duplicate.day}.`
      const fill = current && target.live.stateAt !== undefined && current.source === 'auto' && !current.edited && !current.body
      const base = fill ? current : newEntry(newId(), now, {
        endedAt: now, project: place?.project ?? current?.project ?? null, repo: place?.repo ?? current?.repo ?? null,
        workspaceId: place?.workspaceId ?? current?.workspaceId ?? null, workspace: place?.workspace ?? current?.workspace ?? null,
        branch: place?.branch ?? current?.branch ?? null
      })
      let entry: Entry = {
        ...applyReport(base, report), ...nested?.label, reportKey: key, reportedAt: now,
        agent: current?.agent ?? caller.agent, sessionId: current?.sessionId ?? report.sessionId ?? null,
        terminalId: current?.terminalId ?? null, paneKey: current?.paneKey ?? report.paneKey ?? null
      }
      const runId = current?.runId ?? report.runId
      if (runId) entry.runId = runId
      if (entry.sessionId && !entry.sessionTitle) entry = { ...entry, sessionTitle: await sessionTitle(entry) }
      const note = await putEntry(entry)
      const where = entry.project ?? entry.workspace
      return `Logged "${entry.title}"${where ? ` under ${where}` : ''} on ${entry.day}.${note}`
    }).catch((error: unknown) => {
      if (message(error) === fullMessage) throw new Error(refused)
      throw error
    }),
    summary: async (args) => {
      const { scope, name, text } = record(args)
      if (!isScope(scope)) throw new InvalidInput('scope must be day, week or project')
      if (typeof name !== 'string' || typeof text !== 'string' || !text.trim()) throw new InvalidInput('name and a markdown text are required')
      const asked = await storeSummary(scope, name, text)
      if (!asked) throw new InvalidInput(`No summary was asked for ${scope} ${name}`)
      if (asked.file) await unlink(asked.file).catch(() => undefined)
      return 'Saved. Thank you; you can stop now.'
    }
  }

  orca.panels.handle('entries.update', async (input) => {
    const patch = checked(() => parsePatch(input))
    return serial(async () => {
      const entry = await entryOf(input)
      const next: Entry = { ...entry, ...patch, edited: true }
      await putEntry(next)
      return next
    })
  })

  orca.panels.handle('entries.remove', (input) =>
    serial(async () => {
      const entry = await entryOf(input)
      await log.remove(entry).catch(warn)
      updateStatus()
      const lives = await loadLives()
      if (lives.some((l) => l.entryId === entry.id)) await save(LIVE_KEY, lives.filter((l) => l.entryId !== entry.id))
      return { removed: 1 }
    })
  )

  /** The workspace Orca has in front, as `workspace.list` names it. */
  const focusedPlace = async (): Promise<Place | null> => {
    const context = await orca.host.call('workspace.readContext').catch(() => null)
    if (!context) return null
    const list = await listPlaces(true)
    if (context.workspaceId) return list.find((p) => p.workspaceId === context.workspaceId) ?? null
    const matches = list.filter((p) => p.workspace === context.displayName && p.branch === context.branch)
    return matches.length === 1 ? matches[0]! : null
  }

  const stopOrganizer = organizer(orca, { focusedPlace, loadDay, ensureIgnore, timeoutMs: options.organizeMs })

  /** The focused workspace's agent sessions that have a terminal; `busy` while working or blocked, `at` when its state began. */
  const sessionsHere = async (): Promise<(TargetSession & { at: number })[]> => {
    const listed = await orca.host.call('agents.list').catch(() => null)
    return (listed?.agents ?? []).flatMap((a) => {
      if (!a.terminalId) return []
      const agent = a.agent ?? agentFromTitle(a.title ?? undefined) ?? 'agent'
      const title = (a.title && cleanTitle(a.title, agent, null)) || ''
      return [{ terminalId: a.terminalId, agent, title, busy: a.state === 'working' || a.state === 'blocked', at: a.stateStartedAt }]
    })
  }

  /** Where Summarize runs unless told: the workspace's one agent session, busy or not; null when there is none, or several and only a person knows which one they are in. */
  const onlySession = <T extends TargetSession>(sessions: readonly T[]): { session: T | null; several: boolean } => ({
    session: sessions.length === 1 ? sessions[0]! : null,
    several: sessions.length > 1
  })

  /** The agent a new session starts with: the setting's, or with auto the agent of the newest logged entry that names one, else claude. */
  const newSessionAgent = async (): Promise<string> => {
    const setting = await orca.settings.get(AGENT_SETTING)
    if (typeof setting === 'string' && setting && setting !== AUTO_AGENT) return setting
    await opened()
    const days = Object.keys(log.days).sort().reverse().slice(0, 30)
    for (const d of days) {
      const agent = (await loadDay(d)).sort((a, b) => b.startedAt - a.startedAt).find((e) => e.agent)?.agent
      if (agent) return agent
    }
    return FALLBACK_AGENT
  }

  orca.panels.handle('summary.targets', async () => {
    // Newest state first, so the session just used sits on top.
    const sessions = ((await focusedPlace()) ? await sessionsHere() : []).sort((a, b) => b.at - a.at)
    const { session, several } = onlySession(sessions)
    const agent = await newSessionAgent()
    return {
      sessions: sessions.map(({ terminalId, agent, title, busy }) => ({ terminalId, agent, title, busy })),
      auto: session ? { kind: 'session', terminalId: session.terminalId } : several ? null : { kind: 'new', agent },
      agents: [...new Set<string>([...SUMMARY_AGENTS, agent])]
    }
  })

  orca.panels.handle('summary.ask', async (input) => {
    const { scope, day, project, target } = record(input)
    if (!isScope(scope)) throw invalid('scope must be day, week or project')
    if (!isDay(day)) throw invalid('day must be a date such as 2026-12-05')
    if (scope === 'project' && typeof project !== 'string') throw invalid('a project summary needs project')
    const picked = target === undefined || target === null ? null : parseTarget(target)
    if (target != null && !picked) throw invalid('target must be { kind: "session", terminalId } or { kind: "new", agent }')
    const only = scope === 'project' ? (project as string) : null
    const entries = (await Promise.all(scopeDays(scope, day).map(loadDay))).flat().filter((e) => !only || (e.project ?? NO_PROJECT) === only)
    if (!entries.length) throw invalid('Nothing is logged there yet')
    const focused = await focusedPlace()
    const latest = [...entries].sort((a, b) => b.startedAt - a.startedAt).find((e) => e.workspaceId)
    const place = focused ?? (latest ? await placeOf(latest.workspaceId) : null)
    if (!place) throw invalid('Open a workspace first: the summary agent starts in one')
    // Sessions count only in the focused workspace, where the files go.
    const sessions = focused && picked?.kind !== 'new' ? await sessionsHere() : []
    let session: TargetSession | null = null
    if (picked?.kind === 'session') {
      session = sessions.find((s) => s.terminalId === picked.terminalId) ?? null
      if (!session) throw invalid('That session is gone')
    } else if (!picked) {
      const here = onlySession(sessions)
      if (here.several) throw invalid('Pick a session: there is more than one agent here')
      session = here.session
    }
    const agent = session?.agent ?? (picked?.kind === 'new' ? picked.agent : await newSessionAgent())
    const name = summaryName(scope, day, only)
    const root = place.path.replace(/[\\/]+$/, '')
    const file = `${root}/${SUMMARY_DIR}/${summaryFile(scope, name)}`
    const log = logFile(file)
    await ensureIgnore(root)
    await mkdir(`${root}/${SUMMARY_DIR}`, { recursive: true })
    // A file left from an earlier ask would pass for the new summary.
    await unlink(file).catch(() => undefined)
    const label = scopeLabel(scope, day, only)
    await writeFile(log, logFileText(label, file, scope, name, entries))
    const prompt = summaryPrompt(scope, name, label, log, file)
    const failed = async (what: string): Promise<never> => {
      await unlink(log).catch(() => undefined)
      throw Object.assign(new Error(what), { code: 'action_failed' })
    }
    let terminalId: string
    if (session) {
      terminalId = session.terminalId
      const sent = await orca.host.call('terminal.sendText', { terminalId, text: prompt, enter: true }).catch((error: unknown) => failed(`Could not reach ${agent}: ${message(error)}`))
      if (!sent.accepted) await failed(`Could not reach ${agent}: the session did not take the prompt`)
    } else {
      const started = await orca.host.call('agent.launch', { workspaceId: place.workspaceId, agent, prompt }).catch((error: unknown) => failed(`Could not start ${agent}: ${message(error)}`))
      terminalId = started.terminalId
    }
    const asked: Pending = { scope, name, at: Date.now(), agent, file, terminalId, workspaceId: place.workspaceId, launched: !session, queued: session?.busy ?? false }
    const replaced = await serial(async () => {
      const pending = await loadPending()
      const old = (p: Pending): boolean => (p.scope === scope && p.name === name) || p.file === file
      await save(PENDING_KEY, [...pending.filter((p) => !old(p)), asked])
      return pending.filter(old)
    })
    // The new log took the place of one at the same path.
    for (const p of replaced) if (p.file !== file) await removeLog(p)
    watch(asked)
    return { agent, name }
  })

  orca.panels.handle('summary.cancel', async (input) => {
    const { scope, name } = record(input)
    if (!isScope(scope)) throw invalid('scope must be day, week or project')
    if (typeof name !== 'string' || !name) throw invalid('name must be the asked summary, such as 2026-12-05')
    return { cancelled: (await takePending(scope, name)) !== null }
  })

  orca.panels.handle('entry.open', async (input) => {
    const entry = await entryOf(input)
    const terminal = entry.terminalId
    const linked = terminal && entry.sessionId && entry.workspaceId
      ? await orca.host.call('agents.list', { workspaceId: entry.workspaceId }).catch(() => null)
      : null
    const reused = linked?.agents.some((a) => a.terminalId === terminal && a.sessionId && a.sessionId !== entry.sessionId)
    if (terminal && !reused) {
      const focused = await orca.host.call('terminal.focus', { terminalId: terminal }).catch(() => null)
      if (focused?.focused) return { opened: 'terminal' }
    }
    if (!entry.workspaceId) throw invalid('This entry names no workspace')
    await orca.host.call('workspace.open', { workspaceId: entry.workspaceId })
    return { opened: 'workspace' }
  })

  orca.panels.handle('entry.resume', async (input) => {
    const entry = await entryOf(input)
    if (!entry.sessionId || !entry.workspaceId || !isResumable(entry.agent)) throw invalid('This entry has no session to resume')
    const { terminalId } = await orca.host.call('agent.resume', {
      workspaceId: entry.workspaceId,
      agent: entry.agent,
      sessionId: entry.sessionId
    })
    return { terminalId }
  })

  // The large view: the journal editor in a tab of the focused workspace, on an empty `.umlando/Worklog`.
  const openJournal = async (): Promise<{ opened: true }> => {
    const place = await focusedPlace()
    if (!place) throw invalid('Open a workspace first: the large view opens as one of its tabs')
    const root = place.path.replace(/[\\/]+$/, '')
    await ensureIgnore(root)
    await ensureFile(`${root}/${JOURNAL_FILE}`, '')
    return orca.host.call('editor.open', { workspaceId: place.workspaceId, path: JOURNAL_FILE })
  }
  orca.panels.handle('journal.open', openJournal)
  orca.commands.register('umlando.openJournal', async () => {
    await openJournal()
    return 'Opened the worklog'
  })

  let server: { port: number; url: string; listening: boolean; error: string | null } = { port: options.port, url: '', listening: false, error: null }
  orca.panels.handle('server.info', async () => {
    await listening
    return server
  })

  // Only on a click in the Guide: one read of the latest GitHub release, shared by clicks and panels that overlap.
  let checking: Promise<Check> | null = null
  orca.panels.handle('version.check', () => {
    checking ??= checkLatest(options.fetch).finally(() => {
      checking = null
    })
    return checking
  })

  // Asked once by the panel: a fresh install (nothing logged yet) gets the Guide; an upgrade only gets the flag.
  orca.panels.handle('guide.firstRun', () =>
    serial(async () => {
      if ((await orca.storage.get(GUIDE_SEEN_KEY)) === true) return { show: false }
      await opened()
      const show = Object.keys(log.days).length === 0
      await save(GUIDE_SEEN_KEY, true)
      return { show }
    })
  )

  const timer = setInterval(() => {
    updateStatus()
    void serial(() => tidy(Date.now())).catch((error: unknown) => orca.log(`Could not close quiet spans: ${message(error)}`))
  }, STATUS_REFRESH_MS)

  // Closes spans that went quiet while Orca was away, drops summaries that never came, and looks again for those still due.
  serial(async () => {
    await opened()
    const now = Date.now()
    await tidy(now)
    const pending = await loadPending()
    const fresh = pending.filter((p) => now - p.at < PENDING_MS)
    if (fresh.length !== pending.length) await save(PENDING_KEY, fresh)
    for (const p of pending) if (!fresh.includes(p)) await removeLog(p)
    for (const p of fresh) watch(p)
  }).catch((error: unknown) => orca.log(`Could not tidy open spans: ${message(error)}`))

  const publishServer = (): Promise<void> => serial(async () => {
    if (!openingLog) return
    const previous = record(await orca.storage.get(SERVER_KEY).catch(announce)).failure
    if (previous === 1 && !full) {
      // A legacy calendar has no byte checkpoint yet. Resolve a pending refusal
      // before answering the first report, not from a partially measured total.
      while (usage.historicalBytes === undefined && usage.used < 100) await usage.measureNext(log.days)
      full = !usage.canResume
    }
    if (!warning && previous === 2) warning = 'A work log write failed. Check the plugin log for details.'
    changed()
    updateStatus()
    // Refusing the discovery record must not take down the running MCP server or prevent shutdown.
    await save(SERVER_KEY, discovery(full ? 1 : warning ? 2 : 0)).catch(() => undefined)
  })
  const listening = serve(options.port, (msg) => answer(msg, tools, VERSION)).then(
    async (endpoint) => {
      server = { port: endpoint.port, url: `http://127.0.0.1:${endpoint.port}/mcp`, listening: true, error: null }
      await publishServer()
      return endpoint
    },
    async (error: unknown) => {
      const taken = record(error).code === 'EADDRINUSE'
      server = { ...server, listening: false, error: taken ? `Port ${options.port} is taken by another program` : message(error) }
      orca.log(`The MCP server could not start: ${server.error}`)
      await publishServer()
      return null
    }
  )

  stopAll = async () => {
    clearInterval(timer)
    clearTimeout(measuring)
    for (const w of watchers.values()) clearTimeout(w.timer)
    watchers.clear()
    await stopOrganizer()
    await (await listening)?.close()
  }
}
