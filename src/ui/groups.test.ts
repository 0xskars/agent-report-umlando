import { assert, test } from 'orca/testing'
import { groupEntries, preferences } from '../grouping'
import { newEntry } from '../model'
import { groupingBar, groupsHtml } from './groups'

const entries = ['a', 'b'].map((id, i) => newEntry(id, i, { title: 'Login redirect', project: 'acme/web', activeMs: 10 * 60_000, status: i ? 'done' : 'blocked', endedAt: 30 * 60_000 }))

test('collapsed task shows blockers and recorded time, expanded rows retain entry actions, singleton has no disclosure', () => {
  const groups = groupEntries(entries, preferences(null))
  const closed = groupsHtml(groups, new Set(), null, false, false)
  assert.match(closed, /aria-expanded="false"/)
  for (const detail of ['2 activities', '1 blocked', '1 done', '20m active']) assert.ok(closed.includes(detail))
  assert.ok(!closed.includes('open-entry'))
  const open = groupsHtml(groups, new Set(['a']), 'b', true, false)
  assert.match(open, /aria-expanded="true"/)
  assert.match(open, /data-action="open-entry" data-id="b"/)
  assert.match(open, /data-action="separate"/)
  assert.ok(!groupsHtml(groupEntries(entries.slice(1), preferences(null)), new Set(), null, false, false).includes('aria-expanded'))
})

test('expanded activities inherit shared context but retain differences, original names and status', () => {
  const members = entries.map((e, i) => ({ ...e, branch: 'fix/login', agent: i ? 'omp' : 'codex', files: ['login.ts'] }))
  const groups = groupEntries(members, preferences(null))
  const html = groupsHtml(groups, new Set(['a']), 'a', false, true)
  const children = html.slice(html.indexOf('task-members'))
  assert.ok(!children.includes('acme/web') && !children.includes('fix/login'))
  for (const text of ['omp', 'codex', 'Login redirect', 'Initial activity', 'blocked', '10m']) assert.ok(children.includes(text))
  assert.ok(html.includes('login.ts') && !children.includes('1 file'))
  assert.match(children, /data-id="a" aria-current="true"/)
  assert.ok(!groupsHtml(groups, new Set(), null, false, true, true).includes('acme/web'))
})

test('review escapes names, offers Apply only for proposals, never on failure or in preview', () => {
  const review = groupingBar(preferences(null), { stage: 'review', entries, proposals: [{ title: '<strong>Auth', ids: ['a', 'b'] }] }, null, true)
  assert.match(review, /&#60;strong&#62;Auth/)
  assert.match(review, /Apply groups/)
  assert.ok(!groupingBar(preferences(null), { stage: 'error', entries, error: 'failed' }, null, true).includes('Apply groups'))
  const preview = groupingBar(preferences(null), { stage: 'preview', entries, preview: { workspace: 'acme', token: 'private', rows: [] } }, null, true)
  assert.match(preview, /organize-send" disabled/)
  assert.ok(!preview.includes('private'))
})
