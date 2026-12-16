import { assert, test } from 'orca/testing'
import { TOOLS } from '../mcp'
import { KINDS, STATUSES } from '../model'
import { AGENT_BRIEF, GUIDE_SECTIONS, guideHtml, guideNavHtml } from './guide'

const NONE = { url: null, brief: null } as const
const unesc = (html: string): string => html.replace(/&#(\d+);/g, (_all, code: string) => String.fromCharCode(Number(code)))

test('the Guide has its sections in order, with its title and every icon filled in', () => {
  const html = guideHtml(null, NONE)
  assert.ok(html.startsWith('<h1 class="guide-title">Guide</h1>'))
  const titles = [...html.matchAll(/<h2 class="guide-h"[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1])
  assert.deepEqual(titles, ['Basics', 'Activity grouping', 'Finding work', 'Keys', 'Connect agents', 'Good practice', 'For your agent'])
  assert.deepEqual(GUIDE_SECTIONS.map((s) => s.title), titles)
  assert.ok(GUIDE_SECTIONS.find((s) => s.id === 'practice')!.items.length <= 6, 'good practice stays short')
  assert.ok(!/\{\w+\}/.test(html), 'every icon placeholder is filled')
  assert.match(html, /<kbd>Esc<\/kbd>/)
})

test('the way out: Back in the sidebar, a close button in the tab', () => {
  assert.match(guideNavHtml('panel'), /<button class="back" type="button" data-action="back" title="Back \(Esc\)">/)
  assert.match(guideNavHtml('journal'), /data-action="guide" aria-label="Close the Guide"/)
})

test('the brief names every report field, kind and status, and keeps summary for when a prompt asks', () => {
  for (const field of Object.keys(TOOLS[0].inputSchema.properties)) assert.ok(AGENT_BRIEF.includes(`\`${field}\`:`), field)
  assert.ok(AGENT_BRIEF.includes(`one of ${KINDS.join(', ')}.`), 'every kind')
  assert.ok(AGENT_BRIEF.includes(`one of ${STATUSES.join(', ')}.`), 'every status')
  assert.match(AGENT_BRIEF, /call the `report` tool of the `umlando` MCP server once/)
  assert.match(AGENT_BRIEF, /Call `summary` only when a prompt asks/)
})

test('copy targets: the brief as written, and the URL the server reports', () => {
  const html = guideHtml(null, NONE)
  assert.match(html, /<button class="copy-btn" type="button" data-action="copy-brief" aria-label="Copy the instructions">/)
  const shown = [...html.matchAll(/<span class="gl(?: is-item)?">([^<]*)<\/span>/g)].map((m) => unesc(m[1]!))
  assert.equal(shown.join('\n'), AGENT_BRIEF.trimEnd().replace(/^$/gm, ' '), 'every line shows, as copied')
  assert.match(html, /data-action="copy-url" data-value="http:\/\/127\.0\.0\.1:41917\/mcp"/)
  assert.match(html, /class="server"[^]*Starting…/)

  const listening = guideHtml({ url: 'http://127.0.0.1:5000/mcp', listening: true, error: null }, { url: null, brief: 'ok' })
  assert.match(listening, /data-action="copy-url" data-value="http:\/\/127\.0\.0\.1:5000\/mcp"/)
  assert.match(listening, /class="server is-ok"/)
  assert.match(listening, /class="copy-btn is-copied" type="button" data-action="copy-brief"/)
  assert.match(listening, /class="copy-btn" type="button" data-action="copy-url"/, 'only the brief shows Copied')
  assert.match(guideHtml({ url: '', listening: false, error: 'Port 41917 is taken' }, { url: 'failed', brief: null }), /class="server is-error"[^]*Port 41917 is taken/)
})

test('no dev-only advice unless labelled, and no long words to push the narrow panel sideways', () => {
  const lines = [...AGENT_BRIEF.split('\n'), ...unesc(guideHtml(null, NONE)).split(/<[^>]+>/)]
  const dev = lines.filter((l) => /orca plugin|local\.umlando|dev load/.test(l))
  assert.ok(dev.every((l) => /development loads only/i.test(l)), dev.join('\n'))
  const words = [AGENT_BRIEF, ...GUIDE_SECTIONS.flatMap((s) => [s.lead ?? '', s.after ?? '', ...s.items, ...(s.keys ?? []).map((k) => k.text)])].join(' ').split(/\s+/)
  assert.deepEqual(words.filter((w) => w.length > 30), [])
})
