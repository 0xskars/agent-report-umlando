import { assert, test } from 'orca/testing'
import { newEntry } from './model'
import { addDays, digest, digestLine, duration, logFile, logText, parsePending, parseTarget, parseTargets, scopeDays, summaryFile, summaryName, summaryPrompt, weekDays, weekKey } from './summary'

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

test('the summary prompt is one line: the log file to read, the file to write, and the optional tool with its scope and name', () => {
  const file = '/work/acme-web/.umlando/summaries/day-2026-12-05.md'
  const log = logFile(file)
  assert.equal(log, '/work/acme-web/.umlando/summaries/day-2026-12-05.log.md')
  const prompt = summaryPrompt('day', '2026-12-05', 'Saturday 5 December 2026', log, file)
  assert.ok(!/[\r\n]/.test(prompt), 'a terminal gets it as one line')
  assert.ok(prompt.includes(`Summarize the work log in ${log} for Saturday 5 December 2026 in short markdown`))
  assert.ok(prompt.includes(`Write it to ${file} and change no other files;`))
  assert.match(prompt, /call it once with scope "day" and name "2026-12-05" instead\. Then stop\.$/)
  assert.ok(!summaryPrompt('project', 'acme/web@2026-12-05', 'acme/web\nover the 14 days', log, file).includes('\n'), 'a label never breaks the line')
  const text = logText(entries)
  assert.match(text, /- 2026-12-05 09:00 Fix login \(acme\/web, claude, fix, done\)/)
  assert.match(text, /next: Load test/)
})

test('targets: a session by terminal or a new session of an agent; auto is a setting, not an agent', () => {
  assert.deepEqual(parseTarget({ kind: 'session', terminalId: 't1' }), { kind: 'session', terminalId: 't1' })
  assert.deepEqual(parseTarget({ kind: 'new', agent: 'codex' }), { kind: 'new', agent: 'codex' })
  for (const bad of [{ kind: 'session' }, { kind: 'new', agent: '' }, { kind: 'new', agent: 'auto' }, 'claude', null]) assert.equal(parseTarget(bad), null, JSON.stringify(bad))
  assert.deepEqual(parseTargets({ sessions: [{ terminalId: 't1', agent: 'claude', title: 'Fix login', busy: true }, { agent: 'x' }], auto: { kind: 'new', agent: 'claude' }, agents: ['claude', ''] }), {
    sessions: [{ terminalId: 't1', agent: 'claude', title: 'Fix login', busy: true }],
    auto: { kind: 'new', agent: 'claude' },
    agents: ['claude']
  })
  assert.equal(parseTargets({ sessions: [], agents: [] }), null)
  assert.deepEqual(parseTargets({ sessions: [], auto: null, agents: [] }), { sessions: [], auto: null, agents: [] }, 'several idle sessions: a person picks')
})

test('summary files have safe names for every scope', () => {
  assert.equal(summaryFile('day', summaryName('day', '2026-12-07')), 'day-2026-12-07.md')
  assert.equal(summaryFile('week', summaryName('week', '2026-12-07')), 'week-2026-W50.md')
  assert.equal(summaryFile('project', summaryName('project', '2026-12-07', 'acme/web')), 'project-acme-web-2026-12-07.md')
  assert.equal(summaryFile('project', summaryName('project', '2026-12-07', null)), 'project-No-project-2026-12-07.md')
  assert.equal(summaryFile('project', '../../etc/passwd@x'), 'project-etc-passwd-x.md')
  assert.equal(summaryFile('day', '…'), 'day-none.md')
})

test('pending summaries stored before agents wrote files, or before they named a terminal, stay readable', () => {
  const old = { scope: 'day', name: '2026-12-05', at: 1, agent: 'claude' }
  const file = '/w/.umlando/summaries/day-2026-12-05.md'
  const none = { terminalId: null, workspaceId: null, launched: false, queued: false }
  assert.deepEqual(parsePending([old, { ...old, file }, { ...old, file, terminalId: 't9', workspaceId: 'ws', launched: true }, { ...old, file, terminalId: 't1', workspaceId: 'ws', queued: true }, { scope: 'year' }]), [
    { ...old, file: null, ...none },
    { ...old, file, ...none },
    { ...old, file, terminalId: 't9', workspaceId: 'ws', launched: true, queued: false },
    { ...old, file, terminalId: 't1', workspaceId: 'ws', launched: false, queued: true }
  ])
})
