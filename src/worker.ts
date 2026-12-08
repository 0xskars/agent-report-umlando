// The work log's only writer: agent events, the MCP tools agents call and panel requests all land here.
import type { HostParams } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { mkdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import {
  closeStale,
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
import { branchOf, commitsSince, headOf, remoteOf, reposIn, topOf, workSince } from './git'
import { answer, type ToolHandlers } from './mcp'
import {
  AGENT_SETTING,
  applyReport,
  AUTO_SETTING,
  cleanTitle,
  dayKey,
  DAYS_KEY,
  dayOf,
  InvalidInput,
  isDay,
  newEntry,
  parseDays,
  parseEntries,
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
import {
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

export const VERSION = '0.1.3'
export const STATUS_ITEM = 'today'

/** The large view's tab: an empty file the journal editor opens by name, kept out of git. */
export const JOURNAL_FILE = '.umlando/Worklog'
const JOURNAL_IGNORE = '.umlando/.gitignore'
const JOURNAL_IGNORE_TEXT = '# Umlando: the worklog tab and summary files here stay out of git.\n*\n'
/** What the ignore file held before summaries were written here; upgraded when found. */
const OLD_IGNORE_TEXT = '# Umlando: the large view opens Worklog as a tab; it stays empty and out of git.\nWorklog\n.gitignore\n'

/** Storage key of the flag set once the panel has asked whether to show the Guide. */
export const GUIDE_SEEN_KEY = 'guide.seen'

/** Agents `agent.resume` takes. */
type ResumeAgent = HostParams<'agent.resume'>['agent']
const RESUMABLE: Record<ResumeAgent, true> = {
  claude: true, codebuddy: true, codex: true, qoder: true, 'qoder-cn': true, 'qwen-code': true, antigravity: true, opencode: true,
  opencode2: true, pi: true, 'mimo-code': true, droid: true, grok: true, devin: true, omp: true, 'prime-agent': true, copilot: true,
  cursor: true, kimi: true, muse: true, zcode: true, dsh: true, jcode: true, kiro: true, hermes: true, gemini: true
}
const isResumable = (agent: string | null): agent is ResumeAgent => !!agent && Object.hasOwn(RESUMABLE, agent)

const PLACES_TTL_MS = 5000
const STATUS_REFRESH_MS = 10 * 60_000

/** Test seams: the port the MCP server takes (tests pass 0 for a free one), how often an asked summary is looked for, and how long a launched session may stay done, or a new terminal unlisted, before its ask is dropped. */
export const options = { port: PORT, pollMs: 3000, graceMs: 10_000 }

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
  for (const [key, value] of Object.entries(meta)) {
    const match = /^ai\.([a-z0-9-]+)\/(session.*)?/i.exec(key)
    if (match) return { agent: match[1]!.toLowerCase(), sessionId: match[2] && typeof value === 'string' ? value : null }
  }
  return { agent: null, sessionId: null }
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
    const run = queue.then(fn)
    queue = run.catch(() => undefined)
    return run
  }

  const loadDay = async (day: string): Promise<Entry[]> => parseEntries(await orca.storage.get(dayKey(day)))
  const loadLives = async (): Promise<Live[]> => parseLives(await orca.storage.get(LIVE_KEY))
  const loadPending = async (): Promise<Pending[]> => parsePending(await orca.storage.get(PENDING_KEY))

  /** Stores an entry on its day, adding it when new; keeps the calendar's count right. */
  const putEntry = async (entry: Entry): Promise<void> => {
    const entries = await loadDay(entry.day)
    const at = entries.findIndex((e) => e.id === entry.id)
    if (at >= 0) entries[at] = entry
    else entries.push(entry)
    await orca.storage.set(dayKey(entry.day), entries)
    if (at < 0) {
      const days = parseDays(await orca.storage.get(DAYS_KEY))
      days[entry.day] = entries.length
      await orca.storage.set(DAYS_KEY, days)
    }
    if (entry.project && entry.endedAt !== null) {
      const projects = parseProjects(await orca.storage.get(PROJECTS_KEY))
      if ((projects[entry.project] ?? 0) < entry.startedAt) await orca.storage.set(PROJECTS_KEY, { ...projects, [entry.project]: entry.startedAt })
    }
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
  const repoAt = async (cwd: string, place: (Place & { real: string }) | null): Promise<{ project: string; repo: string | null; branch: string | null } | null> => {
    const top = await topOf(cwd)
    if (!top) return null
    const real = await realpath(top).catch(() => top)
    if (place && place.kind === 'worktree' && place.real === real) return null
    return labelRepo(real)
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

  const agentOf = async (workspaceId: string | null, terminalId: string | undefined, title: string | undefined): Promise<string | null> => {
    if (workspaceId && terminalId) {
      const listed = await orca.host.call('agents.list', { workspaceId }).catch(() => null)
      const agent = listed?.agents.find((a) => a.terminalId === terminalId)?.agent
      if (agent) return agent
    }
    return agentFromTitle(title)
  }

  /** The session's own title, cleaned like a terminal title; null when nothing readable is left. */
  const sessionTitle = async (entry: Entry): Promise<string | null> => {
    if (!entry.sessionId) return null
    const listed = await orca.host.call('agent.listSessions', { limit: 50 }).catch(() => null)
    const raw = listed?.sessions.find((s) => s.sessionId === entry.sessionId)?.title
    return (raw && cleanTitle(raw, entry.agent, entry.workspace)) || null
  }

  const onStatus = (change: StatusChange & { workspaceId: string | null }): Promise<void> =>
    serial(async () => {
      if ((await orca.settings.get(AUTO_SETTING)) === false) return
      const now = Date.now()
      const lives = await loadLives()
      const live = lives.find((l) => l.paneKey === change.paneKey) ?? null
      const entry = live ? await findEntry(live.day, live.entryId) : null
      const opening = change.state === 'working' && (!live || live.closedAt !== null)
      const place = opening ? await placeOf(change.workspaceId).catch(() => null) : null
      const step = stepStatus(live && entry ? { live, entry } : null, change, {
        now,
        newId,
        place,
        agent: opening ? await agentOf(change.workspaceId, change.terminalId, change.title) : (live?.agent ?? null),
        head: place ? await headOf(place.path) : null
      })
      if (!step) return
      let next = step.entry
      if (step.ended && step.live.path) next = withWork(next, await workSince(step.live.path, step.live.head))
      if (step.ended) {
        const where = await placeOf(next.workspaceId).catch(() => null)
        if (where?.kind === 'folder' && next.project === where.project) {
          // Another agent at work in this folder may have made its commits: trust only this pane's edits.
          const hit = await folderRepo(where.path, next, overlapsOthers(lives, step.live, next.startedAt))
          if (hit) next = withWork({ ...next, project: hit.project, repo: hit.repo, branch: hit.branch }, hit)
        }
        if (next.sessionId && !next.sessionTitle) next = { ...next, sessionTitle: await sessionTitle(next) }
        // Clean again: titles stored before cleaning still carry tags.
        const fromSession = next.sessionTitle && cleanTitle(next.sessionTitle, next.agent, next.workspace)
        if (next.source === 'auto' && fromSession && next.title.endsWith(` in ${next.workspace}`)) next = { ...next, title: fromSession }
      }
      await putEntry(next)
      const kept = sweep(lives.filter((l) => l.paneKey !== change.paneKey), now).keep
      await orca.storage.set(LIVE_KEY, [...kept, step.live])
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
      state,
      outcome: event.mainAgent?.outcome,
      title: event.title,
      terminalId: event.terminalId,
      sessionId: event.sessionId
    }).catch((error: unknown) => orca.log(`Could not record an agent status: ${message(error)}`))
  })

  orca.hooks.on('agent.tool.after', (event) => {
    if (!event.terminalId) return
    void serial(async () => {
      const live = (await loadLives()).find((l) => l.terminalId === event.terminalId && l.closedAt === null)
      const file = live && editedFile(event.tool, event.input, live.path)
      if (!live || !file) return
      const entry = await findEntry(live.day, live.entryId)
      if (!entry) return
      const next = withWork(entry, { files: [file] })
      if (next !== entry) await putEntry(next)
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

  /** Removes an asked summary's pending item, after `keep` (in the same turn), then its poll and log file; null when none was asked for, or (with `at`) it was asked again since. */
  const takePending = async (scope: Scope, name: string, at?: number, keep?: (asked: Pending) => Promise<unknown>): Promise<Pending | null> => {
    const asked = await serial(async () => {
      const pending = await loadPending()
      const found = pending.find((p) => p.scope === scope && p.name === name && (at === undefined || p.at === at))
      if (!found) return null
      await keep?.(found)
      await orca.storage.set(PENDING_KEY, pending.filter((p) => p !== found))
      return found
    })
    if (!asked) return null
    unwatch(summaryKey(scope, name))
    await removeLog(asked)
    return asked
  }

  /** Stores an asked summary and drops its pending item; null when none was asked for, or (with `at`) it was asked again since. */
  const storeSummary = (scope: Scope, name: string, text: string, at?: number): Promise<Pending | null> =>
    takePending(scope, name, at, (asked) => orca.storage.set(summaryKey(scope, name), { scope, name, text: text.trim(), at: Date.now(), agent: asked.agent }))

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
    report: async (args, meta) => {
      const report = parseReport(args)
      const cwd = report.cwd ? await realpath(report.cwd).catch(() => report.cwd!) : null
      const place = cwd ? (placeOfPath(await listPlaces(), cwd) ?? placeOfPath(await listPlaces(true), cwd)) : null
      const nested = cwd ? await repoAt(cwd, place) : null
      const caller = fromMeta(meta)
      return serial(async () => {
        const now = Date.now()
        const target = reportTarget(await loadLives(), place?.workspaceId ?? null, now)
        const current = target ? await findEntry(target.day, target.entryId) : null
        const base =
          current ??
          newEntry(newId(), now, {
            endedAt: now,
            agent: caller.agent,
            sessionId: caller.sessionId,
            project: place?.project ?? null,
            repo: place?.repo ?? null,
            workspaceId: place?.workspaceId ?? null,
            workspace: place?.workspace ?? null,
            branch: place?.branch ?? null
          })
        let entry = applyReport(base, report)
        if (nested) entry = { ...entry, ...nested }
        if (entry.sessionId && !entry.sessionTitle) entry = { ...entry, sessionTitle: await sessionTitle(entry) }
        await putEntry(entry)
        const where = entry.project ?? entry.workspace
        return `Logged "${entry.title}"${where ? ` under ${where}` : ''} on ${entry.day}.`
      })
    },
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
      const next: Entry = { ...entry, ...patch }
      await putEntry(next)
      return next
    })
  })

  orca.panels.handle('entries.remove', (input) =>
    serial(async () => {
      const entry = await entryOf(input)
      const entries = (await loadDay(entry.day)).filter((e) => e.id !== entry.id)
      await orca.storage.set(dayKey(entry.day), entries)
      const days = parseDays(await orca.storage.get(DAYS_KEY))
      if (entries.length) days[entry.day] = entries.length
      else delete days[entry.day]
      await orca.storage.set(DAYS_KEY, days)
      return { removed: 1 }
    })
  )

  /** The workspace Orca has in front, as `workspace.list` names it. */
  const focusedPlace = async (): Promise<Place | null> => {
    const context = await orca.host.call('workspace.readContext').catch(() => null)
    if (!context) return null
    const list = await listPlaces(true)
    return list.find((p) => p.workspaceId === context.workspaceId) ?? list.find((p) => p.workspace === context.displayName && p.branch === context.branch) ?? null
  }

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
    const days = Object.keys(parseDays(await orca.storage.get(DAYS_KEY))).sort().reverse().slice(0, 30)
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
      await orca.storage.set(PENDING_KEY, [...pending.filter((p) => !old(p)), asked])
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
    if (entry.terminalId) {
      const focused = await orca.host.call('terminal.focus', { terminalId: entry.terminalId }).catch(() => null)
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

  // Asked once by the panel: a fresh install (nothing logged yet) gets the Guide; an upgrade only gets the flag.
  orca.panels.handle('guide.firstRun', () =>
    serial(async () => {
      if ((await orca.storage.get(GUIDE_SEEN_KEY)) === true) return { show: false }
      const show = Object.keys(parseDays(await orca.storage.get(DAYS_KEY))).length === 0
      await orca.storage.set(GUIDE_SEEN_KEY, true)
      return { show }
    })
  )

  const refreshStatus = (): void => {
    loadDay(dayOf(Date.now()))
      .then((entries) =>
        orca.host.call('statusBar.update', {
          id: STATUS_ITEM,
          text: entries.length ? `${entries.length} today` : 'Worklog',
          tooltip: `Umlando: ${entries.length ? `${entries.length} logged today` : 'nothing logged today'}`,
          visible: true
        })
      )
      .catch((error: unknown) => orca.log(`Could not update the status bar item: ${message(error)}`))
  }
  orca.storage.onDidChange(({ key }) => {
    if (key === dayKey(dayOf(Date.now()))) refreshStatus()
  })
  refreshStatus()
  const timer = setInterval(refreshStatus, STATUS_REFRESH_MS)

  // Closes spans that went quiet while Orca was away, drops summaries that never came, and looks again for those still due.
  serial(async () => {
    const now = Date.now()
    const { keep, stale } = sweep(await loadLives(), now)
    for (const live of stale) {
      const entry = await findEntry(live.day, live.entryId)
      if (entry) await putEntry(closeStale(entry, live))
    }
    if (stale.length) await orca.storage.set(LIVE_KEY, keep)
    const pending = await loadPending()
    const fresh = pending.filter((p) => now - p.at < PENDING_MS)
    if (fresh.length !== pending.length) await orca.storage.set(PENDING_KEY, fresh)
    for (const p of pending) if (!fresh.includes(p)) await removeLog(p)
    for (const p of fresh) watch(p)
  }).catch((error: unknown) => orca.log(`Could not tidy open spans: ${message(error)}`))

  const listening = serve(options.port, (msg) => answer(msg, tools, VERSION)).then(
    async (endpoint) => {
      server = { port: endpoint.port, url: `http://127.0.0.1:${endpoint.port}/mcp`, listening: true, error: null }
      await orca.storage.set(SERVER_KEY, server)
      return endpoint
    },
    async (error: unknown) => {
      const taken = record(error).code === 'EADDRINUSE'
      server = { ...server, listening: false, error: taken ? `Port ${options.port} is taken by another program` : message(error) }
      orca.log(`The MCP server could not start: ${server.error}`)
      await orca.storage.set(SERVER_KEY, server)
      return null
    }
  )

  stopAll = async () => {
    clearInterval(timer)
    for (const w of watchers.values()) clearTimeout(w.timer)
    watchers.clear()
    await (await listening)?.close()
  }
}
