// Drives headless Chrome over the DevTools protocol: captures the demo sidebar and worklog tab, then renders the art pages that lay them out.
// node shoot.mjs captures <bundle dir> <captures dir>   — each scene in both themes, from the esbuild bundles of panel.ts and journal.ts, and marks.js
// node shoot.mjs render <page.html[#hash]> <width> <height> <scale> <png>   — one art page, such as hero.html#dark or slide.html#week-light
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const THEMES = ['dark', 'light']
/** The worklog tab, tall enough for the day's rundown and its clock. */
const JOURNAL = [1280, 1040]
/** A sidebar panel. */
const TALL = [420, 872]
/** Captures are made at 3×, so the art pages can enlarge them and stay crisp at 2560 wide. */
const CAPTURE_SCALE = 3

/** Elements the art pages crop to or point callouts at: name → selector, first match. */
const PANEL_MARKS = {
  strip: '#strip',
  filters: '#filters',
  card: '#card',
  live: '#live .live',
  liveDot: '#live .live-dot',
  timeline: '#timeline',
  entry: '#timeline .entry',
  title: '#timeline .entry-title',
  chips: '#timeline .chips',
  agent: '#timeline .meta-agent',
  liveWhere: '#live .live-where',
  chip: '#timeline .entry .chip:last-child'
}
const DETAILS_MARKS = {
  title: '#d-body .d-title',
  chips: '#d-body .chips',
  session: '#d-body .d-sec[data-sec="session"]',
  sessionAgent: '#d-body .session-agent',
  sessionId: '#d-body .session-id',
  sessionTitle: '#d-body .session-title',
  branch: '#d-body .chips .chip:nth-child(2)',
  chip: '#d-body .chips .chip:last-child',
  changed: '#d-body .d-sec[data-sec="body"]',
  files: '#d-body .d-sec[data-sec="files"]',
  commits: '#d-body .d-sec[data-sec="commits"]',
  next: '#d-body .d-sec[data-sec="next"]',
  actions: '#d-body .d-actions',
  time: '#d-body .d-time'
}
const JOURNAL_MARKS = {
  bar: '.j-bar',
  filters: '#j-filters',
  pillProject: '#j-filters .pill-project',
  pillTime: '#j-filters .pill-time',
  live: '#j-live',
  main: '#j-main',
  head: '#j-head',
  card: '#j-card',
  clock: '#j-center .clock',
  range: '#j-center .clock-range',
  now: '#j-center .clock-now',
  block: '#j-center .block:not(.is-faded)',
  /** With the project filter on, today's docs work steps back: the guide, and the search still running. */
  docs: '#j-center .block[data-id="e4"]',
  search: '#j-center .block[data-id="e7"]',
  rundown: '#j-center .rundown',
  row: '#j-center .rundown .entry',
  week: '#j-center .days',
  today: '#j-center .days-col.is-today',
  /** The 1 · 2 · 3 · 7 control, and the week's last empty day, folded slim. */
  span: '#j-head .segmented',
  slim: '#j-center .days-col.is-slim:last-child',
  side: '.j-side',
  counts: '#j-counts .counts',
  detail: '.j-detail'
}

const filter = (f) => ({ project: null, agent: null, kind: null, session: null, time: null, ...f })

/** Each state as the page opens it (`ui`: stored view state), the clicks that follow, and its marks. */
const SCENES = {
  list: { page: 'panel', size: TALL, marks: PANEL_MARKS },
  details: {
    page: 'panel',
    size: TALL,
    steps: (tab) => tab.click('[data-action="open-entry"][data-id="e5"]', '#details-view:not([hidden]) #d-body *'),
    marks: DETAILS_MARKS
  },
  day: { page: 'journal', size: JOURNAL, ui: { journal: { view: 'day', filter: filter({}) } }, marks: JOURNAL_MARKS },
  /** One project and the afternoon's hours: the clock shades them and fades the rest. */
  focus: { page: 'journal', size: JOURNAL, ui: { journal: { view: 'day', filter: filter({ project: 'acme/web', time: { from: 780, to: 1020 } }) } }, marks: JOURNAL_MARKS },
  /** Days, set to the week, so the slide still shows seven days. */
  week: { page: 'journal', size: JOURNAL, ui: { journal: { view: 'days', span: 7, filter: filter({}) } }, marks: JOURNAL_MARKS }
}

