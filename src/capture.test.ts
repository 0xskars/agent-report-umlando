import { assert, test } from 'orca/testing'
import { editedFile, GAP_MS, overlapsOthers, placeOfPath, reportTarget, stepStatus, sweep, withWork, STALE_MS, type Live, type Place, type StepContext } from './capture'

const T0 = new Date(2026, 11, 5, 9, 0).getTime()
const MIN = 60_000
const place: Place = { workspaceId: 'ws-web', workspace: 'acme-web', kind: 'worktree', project: 'acme/web', repo: 'acme/web', branch: 'fix/login', path: '/work/acme-web' }

let ids = 0
const ctx = (now: number, extra: Partial<StepContext> = {}): StepContext => ({ now, newId: () => `e${++ids}`, place, agent: 'claude', head: 'abc1234', ...extra })

test('working opens an entry; waiting pauses the clock; done closes it with the outcome', () => {
  const open = stepStatus(null, { paneKey: 'p1', state: 'working', title: '✳ Fix login', terminalId: 't1' }, ctx(T0))!
  assert.ok(open.created)
  assert.equal(open.entry.title, 'Fix login')
  assert.equal(open.entry.project, 'acme/web')
  assert.equal(open.entry.endedAt, null)
  assert.equal(open.live.head, 'abc1234')

  assert.equal(stepStatus(open, { paneKey: 'p1', state: 'working', title: '✳ Fix login' }, ctx(T0 + MIN)), null)

  const waiting = stepStatus(open, { paneKey: 'p1', state: 'waiting' }, ctx(T0 + 10 * MIN))!
  assert.equal(waiting.entry.activeMs, 10 * MIN)
  const back = stepStatus(waiting, { paneKey: 'p1', state: 'working' }, ctx(T0 + 30 * MIN))!
  const done = stepStatus(back, { paneKey: 'p1', state: 'done', outcome: 'success' }, ctx(T0 + 35 * MIN))!
  assert.ok(done.ended)
  assert.equal(done.entry.activeMs, 15 * MIN)
  assert.equal(done.entry.endedAt, T0 + 35 * MIN)
  assert.equal(done.entry.status, 'done')
})

test('every completed run stays distinct, even within the gap; replays never reopen it', () => {
  const open = stepStatus(null, { paneKey: 'p1', state: 'working' }, ctx(T0))!
  const done = stepStatus(open, { paneKey: 'p1', state: 'done', outcome: 'failure' }, ctx(T0 + 5 * MIN))!
  assert.equal(done.entry.status, 'failed')
  const again = stepStatus(done, { paneKey: 'p1', state: 'working' }, ctx(T0 + 5 * MIN + GAP_MS))!
  assert.ok(again.created)
  assert.notEqual(again.entry.id, open.entry.id)
  assert.equal(again.entry.activeMs, 0)
  assert.equal(stepStatus(done, { paneKey: 'p1', state: 'working' }, ctx(T0)), null)
  assert.equal(stepStatus(done, { paneKey: 'p1', state: 'done' }, ctx(T0 + 7 * MIN)), null)
  assert.equal(again.entry.endedAt, null)
  assert.equal(again.entry.status, null)
  const later = stepStatus(done, { paneKey: 'p1', state: 'working' }, ctx(T0 + 6 * MIN + GAP_MS))!
  assert.ok(later.created)
  assert.notEqual(later.entry.id, open.entry.id)
})

test('a pane that only waits or finishes opens nothing', () => {
  assert.equal(stepStatus(null, { paneKey: 'p', state: 'waiting' }, ctx(T0)), null)
  assert.equal(stepStatus(null, { paneKey: 'p', state: 'done' }, ctx(T0)), null)
})

test('an agent-reported title is never replaced by the terminal title', () => {
  const open = stepStatus(null, { paneKey: 'p1', state: 'working' }, ctx(T0))!
  const reported = { live: open.live, entry: { ...open.entry, source: 'agent' as const, title: 'Fix login loop' } }
  const done = stepStatus(reported, { paneKey: 'p1', state: 'done', title: 'claude - something else' }, ctx(T0 + MIN))!
  assert.equal(done.entry.title, 'Fix login loop')
})

const live = (over: Partial<Live>): Live => ({
  paneKey: 'p', entryId: 'e', day: '2026-12-05', workspaceId: 'ws-web', terminalId: 't', agent: 'claude',
  workingSince: null, lastAt: T0, closedAt: null, head: null, path: '/work/acme-web', ...over
})

