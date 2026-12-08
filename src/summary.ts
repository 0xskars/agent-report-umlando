// Summaries: plain counts of a day, week or project, and the prompt that asks an agent for prose.
import { dayOf, record, type Entry, type Status } from './model'

export const SCOPES = ['day', 'week', 'project'] as const
export type Scope = (typeof SCOPES)[number]
export const isScope = (value: unknown): value is Scope => SCOPES.includes(value as Scope)

/** Days a project summary looks back over, the chosen day included. */
export const PROJECT_DAYS = 14

export type Count = { name: string; entries: number }
export type ProjectDigest = Count & { activeMs: number; titles: string[] }
export type OpenItem = { id: string; day: string; title: string; status: Status | null; next: string[] }

export type Digest = {
  entries: number
  activeMs: number
  projects: ProjectDigest[]
  agents: Count[]
  kinds: Count[]
  /** Work that is partial, blocked or failed, or still names next steps. */
  open: OpenItem[]
}

/** The name work without a project goes by in digests and project summaries. */
export const NO_PROJECT = 'No project'

function counted(names: readonly (string | null)[]): Count[] {
  const map = new Map<string, number>()
  for (const name of names) if (name) map.set(name, (map.get(name) ?? 0) + 1)
  return [...map].map(([name, entries]) => ({ name, entries })).sort((a, b) => b.entries - a.entries || a.name.localeCompare(b.name))
}

export function digest(entries: readonly Entry[]): Digest {
  const projects = new Map<string, ProjectDigest>()
  for (const entry of [...entries].sort((a, b) => b.startedAt - a.startedAt)) {
    const name = entry.project ?? NO_PROJECT
    const p = projects.get(name) ?? { name, entries: 0, activeMs: 0, titles: [] }
    p.entries += 1
    p.activeMs += entry.activeMs
    p.titles.push(entry.title)
    projects.set(name, p)
  }
  return {
    entries: entries.length,
    activeMs: entries.reduce((sum, e) => sum + e.activeMs, 0),
    projects: [...projects.values()].sort((a, b) => b.entries - a.entries || a.name.localeCompare(b.name)),
    agents: counted(entries.map((e) => e.agent)),
    kinds: counted(entries.map((e) => e.kind)),
    open: entries
      .filter((e) => e.status === 'partial' || e.status === 'blocked' || e.status === 'failed' || (e.next.length > 0 && e.status !== 'done'))
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((e) => ({ id: e.id, day: e.day, title: e.title, status: e.status, next: e.next }))
  }
}

