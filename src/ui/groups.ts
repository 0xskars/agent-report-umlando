// Task rows use the same entry buttons as the timeline; only their container changes.
import type { Group, Preferences, Proposal } from '../grouping'
import { colorSlot, type Entry } from '../model'
import type { Preview } from '../organize'
import { duration } from '../summary'
import { esc } from './html'
import { entryRowHtml, entryTimeHtml, menuHtml, segmentedHtml } from './view'

export type Flow = {
  stage: 'loading' | 'preview' | 'waiting' | 'review' | 'applying' | 'error'
  entries: Entry[]
  preview?: Preview
  agent?: string
  error?: string
  proposals?: Proposal[]
}

function stateOf(e: Entry): string | null {
  if (e.status === 'blocked' || e.status === 'failed') return e.status
  return e.paused ?? (e.endedAt === null ? 'working' : e.status)
}

function groupMeta(entries: readonly Entry[]): string {
  const statuses = new Map<string, number>()
  let ms = 0
  for (const e of entries) {
    ms += e.activeMs
    const state = stateOf(e)
    if (state) statuses.set(state, (statuses.get(state) ?? 0) + 1)
  }
  const parts = [`<span>${entries.length} activities</span>`]
  if (ms > 0) parts.push(`<span>${esc(duration(ms))} active</span>`)
  for (const status of ['blocked', 'failed', 'waiting', 'partial', 'working', 'done']) {
    const count = statuses.get(status)
    if (count) parts.push(`<span class="task-${status}">${count} ${status}</span>`)
  }
  return parts.join('')
}

function contextHtml(primary: (string | null)[], extra: (string | null)[]): string {
  const lead = primary.filter(Boolean).join(' · ')
  const tail = extra.filter(Boolean).join(' · ')
  const divider = lead && tail ? ' · ' : ''
  const text = lead + divider + tail
  if (!text) return ''
  const secondary = lead && tail ? `<span>${divider}${esc(tail)}</span>` : ''
  return `<span class="activity-context" title="${esc(text)}">${esc(lead || tail)}${secondary}</span>`
}

type Shared = { title: string; branch: string | null; agent: string | null; file: string | null }

function activity(e: Entry, scoped: boolean, shared?: Shared, number?: number) {
  const branch = e.branch === shared?.branch || (!shared && /^(main|master)$/.test(e.branch ?? '')) ? null : e.branch
  const project = scoped || shared ? null : e.project ?? e.repo
  const files = !shared?.file && e.files.length ? `${e.files.length} ${e.files.length === 1 ? 'file' : 'files'}` : null
  const context = contextHtml([project, e.agent === shared?.agent ? null : e.agent], [branch, files])
  const elapsed = e.activeMs > 0 ? `<span class="activity-duration">${esc(duration(e.activeMs))}</span>` : ''
  const state = stateOf(e)
  const status = state ? `<span class="activity-state task-${state}">${state}</span>` : ''
  // The disclosure already names this activity. Its original title stays in the accessible name and details.
  const title = e.title !== shared?.title ? e.title : number === 1 ? 'Initial activity' : `Activity ${number}`
  return { title, meta: context + elapsed + status }
}

export function groupsHtml(groups: readonly Group[], open: ReadonlySet<string>, selected: string | null, wide: boolean, multi: boolean, scoped = false): string {
  const rows = groups.map((group) => {
    const { entries, id } = group
    const newest = entries[0]!
    if (entries.length === 1) return entryRowHtml(newest, selected === newest.id, wide, multi, activity(newest, scoped))
    const expanded = open.has(id)
    const project = newest.project ?? newest.repo ?? ''
    const shared = {
      title: group.title,
      branch: entries.every((e) => e.branch === newest.branch) ? newest.branch : null,
      agent: entries.every((e) => e.agent === newest.agent) ? newest.agent : null,
      file: entries.every((e) => e.files.length === 1 && e.files[0] === newest.files[0]) ? newest.files[0]! : null
    }
    const context = contextHtml([group.proposed ? 'AI' : null, scoped ? null : project, shared.agent], [shared.branch, shared.file])
    const chosen = !expanded && entries.some((e) => e.id === selected)
    const members = expanded ? `<ol class="timeline task-members">${entries.map((e, i) =>
      entryRowHtml(e, selected === e.id, wide, multi, activity(e, scoped, shared, entries.length - i))
    ).join('')}</ol>` : ''
    const split = expanded ? `<button type="button" class="text-btn task-split" data-action="separate" data-value="${esc(id)}" aria-label="Keep these activities separate" title="Keep these activities separate"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14v-3c0-4-5-3-5-7V2m0 0-2 2m2-2 2 2m8-2v2c0 4-5 3-5 7m5-9-2 2m2-2 2 2"/></svg><span>Separate</span></button>` : ''
    const head = `<button type="button" class="task-head" data-action="group" data-value="${esc(id)}" aria-expanded="${expanded}" aria-current="${chosen}">${entryTimeHtml(newest, multi)}<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg><span class="task-content"><span class="task-title" title="${esc(group.title)}">${esc(group.title)}</span>${context}<span class="task-meta">${groupMeta(entries)}</span></span></button>`
    return `<li class="task${chosen ? ' is-picked' : ''}" data-slot="${colorSlot(project)}"><div class="task-heading">${head}${split}</div>${members}</li>`
  })
  return `<ol class="timeline tasks${wide ? ' is-wide' : ''}${multi ? ' is-multi' : ''}">${rows.join('')}</ol>`
}

