import { assert, test } from 'orca/testing'
import { applyReport, cleanTitle, colorSlot, dayOf, isDay, matches, newEntry, NO_FILTER, parseEntries, parseFilter, parsePatch, parseReport, InvalidInput } from './model'

test('dayOf names the local calendar day, even late in the evening', () => {
  assert.equal(dayOf(new Date(2026, 11, 5, 23, 59).getTime()), '2026-12-05')
  assert.equal(dayOf(new Date(2026, 0, 1, 0, 0).getTime()), '2026-01-01')
  assert.ok(isDay('2026-12-05'))
  assert.ok(!isDay('2026-13-40') && !isDay('5 Dec'))
})

test('a report is trimmed to one-line title, clean labels and http links', () => {
  const report = parseReport({
    title: '  Fix login\nredirect loop ',
    body: ' Guard moved. ',
    kind: 'fix',
    status: 'done',
    labels: ['#Auth', 'auth', 'Hot Fix'],
    next: 'Add e2e test',
    links: ['https://github.com/acme/web/pull/42'],
    cwd: '/work/acme-web '
  })
  assert.deepEqual(report, {
    title: 'Fix login redirect loop',
    body: 'Guard moved.',
    kind: 'fix',
    status: 'done',
    next: ['Add e2e test'],
    labels: ['auth', 'hot-fix'],
    links: ['https://github.com/acme/web/pull/42'],
    cwd: '/work/acme-web'
  })
})

test('a bad report says what to fix', () => {
  for (const [input, words] of [
    [{}, /title is required/],
    [{ title: 'x'.repeat(201) }, /title must be under/],
    [{ title: 'ok', kind: 'bugfix' }, /kind must be one of/],
    [{ title: 'ok', status: 'finished' }, /status must be one of/],
    [{ title: 'ok', links: ['ftp://x'] }, /http\(s\) URLs/],
    [{ title: 'ok', labels: [1] }, /list of strings/]
  ] as const) {
    assert.throws(() => parseReport(input), (e: unknown) => e instanceof InvalidInput && words.test(e.message))
  }
})

test('a report fills a capture exactly once, preserving the original title, labels and work', () => {
  const auto = newEntry('a', Date.now(), { title: 'Working', paneKey: 'p', labels: ['web'], files: ['a.ts'] })
  const first = applyReport(auto, { title: 'Fix login', body: 'One.', labels: ['auth'], status: 'partial' })
  assert.deepEqual([first.source, first.title, first.capturedTitle, first.body, first.files, first.labels], ['agent', 'Fix login', 'Working', 'One.', ['a.ts'], ['web', 'auth']])
  assert.throws(() => applyReport(first, { title: 'Fix upload' }), /already/)
  assert.throws(() => parseReport({ title: 'Upload', cwd: './app' }), /absolute/)
  assert.throws(() => parseReport({ title: 'Upload', sessionId: 4 }), /sessionId/)
})

test('stored entries survive missing fields and drop broken ones', () => {
  const [entry, ...rest] = parseEntries([{ id: 'a', startedAt: 1, kind: 'nope', files: ['a.ts', 3] }, { title: 'no id' }, 'junk'])
  assert.equal(rest.length, 0)
  assert.equal(entry!.kind, null)
  assert.deepEqual(entry!.files, ['a.ts'])
  assert.equal(entry!.title, 'Untitled')
})

test('a patch may clear kind and status but not the title', () => {
  assert.deepEqual(parsePatch({ kind: null, status: 'blocked', labels: ['#UI'] }), { kind: null, status: 'blocked', labels: ['ui'] })
  assert.throws(() => parsePatch({ title: '  ' }), (e: unknown) => e instanceof InvalidInput)
})

test('terminal titles lose spinners, emoji, agent prefixes, tags and the workspace name', () => {
  assert.equal(cleanTitle('⠋ π - 📝 REPORT: Post spike report - acme-web', 'omp', 'acme-web'), 'Post spike report')
  assert.equal(cleanTitle('OC | Testing the report tool', 'opencode', 'acme-web'), 'Testing the report tool')
  assert.equal(cleanTitle('✳ Fix flaky test', 'claude', null), 'Fix flaky test')
  assert.equal(cleanTitle('claude', 'claude', 'acme-web'), '')
  assert.equal(cleanTitle('π ⠋ acme-web', 'omp', 'acme-web'), '')
  assert.equal(cleanTitle('Ocean wave shader', 'claude', null), 'Ocean wave shader')
  assert.equal(cleanTitle('Fix: login loop', 'claude', null), 'Fix: login loop')
  assert.equal(cleanTitle('⠋ π - > SEED: Build the onboarding guide - acme', 'omp', 'acme'), 'Build the onboarding guide')
})

test('session titles lose emoji, a leading prompt mark and the all-caps tag', () => {
  assert.equal(cleanTitle('📖 GUIDE: Carry out guide task', 'omp', null), 'Carry out guide task')
  assert.equal(cleanTitle('> UMLAND: Build Umlando Orca report plugin', 'omp', null), 'Build Umlando Orca report plugin')
  assert.equal(cleanTitle('📋 UMLAND: Research the API', 'omp', null), 'Research the API')
})

test('project colours are stable and in range', () => {
  assert.equal(colorSlot('acme/web'), colorSlot('acme/web'))
  for (const name of ['acme/web', 'acme/api', 'acme/docs', '']) assert.ok(colorSlot(name) >= 1 && colorSlot(name) <= 6)
})

test('a time filter keeps entries whose span touches it; running ones reach now', () => {
  const at = (h: number, m = 0): number => new Date(2026, 11, 5, h, m).getTime()
  const morning = newEntry('a', at(9), { endedAt: at(10, 30), sessionId: 's1' })
  const running = newEntry('b', at(13), {})
  const hour = (h: number) => ({ ...NO_FILTER, time: { from: h * 60, to: (h + 1) * 60 } })
  assert.ok(matches(morning, hour(10)))
  assert.ok(!matches(morning, hour(11)))
  assert.ok(!matches(running, hour(15), at(14)))
  assert.ok(matches(running, hour(15), at(15, 5)))
  assert.ok(matches(morning, { ...NO_FILTER, session: 's1' }) && !matches(running, { ...NO_FILTER, session: 's1' }))
})

test('stored filters drop broken ranges and unknown kinds', () => {
  assert.deepEqual(parseFilter({ project: 'acme/web', kind: 'poem', time: { from: 600, to: 540 } }), { ...NO_FILTER, project: 'acme/web' })
  assert.deepEqual(parseFilter({ time: { from: 0, to: 360 }, session: 's1' }).time, { from: 0, to: 360 })
  assert.deepEqual(parsePatch({ project: ' acme-api ' }), { project: 'acme-api' })
  assert.deepEqual(parsePatch({ project: null }), { project: null })
})