/** 4h 12m, 35m, under a minute as <1m. */
export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '<1m'
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h ${m}m`
}

/** "7 entries · 3 projects · 4h 12m" */
export function digestLine(d: Digest): string {
  if (d.entries === 0) return 'Nothing logged'
  const parts = [`${d.entries} ${d.entries === 1 ? 'entry' : 'entries'}`, `${d.projects.length} ${d.projects.length === 1 ? 'project' : 'projects'}`]
  if (d.activeMs >= 60_000) parts.push(duration(d.activeMs))
  return parts.join(' · ')
}

const at = (day: string): Date => new Date(`${day}T12:00:00`)

export function addDays(day: string, n: number): string {
  const d = at(day)
  d.setDate(d.getDate() + n)
  return dayOf(d.getTime())
}

/** Monday to Sunday of the week holding `day`. */
export function weekDays(day: string): string[] {
  const offset = (at(day).getDay() + 6) % 7
  const monday = addDays(day, -offset)
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i))
}

/** ISO week name, such as 2026-W49. */
export function weekKey(day: string): string {
  const d = at(day)
  const thursday = new Date(d)
  thursday.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7))
  const jan4 = new Date(thursday.getFullYear(), 0, 4)
  const week = 1 + Math.round(((thursday.getTime() - jan4.getTime()) / 86_400_000 - 3 + ((jan4.getDay() + 6) % 7)) / 7)
  return `${thursday.getFullYear()}-W${String(week).padStart(2, '0')}`
}

/** The days a summary covers. */
export function scopeDays(scope: Scope, day: string): string[] {
  if (scope === 'day') return [day]
  if (scope === 'week') return weekDays(day)
  return Array.from({ length: PROJECT_DAYS }, (_, i) => addDays(day, i - PROJECT_DAYS + 1))
}

/** The stored name of a summary: day `2026-12-05`, week `2026-W49`, project `acme/web@2026-12-05`. */
export function summaryName(scope: Scope, day: string, project?: string | null): string {
  if (scope === 'day') return day
  if (scope === 'week') return weekKey(day)
  return `${project ?? NO_PROJECT}@${day}`
}

export const summaryKey = (scope: Scope, name: string): string => `summary:${scope}:${name}`

/** Folder of a workspace, relative to its root, where summary agents write their summaries. */
export const SUMMARY_DIR = '.umlando/summaries'

/** The file a summary agent writes, safe in any folder: `day-2026-12-05.md`, `week-2026-W49.md`, `project-acme-web-2026-12-05.md`. */
export function summaryFile(scope: Scope, name: string): string {
  return `${scope}-${name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'none'}.md`
}

export type Summary = { scope: Scope; name: string; text: string; at: number; agent: string | null }

export function parseSummary(value: unknown): Summary | null {
  const v = record(value)
  if (!isScope(v.scope) || typeof v.name !== 'string' || typeof v.text !== 'string' || typeof v.at !== 'number') return null
  return { scope: v.scope, name: v.name, text: v.text, at: v.at, agent: typeof v.agent === 'string' ? v.agent : null }
}

/** Summaries an agent was asked for and has not written yet. */
export const PENDING_KEY = 'pending'
/** An asked summary that has not arrived after this long is dropped. */
export const PENDING_MS = 15 * 60_000

/** `file`: the absolute path the agent writes to, null for items stored before agents wrote files; `terminalId` and `workspaceId`: where it was asked, null for older items; `launched`: Umlando started that session for it; `queued`: the session was busy when asked. */
export type Pending = { scope: Scope; name: string; at: number; agent: string; file: string | null; terminalId: string | null; workspaceId: string | null; launched: boolean; queued: boolean }

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)

export function parsePending(value: unknown): Pending[] {
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    const v = record(item)
    return isScope(v.scope) && typeof v.name === 'string' && typeof v.at === 'number' && typeof v.agent === 'string'
      ? [
          {
            scope: v.scope,
            name: v.name,
            at: v.at,
            agent: v.agent,
            file: text(v.file),
            terminalId: text(v.terminalId),
            workspaceId: text(v.workspaceId),
            launched: v.launched === true,
            queued: v.queued === true
          }
        ]
      : []
  })
}

/** The work log file an asked agent reads, beside the summary file it writes: `day-2026-12-05.log.md`. */
export const logFile = (file: string): string => file.replace(/\.md$/, '.log.md')

/** The setting value that picks the new session's agent from the log. */
export const AUTO_AGENT = 'auto'
/** The agent a new session starts with when nothing logged names one. */
export const FALLBACK_AGENT = 'claude'
/** Agents the ▾ menu offers for a new session. */
export const SUMMARY_AGENTS = ['claude', 'codex', 'omp', 'opencode', 'pi', 'gemini', 'copilot', 'amp', 'cursor', 'droid'] as const

/** Where Summarize runs: an agent session already open, or a new one of an agent. */
export type SummaryTarget = { kind: 'session'; terminalId: string } | { kind: 'new'; agent: string }
export type TargetSession = { terminalId: string; agent: string; title: string; busy: boolean }
/** What the ▾ menu lists: the focused workspace's sessions (newest first), where the main click runs (null: several are idle, a person picks), and agents to start. */
export type SummaryTargets = { sessions: TargetSession[]; auto: SummaryTarget | null; agents: string[] }

/** A target from a request; null when it names none, or names it wrong. */
export function parseTarget(value: unknown): SummaryTarget | null {
  const v = record(value)
  if (v.kind === 'session' && text(v.terminalId)) return { kind: 'session', terminalId: v.terminalId as string }
  if (v.kind === 'new' && text(v.agent) && v.agent !== AUTO_AGENT) return { kind: 'new', agent: v.agent as string }
  return null
}

export function parseTargets(value: unknown): SummaryTargets | null {
  const v = record(value)
  const auto = v.auto === null ? null : parseTarget(v.auto)
  if ((v.auto !== null && !auto) || !Array.isArray(v.sessions) || !Array.isArray(v.agents)) return null
  const sessions = v.sessions.flatMap((item) => {
    const s = record(item)
    const id = text(s.terminalId)
    return id ? [{ terminalId: id, agent: text(s.agent) ?? 'agent', title: typeof s.title === 'string' ? s.title : '', busy: s.busy === true }] : []
  })
  return { sessions, auto, agents: v.agents.filter((a): a is string => Boolean(text(a))) }
}

const time = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The work log as compact markdown, for an agent to read. */
export function logText(entries: readonly Entry[]): string {
  return [...entries]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((e) => {
      const where = [e.project ?? e.workspace, e.branch, e.agent, e.kind, e.status].filter(Boolean).join(', ')
      const lines = [`- ${e.day} ${time(e.startedAt)} ${e.title}${where ? ` (${where})` : ''}`]
      if (e.body) lines.push(...e.body.split('\n').slice(0, 12).map((l) => `  ${l}`))
      if (e.files.length) lines.push(`  files: ${e.files.slice(0, 15).join(', ')}${e.files.length > 15 ? ', …' : ''}`)
      if (e.commits.length) lines.push(`  commits: ${e.commits.slice(0, 8).map((c) => c.subject || c.sha).join('; ')}`)
      if (e.next.length) lines.push(`  next: ${e.next.join('; ')}`)
      return lines.join('\n')
    })
    .join('\n')
}

/** What Summarize sends an agent, on one line: `log` is the absolute path of the work log to read, `file` the absolute path to write. */
export function summaryPrompt(scope: Scope, name: string, label: string, log: string, file: string): string {
  const line = [
    `Summarize the work log in ${log} for ${label} in short markdown, per project: what got done, where things stand and what is still open; be brief, no preamble.`,
    `Write it to ${file} and change no other files;`,
    `if you have the umlando MCP tool \`summary\`, you may call it once with scope "${scope}" and name "${name}" instead.`,
    'Then stop.'
  ].join(' ')
  return line.replace(/[\r\n]+/g, ' ')
}