test('a report needs independent identity or task evidence, never a recency tie-break', () => {
  const a = stepStatus(null, { paneKey: 'a', state: 'working', sessionId: 's1', title: 'Fix login redirect' }, ctx(T0))!
  const b = stepStatus(null, { paneKey: 'b', state: 'working', sessionId: 's2', title: 'Fix login redirect' }, ctx(T0 + MIN))!
  const report = { title: 'Fix login redirect', cwd: place.path }
  assert.equal(reportTarget([a, b], place, T0 + MIN, report, null, null), null)
  assert.equal(reportTarget([a, b], place, T0 + MIN, { ...report, sessionId: 's1' }, null, null), a)
  assert.equal(reportTarget([a, b], place, T0 + MIN, { ...report, paneKey: 'b' }, null, null), b)
  const run = stepStatus(null, { paneKey: 'c', state: 'working', sessionId: 's1', runId: 'r', title: 'Redirect' }, ctx(T0))!
  assert.equal(reportTarget([a, run], place, T0 + MIN, { ...report, sessionId: 's1', runId: 'r' }, null, null), run)
  assert.equal(reportTarget([a], place, T0 + MIN, { title: 'Upload avatar' }, null, null), null)
  assert.equal(reportTarget([a], null, T0 + MIN, { title: report.title }, null, null), null)
  assert.equal(reportTarget([a], null, T0 + MIN, { title: report.title, sessionId: 's1' }, null, null), a)
  assert.equal(reportTarget([a], null, T0 + MIN, { ...report, sessionId: 's1' }, null, null), null)
  const done = stepStatus(a, { paneKey: 'a', state: 'done' }, ctx(T0 + MIN))!
  assert.equal(reportTarget([done], place, T0 + 2 * MIN, report, null, null), done)
  assert.equal(reportTarget([done], place, T0 + 2 * MIN + GAP_MS, report, null, null), null)
})

test('midnight keeps the start day, not waiting time, and a subsequent run starts on its own day', () => {
  const at = new Date(2026, 11, 5, 23, 58).getTime()
  const open = stepStatus(null, { paneKey: 'p', state: 'working' }, ctx(at))!
  const paused = stepStatus(open, { paneKey: 'p', state: 'blocked' }, ctx(at + MIN))!
  assert.equal(paused.entry.paused, 'blocked')
  const back = stepStatus(paused, { paneKey: 'p', state: 'working' }, ctx(at + 4 * MIN))!
  const end = stepStatus(back, { paneKey: 'p', state: 'done' }, ctx(at + 5 * MIN))!
  assert.deepEqual([end.entry.day, end.entry.activeMs, end.entry.paused], ['2026-12-05', 2 * MIN, undefined])
  assert.equal(stepStatus(end, { paneKey: 'p', state: 'working' }, ctx(at + 6 * MIN))!.entry.day, '2026-12-06')
})

test('sweep keeps open and recently ended spans, and hands back quiet ones', () => {
  const now = T0 + STALE_MS + MIN
  const { keep, stale } = sweep([live({ paneKey: 'quiet' }), live({ paneKey: 'fresh', lastAt: now }), live({ paneKey: 'old', closedAt: T0 })], now)
  assert.deepEqual(keep.map((l) => l.paneKey), ['fresh'])
  assert.deepEqual(stale.map((l) => l.paneKey), ['quiet'])
})

test('another pane in the same workspace overlaps a span while open or once it ended after the span began', () => {
  const me = live({ paneKey: 'me', closedAt: T0 + 10 * MIN })
  assert.equal(overlapsOthers([me, live({ paneKey: 'open', workingSince: T0 - MIN })], me, T0), true)
  assert.equal(overlapsOthers([me, live({ paneKey: 'before', closedAt: T0 - MIN })], me, T0), false)
  assert.equal(overlapsOthers([me, live({ paneKey: 'during', closedAt: T0 + MIN })], me, T0), true)
  assert.equal(overlapsOthers([me, live({ paneKey: 'at', closedAt: T0 })], me, T0), true)
  assert.equal(overlapsOthers([me, live({ paneKey: 'elsewhere', workspaceId: 'ws-api' })], me, T0), false)
  assert.equal(overlapsOthers([live({ paneKey: 'me' })], me, T0), false)
})

test('edits name files relative to the workspace; other tools name none', () => {
  assert.equal(editedFile('Edit', { file_path: '/work/acme-web/src/auth.ts' }, '/work/acme-web'), 'src/auth.ts')
  assert.equal(editedFile('Write', { file_path: '/elsewhere/x.md' }, '/work/acme-web'), '/elsewhere/x.md')
  assert.equal(editedFile('Bash', { command: 'rm -rf /' }, '/work/acme-web'), null)
})

test('work adds files once and newer commits first', () => {
  const open = stepStatus(null, { paneKey: 'p1', state: 'working' }, ctx(T0))!.entry
  const once = withWork(open, { files: ['a.ts', 'b.ts'], commits: [{ sha: 'b2', subject: 'Two' }] })
  const twice = withWork(once, { files: ['a.ts'], commits: [{ sha: 'c3', subject: 'Three' }, { sha: 'b2', subject: 'Two' }] })
  assert.deepEqual(twice.files, ['a.ts', 'b.ts'])
  assert.deepEqual(twice.commits.map((c) => c.sha), ['c3', 'b2'])
  assert.equal(withWork(twice, { files: ['a.ts'] }), twice)
})

test('a path belongs to the deepest workspace that holds it', () => {
  const places = [{ path: '/work/acme' }, { path: '/work/acme/web/' }, { path: '/work/acme-web' }]
  assert.equal(placeOfPath(places, '/work/acme/web/src'), places[1])
  assert.equal(placeOfPath(places, '/work/acme-web'), places[2])
  assert.equal(placeOfPath(places, '/work/other'), null)
})
