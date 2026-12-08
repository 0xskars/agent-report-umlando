import type { JsonValue } from 'orca/host'
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { LIVE_KEY, parseLives } from './capture'
import { dayKey, dayOf, parseEntries, PROJECTS_KEY, type Entry } from './model'
import { logFile, parsePending, parseSummary, PENDING_KEY, PENDING_MS, SUMMARY_DIR, summaryFile, summaryKey, summaryName } from './summary'
import * as workerModule from './worker'

let worker: TestWorker | undefined
afterEach(() => worker?.deactivate())

const WORKSPACE = { id: 'ws-web', kind: 'worktree', name: 'acme-web', project: 'acme/web', projectId: 'p1', path: '/nonexistent/acme-web', branch: 'fix/login', hostId: 'local' }

/** `path` puts the focused workspace in a real folder; `storage` is what the worker finds on start; `agents` are the focused workspace's sessions; `terminals` the ids `terminal.list` names, changed as a test goes. */
type Extra = { workspaces?: Record<string, unknown>[]; sessions?: Record<string, unknown>[]; path?: string; storage?: Record<string, JsonValue>; agents?: Record<string, unknown>[]; terminals?: Set<string> }

const BUSY = { terminalId: 't1', title: 'claude', agent: 'claude', state: 'working', stateStartedAt: 0 }

async function mount(settings: Record<string, boolean | string> = {}, extra: Extra = {}): Promise<TestWorker> {
  workerModule.options.port = 0
  workerModule.options.pollMs = 5
  workerModule.options.graceMs = 20
  const agents = extra.agents ?? [BUSY]
  const terminals = extra.terminals ?? new Set(['t9', ...agents.flatMap((a) => (typeof a.terminalId === 'string' ? [a.terminalId] : []))])
  const host = mockHost({
    settings,
    storage: extra.storage,
    results: {
      'workspace.list': { workspaces: [{ ...WORKSPACE, path: extra.path ?? WORKSPACE.path }, ...(extra.workspaces ?? [])], truncated: false },
      'workspace.readContext': { workspaceId: 'ws-web', branch: 'fix/login', displayName: 'acme-web', terminals: [] },
      'agents.list': { agents },
      'agent.listSessions': { sessions: extra.sessions ?? [], truncated: false },
      'agent.launch': { terminalId: 't9' },
      'terminal.list': () => ({ terminals: [...terminals].map((id) => ({ id })), truncated: false }),
      'terminal.sendText': { accepted: true },
      'statusBar.update': { ok: true }
    }
  })
  worker = await mountWorker(workerModule, { host })
  return worker
}

/** The MCP endpoint the worker opened; `server.info` answers once the server listens or fails. */
async function endpoint(w: TestWorker): Promise<string> {
  const info = (await w.request('server.info')) as { url: string; listening: boolean; error: string | null }
  assert.ok(info.listening, info.error ?? 'not listening')
  return info.url
}

async function call(url: string, name: string, args: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text?: string; isError?: boolean }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  if (response.status !== 200) return { status: response.status }
  const body = (await response.json()) as { result: { content: { text: string }[]; isError?: boolean } }
  return { status: 200, text: body.result.content[0]!.text, isError: body.result.isError }
}

const today = (w: TestWorker): Entry[] => parseEntries(w.host.data().storage[dayKey(dayOf(Date.now()))])

const status = (state: 'working' | 'waiting' | 'done', extra: Record<string, unknown> = {}) => ({
  workspaceId: 'ws-web',
  paneKey: 'pane-1',
  terminalId: 't1',
  title: '✳ Fix login redirect',
  state,
  receivedAt: Date.now(),
  ...extra
})

