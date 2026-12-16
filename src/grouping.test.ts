import { assert, test } from 'orca/testing'
import { groupEntries, preferences } from './grouping'
import { newEntry, type Entry } from './model'
import { digest } from './summary'

const at = new Date(2026, 11, 5, 9).getTime()
const local = preferences(null)
const entry = (id: string, minutes: number, title: string, extra: Partial<Entry> = {}) => newEntry(id, at + minutes * 60_000, {
  title, activeMs: 60_000, project: 'acme/web', repo: 'acme/web', sessionId: 's', branch: 'main', ...extra
})

test('interleaved automatic sidebar work groups across hours, preserving originals, totals and stable identity', () => {
  const sidebar = { files: ['ui/sidebar.ts'], branch: 'feat/sidebar' }
  const entries = [entry('s1', 0, 'Design sidebar', sidebar), entry('login', 3, 'Fix login'), entry('dash', 8, 'Dashboard'),
    entry('docs', 12, 'Docs'), entry('upload', 16, 'Avatar upload'), entry('s2', 90, 'Navigation', sidebar),
    entry('s3', 190, 'Responsive fix', { ...sidebar, status: 'blocked' }), entry('s4', 250, 'Write tests', { files: ['ui/sidebar.test.ts'] })]
  const original = JSON.stringify(entries)
  const groups = groupEntries([...entries].reverse(), local)
  assert.deepEqual(groups.map((g) => g.entries.map((e) => e.id)), [['s4', 's3', 's2', 's1'], ['upload'], ['docs'], ['dash'], ['login']])
  assert.equal(groups[0]!.id, groupEntries(entries.slice(0, -1), local)[0]!.id)
  assert.equal(groups[0]!.title, 'Design sidebar')
  assert.equal(JSON.stringify(entries), original)
  assert.equal(digest(groups.flatMap((g) => g.entries)).activeMs, 480_000)
  assert.equal(groupEntries(entries, { ...local, separate: ['s1', 's2', 's3', 's4'] }).length, 8)
})

test('generic titles, branch, shared boilerplate and missing identity never suffice; boundaries override references', () => {
  const generic = { files: ['package.json', 'src/index.ts', 'README.md'], branch: 'develop' }
  const list = ['Fix tests', 'Update tests', 'Working', 'Working', 'Untitled'].map((title, i) => entry(String(i), i, title, generic))
  list.push(entry('dark', 4, 'Dark mode for the dashboard', { branch: 'feat/dark-mode' }),
    entry('chart', 8, 'Lazy dashboard charts', { body: 'The dashboard loads faster', branch: 'perf/charts' }))
  list.push(entry('a', 1, 'Login #42'), entry('b', 2, 'Login #42', { repo: 'acme/api' }), entry('c', 3, 'Login #42', { project: 'acme/docs' }))
  for (const id of ['x', 'y']) list.push(entry(id, 5, 'Login #42', { project: null, repo: null }))
  assert.equal(groupEntries(list, local).length, list.length)
})

test('tickets survive date boundaries, conflicting references and ambiguous equal matches stay separate', () => {
  const a = entry('a', 0, 'Login redirect #42')
  const b = entry('b', 1, 'Login redirect #43')
  const c = entry('c', 2, 'Login redirect')
  const d = entry('d', 3000, 'Verify cookies', { links: ['https://github.com/acme/web/issues/42'] })
  assert.deepEqual(groupEntries([d, b, a, c], local).map((g) => g.entries.map((e) => e.id)), [['d', 'a'], ['c'], ['b']])
})

test('accepted names and separation are reversible, filter-safe and cannot cross a moved project', () => {
  const a = entry('a', 5, 'First')
  const b = entry('b', 10, 'Second')
  const prefs = preferences({ proposals: [{ title: 'Related work', ids: ['a', 'b'] }] })
  assert.equal(groupEntries([a, b], prefs)[0]!.title, 'Related work')
  assert.equal(groupEntries([a], prefs)[0]!.entries[0]!.title, 'First')
  assert.equal(groupEntries([a, { ...b, project: 'acme/api' }], prefs).length, 2)
  assert.equal(groupEntries([a, b], local).length, 2)
})
