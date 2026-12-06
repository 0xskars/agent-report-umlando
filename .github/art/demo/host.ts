// A stand-in for Orca's frame API with a neutral demo day; the page's hash picks the theme and the stored view state.
import { LIVE_KEY, type Live } from '../../../src/capture'
import { dayKey, dayOf, DAYS_KEY, SERVER_KEY, type Entry } from '../../../src/model'
import { addDays, summaryKey, summaryName } from '../../../src/summary'

type Seed = { theme?: 'light' | 'dark'; ui?: Record<string, unknown> }
const seed: Seed = location.hash.length > 1 ? JSON.parse(decodeURIComponent(location.hash.slice(1))) : {}
document.documentElement.classList.add(seed.theme === 'dark' ? 'dark' : 'light')

// The clock stands at 17:20 today, so the day looks the same whenever the images are made.
const RealDate = Date
const frozen = new RealDate()
frozen.setHours(17, 20, 0, 0)
const now = frozen.getTime()
class DemoDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(now)
    else super(...(args as [number]))
  }
  static now = (): number => now
}
globalThis.Date = DemoDate as DateConstructor

const min = 60_000
const today = dayOf(now)
const at = (day: string, h: number, m: number): number => new RealDate(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`).getTime()

let n = 0
function entry(day: string, from: [number, number], to: [number, number] | null, fields: Partial<Entry>): Entry {
  const startedAt = at(day, ...from)
  const endedAt = to ? at(day, ...to) : null
  const repo = fields.project ?? null
  return {
    id: `e${++n}`,
    day,
    startedAt,
    endedAt,
    source: 'agent',
    title: 'Untitled',
    body: '',
    kind: null,
    status: endedAt ? 'done' : null,
    project: null,
    repo,
    workspaceId: `ws-${repo?.split('/')[1] ?? 'acme'}`,
    workspace: repo?.split('/')[1] ?? 'acme',
    branch: 'main',
    agent: 'claude',
    paneKey: `pane-${n}`,
    terminalId: `term-${n}`,
    sessionId: `0f${n}a9c2e-41d7-4b8e-9c1a-7e3d5b${String(n).padStart(6, '0')}`,
    sessionTitle: null,
    files: [],
    commits: [],
    links: [],
    labels: [],
    next: [],
    activeMs: (endedAt ?? now) - startedAt,
    ...fields
  }
}

const todays: Entry[] = [
  entry(today, [9, 5], [10, 20], {
    title: 'Fix the login redirect loop after sign-out',
    body: 'Sign-out cleared the session cookie but kept the cached redirect, so the next visit bounced between /login and /app. The redirect now reads the session first and the cache is dropped on sign-out.',
    kind: 'fix',
    project: 'acme/web',
    branch: 'fix/login',
    agent: 'claude',
    sessionTitle: 'Login loops after sign-out',
    files: ['app/(auth)/login/page.tsx', 'lib/session.ts', 'lib/session.test.ts'],
    commits: [
      { sha: '3f9c2a1', subject: 'Read the session before the cached redirect' },
      { sha: '8b14e07', subject: 'Drop the redirect cache on sign-out' }
    ]
  }),
  entry(today, [9, 40], [11, 15], {
    title: 'Rate-limit the public endpoints',
    body: 'Token bucket per API key, 120 requests a minute, with `Retry-After` on 429.',
    kind: 'feature',
    project: 'acme/api',
    branch: 'feat/rate-limit',
    agent: 'codex',
    sessionTitle: 'Rate limits for /v1',
    files: ['src/middleware/rate-limit.ts', 'src/middleware/rate-limit.test.ts', 'src/app.ts'],
    commits: [{ sha: 'c41d9e2', subject: 'Add a token-bucket rate limiter' }]
  }),
  entry(today, [11, 30], [12, 10], {
    title: 'Review the session refactor',
    body: 'Two comments on cookie lifetimes; otherwise ready to merge.',
    kind: 'review',
    project: 'acme/web',
    branch: 'refactor/session',
    agent: 'opencode',
    sessionTitle: 'Review PR 412',
    links: ['https://github.com/acme/web/pull/412']
  }),
  entry(today, [13, 0], [14, 25], {
    title: 'Write the v2 migration guide',
    body: 'Covers the renamed config keys and the new auth flow.',
    kind: 'docs',
    project: 'acme/docs',
    branch: 'docs/v2',
    agent: 'claude',
    sessionTitle: 'Docs for v2',
    files: ['guides/migrate-to-v2.mdx', 'guides/config.mdx'],
    commits: [{ sha: '5e0a7b3', subject: 'Add the v2 migration guide' }]
  }),
  entry(today, [13, 50], [15, 30], {
    title: 'Retry webhooks with backoff',
    body: 'Deliveries retry with exponential backoff up to an hour. The dead-letter queue is still missing.',
    kind: 'feature',
    status: 'partial',
    project: 'acme/api',
    branch: 'feat/webhook-retry',
    agent: 'omp',
    sessionTitle: 'Webhook retries',
    files: ['src/webhooks/deliver.ts', 'src/webhooks/backoff.ts', 'src/webhooks/deliver.test.ts'],
    commits: [{ sha: '9a2f6c8', subject: 'Retry failed deliveries with backoff' }],
    next: ['Add a dead-letter queue for deliveries that keep failing', 'Show retries in the webhook log']
  }),
  entry(today, [14, 40], [15, 5], {
    title: 'Fix flaky checkout tests',
    body: 'The tests raced the cart fetch; they now wait for it.',
    kind: 'test',
    project: 'acme/web',
    branch: 'fix/flaky-checkout',
    agent: 'codex',
    sessionTitle: 'Flaky checkout e2e',
    files: ['e2e/checkout.spec.ts'],
    commits: [{ sha: 'd7e3b10', subject: 'Wait for the cart before checkout' }]
  }),
  entry(today, [15, 45], null, {
    title: 'Add search to the docs',
    source: 'auto',
    kind: 'feature',
    project: 'acme/docs',
    branch: 'feat/search',
    agent: 'opencode',
    sessionTitle: 'Docs search',
    files: ['components/search.tsx', 'lib/search-index.ts']
  }),
  entry(today, [16, 30], null, {
    title: 'Ship dark mode for the dashboard',
    source: 'auto',
    kind: 'feature',
    project: 'acme/web',
    branch: 'feat/dark-mode',
    agent: 'claude',
    sessionTitle: 'Dark mode',
    files: ['app/globals.css', 'components/theme-toggle.tsx']
  })
]

// Earlier days of the week, lighter: enough for the week strip and the week view.
const earlier: [number, string, string, Entry['kind'], string, [number, number], [number, number]][] = [
  [-1, 'Set up preview deploys', 'acme/web', 'chore', 'claude', [10, 0], [11, 30]],
  [-1, 'Migrate to Postgres 17', 'acme/api', 'chore', 'codex', [13, 0], [15, 40]],
  [-1, 'Document the webhook events', 'acme/docs', 'docs', 'opencode', [16, 0], [17, 0]],
  [-2, 'Cursor pagination for list endpoints', 'acme/api', 'feature', 'omp', [9, 30], [12, 0]],
  [-2, 'Tidy the settings page', 'acme/web', 'refactor', 'claude', [14, 0], [15, 10]],
  [-3, 'Investigate slow cold starts', 'acme/api', 'research', 'codex', [10, 15], [11, 45]],
  [-3, 'Fix broken links in the guides', 'acme/docs', 'fix', 'claude', [15, 0], [15, 40]],
  [-4, 'Add ETags to reads', 'acme/api', 'feature', 'omp', [11, 0], [13, 20]],
  [-5, 'Audit log for admin actions', 'acme/api', 'feature', 'claude', [10, 30], [12, 45]],
  [-5, 'Refresh the pricing page', 'acme/web', 'chore', 'opencode', [14, 0], [15, 0]],
  [-6, 'Upgrade to Node 24', 'acme/web', 'chore', 'codex', [9, 15], [10, 30]],
  [-6, 'Write the API changelog', 'acme/docs', 'docs', 'omp', [15, 30], [16, 20]]
]
const byDay = new Map<string, Entry[]>([[today, todays]])
for (const [offset, title, project, kind, agent, from, to] of earlier) {
  const day = addDays(today, offset)
  const list = byDay.get(day) ?? []
  list.push(entry(day, from, to, { title, project, kind, agent, sessionTitle: title, branch: 'main' }))
  byDay.set(day, list)
}

const lives: Live[] = todays
  .filter((e) => e.endedAt === null)
  .map((e) => ({ paneKey: e.paneKey!, entryId: e.id, day: e.day, workspaceId: e.workspaceId, terminalId: e.terminalId, agent: e.agent, workingSince: e.startedAt, lastAt: now - 2 * min, closedAt: null, head: null, path: null }))

const summary = [
  'Busy day across **acme/web**, **acme/api** and **acme/docs**.',
  '',
  '- Fixed the login redirect loop and the flaky checkout tests',
  '- Rate limits are live on the public endpoints',
  '- Webhook retries landed; the dead-letter queue is next',
  '- The v2 migration guide is written; docs search is in progress'
].join('\n')

const storage: Record<string, unknown> = {
  [DAYS_KEY]: Object.fromEntries([...byDay].map(([day, list]) => [day, list.length])),
  [LIVE_KEY]: lives,
  [SERVER_KEY]: { url: 'http://127.0.0.1:41917/mcp', listening: true, error: null },
  projects: Object.fromEntries(['acme/web', 'acme/api', 'acme/docs'].map((p, i) => [p, now - i * 60 * min])),
  [summaryKey('day', summaryName('day', today))]: { scope: 'day', name: summaryName('day', today), text: summary, at: now - 20 * min, agent: 'claude' },
  ui: seed.ui ?? null
}
for (const [day, list] of byDay) storage[dayKey(day)] = list
const settings: Record<string, unknown> = { 'capture.auto': true, 'summary.agent': 'claude' }

const requests: Record<string, unknown> = {
  'server.info': storage[SERVER_KEY],
  'entries.update': { ok: true },
  'entries.remove': { ok: true },
  'summary.ask': { ok: true },
  'journal.open': null,
  'entry.open': null,
  'entry.resume': null
}

const quiet = { dispose: () => undefined }
Object.assign(globalThis, {
  orca: {
    storage: {
      get: async (key: string) => structuredClone(storage[key] ?? null),
      set: async (key: string, value: unknown) => void (storage[key] = value),
      onDidChange: () => quiet
    },
    settings: {
      get: async (key: string) => settings[key],
      set: async (key: string, value: unknown) => void (settings[key] = value),
      onDidChange: () => quiet
    },
    plugin: { request: async (name: string) => structuredClone(requests[name] ?? null) },
    shell: { openExternal: async () => undefined },
    document: { get: async () => '' }
  }
})