test('an agent working opens an entry, its report fills it in, and done closes it', async () => {
  const w = await mount()
  await w.emit('agent.status.changed', status('working'))
  let [entry] = today(w)
  assert.equal(entry!.title, 'Fix login redirect')
  assert.equal(entry!.project, 'acme/web')
  assert.equal(entry!.agent, 'claude')
  assert.equal(entry!.endedAt, null)

  const url = await endpoint(w)
  const reply = await call(url, 'report', { title: 'Fix login redirect loop', kind: 'fix', status: 'done', cwd: '/nonexistent/acme-web/src', next: ['Add e2e test'] })
  assert.match(reply.text ?? '', /Logged "Fix login redirect loop" under acme\/web/)
  ;[entry] = today(w)
  assert.equal(today(w).length, 1)
  assert.equal(entry!.source, 'agent')
  assert.equal(entry!.kind, 'fix')

  await w.emit('agent.status.changed', status('done', { title: 'claude', mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() } }))
  ;[entry] = today(w)
  assert.equal(typeof entry!.endedAt, 'number')
  assert.equal(entry!.title, 'Fix login redirect loop')
  assert.equal(entry!.status, 'done')
  assert.equal(parseLives(w.host.data().storage[LIVE_KEY])[0]!.closedAt, entry!.endedAt)
  assert.deepEqual(w.host.data().storage.days, { [dayOf(Date.now())]: 1 })
  assert.deepEqual(w.refusals, [])
})

test('a report without a span becomes its own entry; a bad one comes back as a tool error', async () => {
  const w = await mount()
  const url = await endpoint(w)
  const ok = await call(url, 'report', { title: 'Write release notes', cwd: '/elsewhere' })
  assert.equal(ok.isError, undefined)
  const [entry] = today(w)
  assert.equal(entry!.project, null)
  assert.equal(typeof entry!.endedAt, 'number')
  const bad = await call(url, 'report', { kind: 'fix' })
  assert.equal(bad.isError, true)
  assert.match(bad.text ?? '', /title is required/)
})

test('the server refuses browsers and unknown paths', async () => {
  const w = await mount()
  const url = await endpoint(w)
  assert.equal((await call(url, 'report', { title: 'x' }, { origin: 'https://evil.example' })).status, 403)
  assert.equal((await fetch(url.replace('/mcp', '/other'), { method: 'POST', body: '{}' })).status, 404)
  assert.equal((await fetch(url)).status, 405)
  assert.equal(today(w).length, 0)
})

test('turning automatic capture off keeps only reports', async () => {
  const w = await mount({ 'capture.auto': false })
  await w.emit('agent.status.changed', status('working'))
  assert.equal(today(w).length, 0)
  await call(await endpoint(w), 'report', { title: 'Reported anyway' })
  assert.deepEqual(today(w).map((e) => e.title), ['Reported anyway'])
})

const tempFolder = async (): Promise<string> => realpath(await mkdtemp(`${tmpdir()}/umlando-`))
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits for the worker's polls to make `check` hold. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return
    await pause(5)
  }
  assert.fail(`timed out: ${what}`)
}

/** A refusal the panel can show: invalid_params, saying what `pattern` matches. */
const refused =
  (pattern: RegExp) =>
  (e: unknown): boolean =>
    e instanceof Error && 'code' in e && e.code === 'invalid_params' && pattern.test(e.message)

