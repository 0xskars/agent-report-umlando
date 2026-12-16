// A task is a view over entries, never a replacement for them.
import { record, type Entry } from './model'

export type Proposal = { title: string; ids: string[] }
export type Group = { id: string; title: string; entries: Entry[]; proposed: boolean }
export type Preferences = { timeline: boolean; separate: string[]; proposals: Proposal[] }
export const GROUPING_KEY = 'grouping'

/** A project move or a different repository always breaks a match. */
export function boundary(e: Entry): string | null {
  if (!e.repo && !e.project) return null
  return JSON.stringify([e.project, e.repo, e.repo ? null : e.workspaceId])
}

export function preferences(value: unknown): Preferences {
  const v = record(value)
  const ids = (list: unknown): string[] => Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string' && !!id) : []
  const proposals = (Array.isArray(v.proposals) ? v.proposals : []).flatMap((item) => {
    const p = record(item)
    const members = ids(p.ids)
    return typeof p.title === 'string' && members.length > 1 ? [{ title: p.title, ids: members }] : []
  })
  return { timeline: v.timeline === true, separate: ids(v.separate), proposals }
}

const NOISE = new Set(`the and for with from this that into using added add build create implement change changes update updates improve improvements fix fixes fixed fixing bug bugs feat feature features hotfix chore refactor review check checks tests test testing spec specs docs documentation readme style styles polish support handle work working session agent task tasks plan planning progress continue finish done main master dev develop development staging release production branch local default general misc cleanup code files file project new web app api frontend backend page component components issue ticket design responsive layout mobile desktop implement implementation run running untitled claude codex opencode omp`.split(' '))
const COMMON = /^(?:index|main|app|styles?|globals?|types?|utils?|helpers?|config|constants|layout|page|readme|changelog|package(?:-lock)?|tsconfig|yarn|pnpm-lock|bun|cargo|go|requirements|\.gitignore)(?:\.|$)/i
const WINDOW = 36 * 60 * 60_000

export function words(text: string): Set<string> {
  const tokens = text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
  return new Set(tokens.filter((t) => !NOISE.has(t) && !/^\d+$/.test(t)).slice(0, 16))
}

type Signals = {
  title: Set<string>
  branch: string
  refs: Set<string>
  files: Set<string>
  context: Set<string>
  keys: string[]
  at: number
  session: string | null
}