function flowHtml(flow: Flow, menu: string | null): string {
  const close = `<button class="text-btn" type="button" data-action="organize-cancel">${flow.stage === 'error' ? 'Close' : 'Cancel'}</button>`
  const state = (text: string): string => `<div class="task-actions"><span role="status">${text}</span>${close}</div>`
  if (flow.stage === 'error') return state(esc(flow.error ?? 'Could not organize.'))
  if (flow.stage === 'loading') return state('Preparing preview…')
  if (flow.stage === 'waiting') return state(`Waiting for ${esc(flow.agent!)}…`)
  if (flow.stage === 'applying') return state('Checking activities…')
  if (flow.stage === 'review') {
    if (!flow.proposals?.length) return state('No groups suggested. Local groups are unchanged.')
    const entries = new Map(flow.entries.map((e) => [e.id, e]))
    const rows = flow.proposals.map((p) => {
      const first = entries.get(p.ids[0]!)!
      const members = p.ids.map((id) => {
        const e = entries.get(id)!
        return `<li>${entryTimeHtml(e, true)}<span>${esc(e.title)}</span></li>`
      })
      return `<li><strong>${esc(p.title)}</strong> · ${esc(first.project ?? first.repo ?? '')}<ul>${members.join('')}</ul></li>`
    })
    return `<strong>Review groups</strong><ol class="task-data">${rows.join('')}</ol><p>Only listed activities change groups. Original entries stay intact.</p><div class="task-actions"><button type="button" class="btn is-accent" data-action="organize-apply">Apply groups</button>${close}</div>`
  }
  const preview = flow.preview!
  const rows = preview.rows.map((r) => `<li>${r.id} · P${r.project} · ${esc(r.title)}${r.branch ? ` · ${esc(r.branch)}` : ''}${r.files.length ? ` · ${esc(r.files.join(', '))}` : ''}</li>`)
  const agents = menuHtml('organizer', esc(flow.agent ?? 'Choose agent'), menu, { ariaLabel: `New session: ${flow.agent ?? 'choose agent'}`, className: 'pill' })
  return `<strong>Organize ${rows.length} activities</strong><p>New session in ${esc(preview.workspace)}. Your agent may send this list to its provider and incur costs.</p><p>Temporary ID · project number · title · branch · up to three filenames</p><ol class="task-data">${rows.join('')}</ol><div class="task-actions">${agents}<button type="button" class="btn is-accent" data-action="organize-send"${flow.agent ? '' : ' disabled'}>Send</button>${close}</div>`
}

export function groupingBar(prefs: Preferences, flow: Flow | null, menu: string | null, available: boolean): string {
  const toggle = segmentedHtml('group-mode', 'Activity order', [{ value: 'grouped', label: 'Grouped' }, { value: 'timeline', label: 'Timeline' }], prefs.timeline ? 'timeline' : 'grouped', 'is-quiet')
  const action = available && !flow ? '<button class="link" type="button" data-action="organize">Organize with AI</button>' : ''
  const reset = !flow && (prefs.proposals.length || prefs.separate.length) ? '<button class="icon-btn task-reset" type="button" data-action="reset-groups" aria-label="Reset to local" title="Reset to local: clear all AI groups and manual separations"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3v4h4M2 7a6 6 0 1 1 1 5"/></svg><span>Reset to local</span></button>' : ''
  return `<div class="task-bar">${toggle}${reset}${action}</div>${flow ? `<section class="organize" aria-label="Organize with AI">${flowHtml(flow, menu)}</section>` : ''}`
}