test('with no idle session, Summarize starts the newest entry’s agent; the file it writes becomes the summary and both files go', async () => {
  const root = await tempFolder()
  try {
    const w = await mount({}, { path: root, agents: [] })
    await w.emit('agent.status.changed', status('working'))
    const day = dayOf(Date.now())
    const asked = (await w.request('summary.ask', { scope: 'day', day })) as { agent: string; name: string }
    assert.deepEqual(asked, { agent: 'claude', name: day })
    const file = `${root}/${SUMMARY_DIR}/${summaryFile('day', day)}`
    const log = logFile(file)
    const [launch] = w.host.callsOf('agent.launch') as { workspaceId: string; agent: string; prompt: string }[]
    assert.deepEqual([launch!.workspaceId, launch!.agent], ['ws-web', 'claude'])
    assert.ok(launch!.prompt.includes(file) && launch!.prompt.includes(log), 'the prompt names both files')
    assert.ok(!/[\r\n]/.test(launch!.prompt), 'one line')
    assert.match(await readFile(log, 'utf8'), /Fix login redirect/)
    assert.deepEqual(w.host.callsOf('terminal.sendText'), [])
    assert.equal(await readFile(`${root}/.umlando/.gitignore`, 'utf8'), '# Umlando: the worklog tab and summary files here stay out of git.\n*\n')
    const [pending] = parsePending(w.host.data().storage[PENDING_KEY])
    assert.deepEqual([pending?.file, pending?.terminalId, pending?.workspaceId, pending?.launched], [file, 't9', 'ws-web', true])
    // A file no summary was asked for stays where it is.
    const stray = `${root}/${SUMMARY_DIR}/${summaryFile('week', '2026-W01')}`
    await writeFile(stray, '## Not asked for\n')
    await writeFile(file, '## Done\n- Login fixed\n')
    await until(() => w.host.data().storage[summaryKey('day', day)] !== undefined, 'the summary is stored')
    const stored = parseSummary(w.host.data().storage[summaryKey('day', day)])
    assert.deepEqual([stored?.text, stored?.agent], ['## Done\n- Login fixed', 'claude'])
    assert.deepEqual(w.host.data().storage[PENDING_KEY], [])
    await until(async () => !(await exists(file)) && !(await exists(log)), 'the summary and log files are removed')
    assert.ok(await exists(stray), 'the stray file is left alone')
    assert.equal(w.host.data().storage[summaryKey('week', '2026-W01')], undefined)

    await assert.rejects(w.request('summary.ask', { scope: 'day', day: '2020-01-01' }), refused(/Nothing is logged/))
    await assert.rejects(w.request('summary.ask', { scope: 'day', day, target: { kind: 'new', agent: 'auto' } }), refused(/target must be/))
    assert.deepEqual(w.refusals, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the summary tool still saves an asked summary first, and a file written after it is ignored', async () => {
  const root = await tempFolder()
  try {
    // An ignore file from before summaries is upgraded to cover them.
    await mkdir(`${root}/.umlando`, { recursive: true })
    await writeFile(`${root}/.umlando/.gitignore`, '# Umlando: the large view opens Worklog as a tab; it stays empty and out of git.\nWorklog\n.gitignore\n')
    const w = await mount({ 'summary.agent': 'claude' }, { path: root, agents: [] })
    await w.emit('agent.status.changed', status('working'))
    const day = dayOf(Date.now())
    assert.deepEqual(await w.request('summary.ask', { scope: 'day', day }), { agent: 'claude', name: day })
    assert.equal(await readFile(`${root}/.umlando/.gitignore`, 'utf8'), '# Umlando: the worklog tab and summary files here stay out of git.\n*\n')

    const url = await endpoint(w)
    const stray = await call(url, 'summary', { scope: 'week', name: '2026-W01', text: 'x' })
    assert.equal(stray.isError, true)
    const saved = await call(url, 'summary', { scope: 'day', name: day, text: '## Done\n- Login fixed' })
    assert.equal(saved.isError, undefined)
    const key = summaryKey('day', day)
    const stored = parseSummary(w.host.data().storage[key])
    assert.deepEqual([stored?.text, stored?.agent], ['## Done\n- Login fixed', 'claude'])
    assert.deepEqual(w.host.data().storage[PENDING_KEY], [])
    assert.ok(!(await exists(logFile(`${root}/${SUMMARY_DIR}/${summaryFile('day', day)}`))), 'the log file goes with the ask')

    // Ten polls' time: a file written after the tool answered is never read.
    const file = `${root}/${SUMMARY_DIR}/${summaryFile('day', day)}`
    await writeFile(file, '## Late\n')
    await pause(50)
    assert.equal(parseSummary(w.host.data().storage[key])?.text, '## Done\n- Login fixed')
    assert.ok(await exists(file), 'a late file is not taken')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('after a restart, the worker still looks for the file of a summary it was asked for', async () => {
  const root = await tempFolder()
  try {
    const day = dayOf(Date.now())
    const file = `${root}/${SUMMARY_DIR}/${summaryFile('day', day)}`
    await mkdir(`${root}/${SUMMARY_DIR}`, { recursive: true })
    const w = await mount({}, { path: root, storage: { [PENDING_KEY]: [{ scope: 'day', name: day, at: Date.now(), agent: 'omp', file }] } })
    await writeFile(file, '## Resumed\n')
    await until(() => w.host.data().storage[summaryKey('day', day)] !== undefined, 'the summary is stored')
    assert.equal(parseSummary(w.host.data().storage[summaryKey('day', day)])?.text, '## Resumed')
    assert.deepEqual(w.host.data().storage[PENDING_KEY], [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** The focused workspace's sessions: one working, two idle (t3 went idle last), one with no terminal, one blocked. */
const SESSIONS = [
  { terminalId: 't1', title: '✳ Fix login redirect', agent: 'claude', state: 'working', stateStartedAt: 300 },
  { terminalId: 't2', title: 'codex', agent: 'codex', state: 'done', stateStartedAt: 100 },
  { terminalId: 't3', title: 'π - Research the API', agent: 'omp', state: 'waiting', stateStartedAt: 200 },
  { terminalId: null, title: 'chat', agent: 'omp', state: 'done', stateStartedAt: 400 },
  { terminalId: 't4', title: 'gemini', agent: 'gemini', state: 'blocked', stateStartedAt: 500 }
]

test('Summarize with several sessions here lets a person pick, working ones too; the picked one gets one line and Enter; ▾ lists newest first', async () => {
  const root = await tempFolder()
  try {
    const w = await mount({}, { path: root, agents: SESSIONS })
    await w.emit('agent.status.changed', status('working'))
    const day = dayOf(Date.now())
    assert.deepEqual(await w.request('summary.targets'), {
      sessions: [
        { terminalId: 't4', agent: 'gemini', title: '', busy: true },
        { terminalId: 't1', agent: 'claude', title: 'Fix login redirect', busy: true },
        { terminalId: 't3', agent: 'omp', title: 'Research the API', busy: false },
        { terminalId: 't2', agent: 'codex', title: '', busy: false }
      ],
      auto: null,
      agents: ['claude', 'codex', 'omp', 'opencode', 'pi', 'gemini', 'copilot', 'amp', 'cursor', 'droid']
    })
    await assert.rejects(w.request('summary.ask', { scope: 'day', day }), refused(/Pick a session/))
    assert.deepEqual(w.host.callsOf('terminal.sendText'), [], 'nothing is typed into a guessed session')

    assert.deepEqual(await w.request('summary.ask', { scope: 'day', day, target: { kind: 'session', terminalId: 't3' } }), { agent: 'omp', name: day })
    const file = `${root}/${SUMMARY_DIR}/${summaryFile('day', day)}`
    const log = logFile(file)
    const [sent] = w.host.callsOf('terminal.sendText') as { terminalId: string; text: string; enter: boolean }[]
    assert.deepEqual([sent?.terminalId, sent?.enter], ['t3', true])
    assert.ok(!/[\r\n]/.test(sent!.text) && sent!.text.includes(log) && sent!.text.includes(file), 'one line naming both files')
    assert.match(await readFile(log, 'utf8'), /Fix login redirect/)
    assert.deepEqual(w.host.callsOf('agent.launch'), [])
    const [pending] = parsePending(w.host.data().storage[PENDING_KEY])
    assert.deepEqual([pending?.agent, pending?.terminalId, pending?.launched], ['omp', 't3', false])

    // A working session takes it after what it is doing, and its next done does not end the ask; a gone one is refused.
    assert.deepEqual(await w.request('summary.ask', { scope: 'day', day, target: { kind: 'session', terminalId: 't1' } }), { agent: 'claude', name: day })
    assert.equal((w.host.callsOf('terminal.sendText').at(-1) as { terminalId: string }).terminalId, 't1')
    await w.emit('agent.status.changed', status('done'))
    await new Promise((ok) => setTimeout(ok, 80))
    assert.deepEqual(parsePending(w.host.data().storage[PENDING_KEY]).map((p) => [p.terminalId, p.queued]), [['t1', true]])
    await assert.rejects(w.request('summary.ask', { scope: 'day', day, target: { kind: 'session', terminalId: 't7' } }), refused(/That session is gone/))
    assert.deepEqual(await w.request('summary.ask', { scope: 'day', day, target: { kind: 'session', terminalId: 't2' } }), { agent: 'codex', name: day })
    assert.equal((w.host.callsOf('terminal.sendText').at(-1) as { terminalId: string }).terminalId, 't2')
    assert.deepEqual(await w.request('summary.ask', { scope: 'week', day, target: { kind: 'new', agent: 'cursor' } }), { agent: 'cursor', name: summaryName('week', day) })
    assert.deepEqual((w.host.callsOf('agent.launch') as { agent: string }[]).map((l) => l.agent), ['cursor'])
    assert.deepEqual(parsePending(w.host.data().storage[PENDING_KEY]).map((p) => [p.name, p.terminalId]), [
      [day, 't2'],
      [summaryName('week', day), 't9']
    ])
    assert.deepEqual(w.refusals, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('with no idle session, auto starts the agent of the newest logged entry that names one, else claude', async () => {
  const root = await tempFolder()
  try {
    const w = await mount({}, { path: root, agents: [] })
    const day = dayOf(Date.now())
    await call(await endpoint(w), 'report', { title: 'Plan the release', cwd: root })
    assert.deepEqual(((await w.request('summary.targets')) as { auto: unknown }).auto, { kind: 'new', agent: 'claude' })
    assert.deepEqual(await w.request('summary.ask', { scope: 'day', day }), { agent: 'claude', name: day })

    await w.emit('agent.status.changed', status('working', { title: 'codex' }))
    assert.deepEqual(((await w.request('summary.targets')) as { auto: unknown }).auto, { kind: 'new', agent: 'codex' })
    assert.deepEqual(await w.request('summary.ask', { scope: 'week', day }), { agent: 'codex', name: summaryName('week', day) })
    assert.deepEqual((w.host.callsOf('agent.launch') as { agent: string }[]).map((l) => l.agent), ['claude', 'codex'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an ask whose terminal closes, or whose launched session is done without writing, is dropped with its log; Cancel drops one too', async () => {
  const root = await tempFolder()
  try {
    const terminals = new Set(['t1', 't9'])
    const w = await mount({}, { path: root, terminals, agents: [] })
    await w.emit('agent.status.changed', status('working'))
    const day = dayOf(Date.now())
    const log = logFile(`${root}/${SUMMARY_DIR}/${summaryFile('day', day)}`)
    const asking = (): number => parsePending(w.host.data().storage[PENDING_KEY]).length

    await w.request('summary.ask', { scope: 'day', day })
    await until(() => w.host.callsOf('terminal.list').length > 0, 'its terminal is looked for')
    terminals.delete('t9')
    await until(() => asking() === 0, 'a closed terminal drops the ask')
    assert.ok(!(await exists(log)), 'and its log file')
    assert.equal(w.host.data().storage[summaryKey('day', day)], undefined)

    terminals.add('t9')
    await w.request('summary.ask', { scope: 'day', day })
    await w.emit('agent.status.changed', status('done', { paneKey: 'pane-9', terminalId: 't9', title: 'claude' }))
    await until(() => asking() === 0, 'a launched session done without a summary drops the ask')
    assert.ok(!(await exists(log)))

    await w.request('summary.ask', { scope: 'day', day })
    assert.ok(await exists(log))
    assert.deepEqual(await w.request('summary.cancel', { scope: 'day', name: day }), { cancelled: true })
    assert.equal(asking(), 0)
    assert.ok(!(await exists(log)), 'Cancel deletes the log file')
    assert.deepEqual(await w.request('summary.cancel', { scope: 'day', name: day }), { cancelled: false })
    assert.deepEqual(w.host.callsOf('terminal.close'), [], 'no terminal is closed')
    assert.deepEqual(w.refusals, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the one idle session here gets the main click; it is dropped once that session works on it and goes done without writing, not on an earlier done', async () => {
  const root = await tempFolder()
  try {
    const w = await mount({}, { path: root, agents: SESSIONS.filter((s) => s.terminalId === 't3') })
    await w.emit('agent.status.changed', status('working'))
    const day = dayOf(Date.now())
    const asking = (): number => parsePending(w.host.data().storage[PENDING_KEY]).length
    const t3 = (state: 'working' | 'done'): Promise<unknown> => w.emit('agent.status.changed', status(state, { paneKey: 'pane-3', terminalId: 't3', title: 'π - Research the API' }))

    await w.request('summary.ask', { scope: 'day', day })
    await t3('done')
    await new Promise((ok) => setTimeout(ok, 80))
    assert.equal(asking(), 1, 'a done from before it took the prompt keeps the ask')
    await t3('working')
    await t3('done')
    await until(() => asking() === 0, 'done after working on it drops the ask')
    assert.ok(!(await exists(logFile(`${root}/${SUMMARY_DIR}/${summaryFile('day', day)}`))))
    assert.deepEqual(w.refusals, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('asks stored before terminals were named still time out; one still due keeps waiting', async () => {
  const day = dayOf(Date.now())
  const stale = { scope: 'week', name: '2026-W01', at: Date.now() - PENDING_MS - 1000, agent: 'omp' }
  const due = { scope: 'day', name: day, at: Date.now(), agent: 'omp', file: null }
  const w = await mount({}, { storage: { [PENDING_KEY]: [stale, due] } })
  await until(() => parsePending(w.host.data().storage[PENDING_KEY]).length === 1, 'the stale ask is dropped')
  await pause(30)
  assert.deepEqual(parsePending(w.host.data().storage[PENDING_KEY]).map((p) => p.name), [day], 'with no terminal, nothing says its agent is gone')
})

test('panels edit and remove entries, and are told what is wrong', async () => {
  const w = await mount()
  await w.emit('agent.status.changed', status('working'))
  const [entry] = today(w)
  const day = entry!.day
  const edited = (await w.request('entries.update', { day, id: entry!.id, title: 'Better title', kind: 'docs', labels: ['#Docs'] })) as Entry
  assert.equal(edited.title, 'Better title')
  assert.deepEqual(edited.labels, ['docs'])
  for (const input of [{ day, id: 'missing' }, { day: 'today', id: entry!.id }, { day, id: entry!.id, kind: 'poem' }] as Record<string, string>[]) {
    await assert.rejects(w.request('entries.update', input), (e: unknown) => e instanceof Error && 'code' in e && e.code === 'invalid_params')
  }
  await assert.rejects(w.request('entry.resume', { day, id: entry!.id }), /no session to resume/)
  assert.deepEqual(await w.request('entries.remove', { day, id: entry!.id }), { removed: 1 })
  assert.equal(today(w).length, 0)
  assert.deepEqual(w.host.data().storage.days, {})
})

const git = (cwd: string, ...args: string[]): Promise<void> =>
  new Promise((resolve, reject) =>
    execFile('git', ['-C', cwd, '-c', 'user.name=demo', '-c', 'user.email=demo@example.com', ...args], {}, (error) => (error ? reject(error) : resolve()))
  )

/** A folder holding two repositories, as a folder workspace that spans several projects. */
async function folderWithRepos(): Promise<string> {
  const folder = await realpath(await mkdtemp(`${tmpdir()}/umlando-`))
  for (const name of ['acme-api', 'acme-docs']) {
    await mkdir(`${folder}/${name}/src`, { recursive: true })
    await git(`${folder}/${name}`, 'init', '-q', '-b', 'main')
    await git(`${folder}/${name}`, 'remote', 'add', 'origin', `https://github.com/acme/${name.slice(5)}.git`)
    await writeFile(`${folder}/${name}/README.md`, `# ${name}\n`)
    await git(`${folder}/${name}`, 'add', '.')
    await git(`${folder}/${name}`, 'commit', '-qm', 'init', '--date=2020-01-01T00:00:00')
  }
  return folder
}

test('in a folder of several repositories, entries name the one they touched', async () => {
  const folder = await folderWithRepos()
  try {
    const FOLDER = { id: 'ws-all', kind: 'folder', name: 'Work', project: null, path: folder, branch: null, hostId: 'local' }
    const w = await mount({}, { workspaces: [FOLDER], sessions: [{ sessionId: 's-1', agent: 'omp', title: 'Rate limit the API', workspaceId: 'ws-all', hostId: 'local', branch: null, createdAt: 0, updatedAt: 0, messageCount: 3, totalTokens: 10, running: true }] })

    // A report names its repository through cwd.
    await call(await endpoint(w), 'report', { title: 'Write the API guide', cwd: `${folder}/acme-docs/src` })
    const [reported] = today(w)
    assert.deepEqual([reported!.project, reported!.repo, reported!.branch, reported!.workspace], ['acme-docs', 'acme/docs', 'main', 'Work'])

    // A captured span takes the one repository that got commits while it ran, and its session title.
    await w.emit('agent.status.changed', { ...status('working'), workspaceId: 'ws-all', paneKey: 'pane-2', terminalId: 't2', title: 'π', sessionId: 's-1' })
    await writeFile(`${folder}/acme-api/limit.ts`, 'export const LIMIT = 100\n')
    await git(`${folder}/acme-api`, 'add', '.')
    await git(`${folder}/acme-api`, 'commit', '-qm', 'Add rate limit')
    await w.emit('agent.status.changed', { ...status('done'), workspaceId: 'ws-all', paneKey: 'pane-2', terminalId: 't2', title: 'π', sessionId: 's-1' })
    const captured = today(w).find((e) => e.paneKey === 'pane-2')!
    assert.deepEqual([captured.project, captured.repo, captured.sessionTitle, captured.title], ['acme-api', 'acme/api', 'Rate limit the API', 'Rate limit the API'])
    assert.deepEqual(captured.commits.map((c) => c.subject), ['Add rate limit'])
    assert.deepEqual(captured.files, ['limit.ts'])
    assert.deepEqual(Object.keys(w.host.data().storage[PROJECTS_KEY] as object).sort(), ['acme-api', 'acme-docs'])

    // A person can move an entry to another project.
    const moved = (await w.request('entries.update', { day: reported!.day, id: reported!.id, project: 'acme-api' })) as Entry
    assert.equal(moved.project, 'acme-api')
    assert.equal(today(w).find((e) => e.id === moved.id)?.project, 'acme-api')
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('while two agents work in the same folder, a commit labels neither entry; one alone is still labelled', async () => {
  const folder = await folderWithRepos()
  const commit = async (name: string, file: string, subject: string): Promise<void> => {
    await writeFile(`${folder}/${name}/${file}`, `${subject}\n`)
    await git(`${folder}/${name}`, 'add', '.')
    await git(`${folder}/${name}`, 'commit', '-qm', subject)
  }
  try {
    const FOLDER = { id: 'ws-all', kind: 'folder', name: 'Work', project: null, path: folder, branch: null, hostId: 'local' }
    const w = await mount({}, { workspaces: [FOLDER] })
    const pane = (paneKey: string, terminalId: string) => ({ workspaceId: 'ws-all', paneKey, terminalId, title: 'π' })
    const entryOf = (paneKey: string): Entry => today(w).find((e) => e.paneKey === paneKey)!

    // Alone in the folder, a span takes the repository it committed to.
    await w.emit('agent.status.changed', status('working', pane('pane-solo', 't-solo')))
    await commit('acme-docs', 'guide.md', 'Write the guide')
    await w.emit('agent.status.changed', status('done', pane('pane-solo', 't-solo')))
    const solo = entryOf('pane-solo')
    assert.deepEqual([solo.project, solo.repo], ['acme-docs', 'acme/docs'])
    assert.deepEqual(solo.commits.map((c) => c.subject), ['Write the guide'])

    // Two at once: the commit could be either's, so both keep the folder's name and get no commits.
    await w.emit('agent.status.changed', status('working', pane('pane-a', 't-a')))
    await w.emit('agent.status.changed', status('working', pane('pane-b', 't-b')))
    await commit('acme-api', 'limit.ts', 'Add rate limit')
    await w.emit('agent.status.changed', status('done', pane('pane-a', 't-a')))
    await w.emit('agent.status.changed', status('done', pane('pane-b', 't-b')))
    for (const key of ['pane-a', 'pane-b']) {
      const entry = entryOf(key)
      assert.deepEqual([entry.project, entry.repo, entry.commits, entry.files], ['Work', null, [], []], key)
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('the Guide opens once, on a fresh install only; an upgrade just sets the flag', async () => {
  const fresh = await mount()
  const asked = await Promise.all([fresh.request('guide.firstRun'), fresh.request('guide.firstRun')])
  assert.deepEqual(asked, [{ show: true }, { show: false }], 'two panels: only the first shows it')
  assert.equal(fresh.host.data().storage[workerModule.GUIDE_SEEN_KEY], true)
  await call(await endpoint(fresh), 'report', { title: 'First entry' })
  assert.deepEqual(await fresh.request('guide.firstRun'), { show: false })
  await fresh.deactivate()

  const upgraded = await mount()
  await call(await endpoint(upgraded), 'report', { title: 'Logged before the Guide existed' })
  assert.deepEqual(await upgraded.request('guide.firstRun'), { show: false })
  assert.equal(upgraded.host.data().storage[workerModule.GUIDE_SEEN_KEY], true)
})