/** Repo files relative to the repo, others in full. */
const shown = (file) => (relative(root, file).startsWith('..') ? file : relative(root, file))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Headless Chrome with one tab, spoken to over its DevTools WebSocket. */
async function openChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'umlando-chrome-'))
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', '--disable-gpu', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const browserUrl = await new Promise((ok, fail) => {
    let log = ''
    chrome.stderr.on('data', (chunk) => {
      log += chunk
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log)
      if (found) ok(found[1])
    })
    chrome.on('exit', () => fail(new Error(`Chrome exited:\n${log}`)))
  })
  const { host } = new URL(browserUrl)
  const targets = await (await fetch(`http://${host}/json/list`)).json()
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl)
  await new Promise((ok, fail) => {
    ws.addEventListener('open', ok)
    ws.addEventListener('error', fail)
  })

  let next = 0
  const pending = new Map()
  let pageError = null
  ws.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data)
    if (m.id) {
      const p = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) p.fail(new Error(`${p.method}: ${m.error.message}`))
      else p.ok(m.result)
    } else if (m.method === 'Runtime.exceptionThrown') pageError ??= m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text
  })
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      pending.set(++next, { ok, fail, method })
      ws.send(JSON.stringify({ id: next, method, params }))
    })
  /** Runs `fn` in the page with `args` passed as values, never spliced into source; resolves with its JSON result. */
  const call = async (fn, ...args) => {
    const { result: global } = await send('Runtime.evaluate', { expression: 'globalThis' })
    const { result, exceptionDetails } = await send('Runtime.callFunctionOn', {
      functionDeclaration: fn.toString(),
      objectId: global.objectId,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true
    })
    if (exceptionDetails) throw new Error(`${fn.name || 'page function'}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
    return result.value
  }
  const present = (selector) => document.querySelector(selector) !== null
  await send('Runtime.enable')
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })

  const tab = {
    call,
    /** Polls `fn(...args)` in the page until it is truthy. */
    async waitFor(fn, ...args) {
      for (const end = Date.now() + 5000; Date.now() < end; await sleep(50)) if (await call(fn, ...args)) return
      throw new Error(`Timed out waiting for ${fn.toString()} ${JSON.stringify(args)}${pageError ? `; the page threw: ${pageError}` : ''}`)
    },
    async open(url, [width, height], scale = 2) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false })
      await send('Page.navigate', { url: 'about:blank' })
      pageError = null
      await send('Page.navigate', { url })
      await tab.waitFor((href) => location.href === href && document.readyState === 'complete', url)
    },
    /** A real mouse click in the middle of `selector`; then waits for `ready`, if given. */
    async click(selector, ready) {
      await tab.waitFor(present, selector)
      const { x, y } = await call((s) => {
        const r = document.querySelector(s).getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      }, selector)
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
      if (ready) await tab.waitFor(present, ready)
      await sleep(300)
    },
    async shot(file) {
      await sleep(400)
      if (pageError) throw new Error(`${file}: ${pageError}`)
      const error = await call(() => {
        const e = document.querySelector('#error')
        return e && !e.hidden ? e.textContent : null
      })
      if (error) throw new Error(`${file}: the page shows an error: ${error}`)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(file, Buffer.from(data, 'base64'))
      console.log(`  ${shown(file)}`)
    },
    async close() {
      ws.close()
      const gone = new Promise((ok) => chrome.once('exit', ok))
      chrome.kill()
      await gone
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    }
  }
  return tab
}

/** The plugin's own page, pointing at its stylesheet and the demo bundle. */
function writePage(bundles, page) {
  const ui = pathToFileURL(join(root, 'src/ui')).href
  const html = readFileSync(join(root, `src/ui/${page}.html`), 'utf8')
    .replace('href="./app.css"', `href="${ui}/app.css"`)
    .replace(`<script type="module" src="./${page}.ts"></script>`, `<script src="./${page}.js"></script>`)
  if (!html.includes(`${page}.js`)) throw new Error(`src/ui/${page}.html: its script tag changed; update writePage`)
  writeFileSync(join(bundles, `${page}.html`), html)
  return pathToFileURL(join(bundles, `${page}.html`)).href
}

async function captures(bundles, out) {
  const pages = { panel: writePage(bundles, 'panel'), journal: writePage(bundles, 'journal') }
  const marks = {}
  const tab = await openChrome()
  try {
    for (const [name, scene] of Object.entries(SCENES)) {
      for (const theme of THEMES) {
        const seed = encodeURIComponent(JSON.stringify({ theme, ui: scene.ui }))
        await tab.open(`${pages[scene.page]}#${seed}`, scene.size, CAPTURE_SCALE)
        await tab.waitFor(() => document.querySelector('[data-action="open-entry"]') !== null)
        await scene.steps?.(tab)
        await tab.shot(join(out, `${name}-${theme}.png`))
        marks[`${name}-${theme}`] = { size: scene.size, marks: await tab.call(rectsOf, scene.marks ?? {}) }
      }
    }
  } finally {
    await tab.close()
  }
  // A script rather than JSON: the art pages load it from file://, where fetch is not allowed. One capture a line.
  const lines = Object.entries(marks).map(([name, m]) => `  ${JSON.stringify(name)}: ${JSON.stringify(m)}`)
  writeFileSync(join(out, 'marks.js'), `// Written by shoot.mjs: each capture's size and its marks' boxes [x, y, width, height], in CSS pixels.\nwindow.MARKS = {\n${lines.join(',\n')}\n}\n`)
  console.log(`  ${shown(join(out, 'marks.js'))}`)
}

/** Runs in the page: the boxes of `marks` ({ name: selector }) as [x, y, width, height]; a missing one is left out. */
function rectsOf(marks) {
  const out = {}
  for (const [name, selector] of Object.entries(marks)) {
    const el = document.querySelector(selector)
    if (!el) continue
    const r = el.getBoundingClientRect()
    out[name] = [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10)
  }
  return out
}

async function render(page, width, height, scale, out) {
  const [file, hash] = page.split('#')
  const tab = await openChrome()
  try {
    await tab.open(`${pathToFileURL(resolve(file)).href}${hash ? `#${hash}` : ''}`, [Number(width), Number(height)], Number(scale))
    await tab.shot(join(real(dirname(resolve(out))), basename(out)))
  } finally {
    await tab.close()
  }
}

/** Real paths, so printed names are relative to the repo even under a symlinked /tmp. */
const real = (dir) => (mkdirSync(dir, { recursive: true }), realpathSync(dir))
const [command, ...args] = process.argv.slice(2)
if (command === 'captures') await captures(real(args[0]), real(args[1]))
else if (command === 'render') await render(...args)
else throw new Error('usage: node shoot.mjs captures <bundle dir> <captures dir> | render <page.html[#hash]> <w> <h> <scale> <png>')