function signals(e: Entry): Signals {
  const title = words(e.title.endsWith(` in ${e.workspace}`) ? '' : e.title)
  const branch = e.branch && words(e.branch).size ? e.branch : ''
  const body = e.body.slice(0, 600)
  const text = [e.title, ...e.labels, body, e.branch?.split('/').pop()].join(' ')
  const refs = new Set(text.toLowerCase().match(/(?:^|(?<=\s|\())(?:#\d+|[a-z]{2,12}-\d+)\b/g) ?? [])
  for (const url of e.links) {
    const match = /^(https?:\/\/[^?#]+\/(?:issues|pull)\/(\d+))\b/i.exec(url)
    if (match) refs.add(e.repo && match[1]!.includes(`/${e.repo}/`) ? `#${match[2]}` : match[1]!)
  }
  const files = new Set<string>()
  for (const file of e.files) {
    const path = file.replace(/\\/g, '/').replace(/^\.\//, '')
    const name = path.split('/').pop()!
    if (!name || COMMON.test(name) || /(?:\.lock|\.map|\.snap|\.min\.js)$/.test(name)) continue
    files.add(path.replace(/\.(?:test|spec)(?=\.[^.]+$)/, ''))
    if (files.size === 24) break
  }
  const context = words([body, ...e.labels, ...e.commits.slice(0, 3).map((c) => c.subject)].join(' '))
  for (const token of title) context.delete(token)
  const keys = [...refs].map((r) => `r:${r}`).concat([...files].map((f) => `f:${f}`), [...title, ...context].map((w) => `w:${w}`))
  if (branch) keys.push(`b:${branch}`)
  return { title, branch, refs, files, context, keys, at: e.startedAt, session: e.sessionId }
}

function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0
  for (const item of a) if (b.has(item)) n++
  return n
}

function score(a: Signals, b: Signals): number {
  if (overlap(a.refs, b.refs)) return 10
  if ((a.refs.size && b.refs.size) || a.at - b.at > WINDOW) return 0
  const files = overlap(a.files, b.files)
  const title = overlap(a.title, b.title)
  const context = overlap(a.title, b.context) + overlap(b.title, a.context)
  const branch = a.branch && a.branch === b.branch
  if (files && (files > 1 || title || branch || Math.min(a.files.size, b.files.size) <= 2)) return 8
  if (title >= 2) return 7
  if (a.branch && b.branch && !branch) return 0
  if (title && (branch || context || (a.title.size === 1 && b.title.size === 1))) return 7
  if (title && a.session && a.session === b.session && a.at - b.at < 6 * 60 * 60_000) return 6
  if (branch && context) return 5
  if (branch && (a.title.size || b.title.size)) {
    const topic = words(a.branch)
    if (overlap(topic, a.title) && overlap(topic, b.title)) return 5
  }
  return 0
}

type Bucket = { group: Group; first: Signals; last: Signals; refs: Set<string> }

/** Oldest anchor gives stable identity. Each signal considers at most four recent tasks. */
export function groupEntries(entries: readonly Entry[], prefs: Preferences): Group[] {
  const separate = new Set(prefs.separate)
  const assigned = new Map<string, Proposal>()
  for (const p of prefs.proposals) for (const id of p.ids) assigned.set(id, p)
  const proposed = new Map<Proposal, Map<string, Group>>()
  const index = new Map<string, Map<string, Bucket[]>>()
  const groups: Group[] = []
  const ordered = [...entries].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
  for (const e of ordered) {
    const project = boundary(e)
    const single: Group = { id: e.id, title: e.title, entries: [e], proposed: false }
    if (!project || separate.has(e.id)) {
      groups.push(single)
      continue
    }
    const proposal = assigned.get(e.id)
    if (proposal) {
      const parts = proposed.get(proposal) ?? new Map<string, Group>()
      proposed.set(proposal, parts)
      const group = parts.get(project)
      if (group) group.entries.push(e)
      else {
        const named = { ...single, title: proposal.title, proposed: true }
        parts.set(project, named)
        groups.push(named)
      }
      continue
    }
    const byKey = index.get(project) ?? new Map<string, Bucket[]>()
    index.set(project, byKey)
    const s = signals(e)
    const candidates = new Set<Bucket>()
    for (const key of s.keys) for (const b of byKey.get(key) ?? []) candidates.add(b)
    let best: Bucket | null = null
    let high = 0
    for (const b of candidates) {
      if (s.refs.size && b.refs.size && !overlap(s.refs, b.refs)) continue
      const rank = Math.max(score(s, b.first), b.last === b.first ? 0 : score(s, b.last))
      if (rank > high) {
        high = rank
        best = b
      } else if (rank === high) best = null
    }
    if (best) {
      best.group.entries.push(e)
      if (!best.first.title.size && s.title.size && best.group.title === best.group.entries[0]!.title) best.group.title = e.title
      best.last = s
      for (const ref of s.refs) best.refs.add(ref)
    } else {
      best = { group: single, first: s, last: s, refs: new Set(s.refs) }
      groups.push(single)
    }
    for (const key of s.keys) {
      const recent = byKey.get(key) ?? []
      const i = recent.indexOf(best)
      if (i >= 0) recent.splice(i, 1)
      recent.unshift(best)
      if (recent.length > 4) recent.pop()
      byKey.set(key, recent)
    }
  }
  for (const group of groups) group.entries.reverse()
  return groups.sort((a, b) => b.entries[0]!.startedAt - a.entries[0]!.startedAt || a.id.localeCompare(b.id))
}
