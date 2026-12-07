import { assert, test } from 'orca/testing'
import { newEntry } from './model'
import { addDays, digest, digestLine, duration, parsePending, scopeDays, summaryFile, summaryName, summaryPrompt, weekDays, weekKey } from './summary'

const at = (h: number, m = 0): number => new Date(2026, 11, 5, h, m).getTime()
const MIN = 60_000

const entries = [
  newEntry('1', at(9), { project: 'acme/web', agent: 'claude', kind: 'fix', title: 'Fix login', activeMs: 90 * MIN, status: 'done' }),
  newEntry('2', at(11), { project: 'acme/api', agent: 'codex', kind: 'feature', title: 'Rate limit', activeMs: 60 * MIN, status: 'partial', next: ['Load test'] }),
  newEntry('3', at(14), { project: 'acme/web', agent: 'claude', kind: 'refactor', title: 'Cookie refactor', activeMs: 42 * MIN })
]

test('a digest counts projects, agents and kinds, and lists what is still open', () => {
  const d = digest(entries)
  assert.equal(d.entries, 3)
  assert.equal(d.activeMs, 192 * MIN)
  assert.deepEqual(d.projects.map((p) => [p.name, p.entries, p.titles]), [['acme/web', 2, ['Cookie refactor', 'Fix login']], ['acme/api', 1, ['Rate limit']]])
  assert.deepEqual(d.agents, [{ name: 'claude', entries: 2 }, { name: 'codex', entries: 1 }])
  assert.deepEqual(d.open.map((o) => o.title), ['Rate limit'])
  assert.equal(digestLine(d), '3 entries · 2 projects · 3h 12m')
  assert.equal(digestLine(digest([])), 'Nothing logged')
  assert.equal(digestLine(digest(entries.slice(0, 1))), '1 entry · 1 project · 1h 30m')
})

test('durations read naturally', () => {
  assert.equal(duration(20_000), '<1m')
  assert.equal(duration(35 * MIN), '35m')
  assert.equal(duration(120 * MIN), '2h')
  assert.equal(duration(252 * MIN), '4h 12m')
})

test('weeks run Monday to Sunday and carry ISO names across the year end', () => {
  assert.deepEqual(weekDays('2026-12-05'), ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'])
  assert.equal(weekKey('2026-12-05'), '2026-W49')
  assert.equal(weekKey('2027-01-01'), '2026-W53')
  assert.equal(weekKey('2025-12-29'), '2026-W01')
  assert.equal(addDays('2026-03-28', 2), '2026-03-30')
  assert.equal(addDays('2026-10-24', 2), '2026-10-26')
})

test('each scope names its days and its stored summary', () => {
  assert.deepEqual(scopeDays('day', '2026-12-05'), ['2026-12-05'])
  assert.equal(scopeDays('project', '2026-12-05').at(-1), '2026-12-05')
  assert.equal(scopeDays('project', '2026-12-05')[0], '2026-11-22')
  assert.equal(summaryName('week', '2026-12-05'), '2026-W49')
  assert.equal(summaryName('project', '2026-12-05', 'acme/web'), 'acme/web@2026-12-05')
})

test('the summary prompt names the file to write, the optional tool with its scope and name, and carries the log', () => {
  const file = '/work/acme-web/.umlando/summaries/day-2026-12-05.md'
  const prompt = summaryPrompt('day', '2026-12-05', 'Saturday 5 December 2026', entries, file)
  assert.ok(prompt.includes(`write your markdown summary to the file ${file}`))
  assert.match(prompt, /Do not change any other files\./)
  assert.match(prompt, /may instead call the umlando MCP tool `summary` once with scope "day", name "2026-12-05"/)
  assert.match(prompt, /- 2026-12-05 09:00 Fix login \(acme\/web, claude, fix, done\)/)
  assert.match(prompt, /next: Load test/)
})

test('summary files have safe names for every scope', () => {
  assert.equal(summaryFile('day', summaryName('day', '2026-12-07')), 'day-2026-12-07.md')
  assert.equal(summaryFile('week', summaryName('week', '2026-12-07')), 'week-2026-W50.md')
  assert.equal(summaryFile('project', summaryName('project', '2026-12-07', 'acme/web')), 'project-acme-web-2026-12-07.md')
  assert.equal(summaryFile('project', summaryName('project', '2026-12-07', null)), 'project-No-project-2026-12-07.md')
  assert.equal(summaryFile('project', '../../etc/passwd@x'), 'project-etc-passwd-x.md')
  assert.equal(summaryFile('day', '…'), 'day-none.md')
})

test('pending summaries stored before agents wrote files stay readable', () => {
  const old = { scope: 'day', name: '2026-12-05', at: 1, agent: 'claude' }
  assert.deepEqual(parsePending([old, { ...old, file: '/w/.umlando/summaries/day-2026-12-05.md' }, { scope: 'year' }]), [
    { ...old, file: null },
    { ...old, file: '/w/.umlando/summaries/day-2026-12-05.md' }
  ])
})
