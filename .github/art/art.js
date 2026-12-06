// Shared by the art pages, loaded last after demo/captures/marks.js. The hash names the theme, and on slide.html the slide: #dark, #light, #week-light.
// .shot[data-shot][data-crop]: a capture cropped and scaled to the element's CSS width. data-crop is "x y w h" in the capture's CSS pixels,
//   or "@mark t r b l": a mark's box grown by those pads (missing pads repeat, as in CSS); "@a..@b" takes the box around both marks.
// .callout[data-to="shotId:mark"]: a quiet label with a thin leader line to a point of a mark; data-at="ax ay dx dy" picks the point (0 0 top
//   left, default 0.5 0.5), nudged by dx, dy capture pixels; data-tone="blue|orange|purple" colours the stop it ends on. Shots may be
//   transformed: points are measured on the page.
const parts = location.hash.slice(1).split('-')
const theme = parts.includes('light') ? 'light' : 'dark'
const slide = parts.find((p) => p && p !== 'light' && p !== 'dark')
document.body.classList.add(theme)

// slide.html holds every slide; keep only the one asked for.
for (const s of document.querySelectorAll('[data-slide]')) if (s.dataset.slide !== slide) s.remove()
if (document.querySelector('[data-slides]') && !document.querySelector('[data-slide]')) throw new Error(`No slide "${slide}"`)

const TONES = { blue: '#5b8def', orange: '#f09a4a', purple: '#a07ee8' }

const capture = (shot) => {
  const cap = window.MARKS?.[`${shot}-${theme}`]
  if (!cap) throw new Error(`No capture ${shot}-${theme}; run make.sh without REUSE_CAPTURES`)
  return cap
}

const markBox = (cap, name, where) => {
  const box = cap.marks[name]
  if (!box) throw new Error(`${where}: the capture has no mark "${name}"`)
  return box
}

function cropOf(el, cap) {
  const spec = el.dataset.crop.trim().split(/\s+/)
  if (!spec[0].startsWith('@')) return spec.map(Number)
  const boxes = spec[0].split('..').map((m) => markBox(cap, m.slice(1), el.dataset.shot))
  const x = Math.min(...boxes.map((b) => b[0]))
  const y = Math.min(...boxes.map((b) => b[1]))
  const right = Math.max(...boxes.map((b) => b[0] + b[2]))
  const bottom = Math.max(...boxes.map((b) => b[1] + b[3]))
  const [t = 0, r = t, b = t, l = r] = spec.slice(1).map(Number)
  return [x - l, y - t, right - x + l + r, bottom - y + t + b]
}

for (const el of document.querySelectorAll('.shot[data-shot]')) {
  const cap = capture(el.dataset.shot)
  const [x, y, w, h] = cropOf(el, cap)
  const k = el.clientWidth / w
  if (!el.style.height) el.style.height = `${h * k}px`
  const img = document.createElement('img')
  img.src = `demo/captures/${el.dataset.shot}-${theme}.png`
  img.alt = ''
  Object.assign(img.style, { left: `${-x * k}px`, top: `${-y * k}px`, width: `${cap.size[0] * k}px` })
  el.prepend(img)
  el.crop = { x, y, k, cap }
}

/** A point of a mark inside a shot, on the page: a probe placed in the shot follows its transform. */
function pointOf(to, at) {
  const [id, name] = to.split(':')
  const el = document.getElementById(id)
  if (!el?.crop) throw new Error(`No shot #${id}`)
  const { x, y, k, cap } = el.crop
  const [mx, my, mw, mh] = markBox(cap, name, id)
  const [ax, ay, dx = 0, dy = 0] = at
  const probe = document.createElement('i')
  Object.assign(probe.style, { position: 'absolute', left: `${(mx + mw * ax + dx - x) * k}px`, top: `${(my + mh * ay + dy - y) * k}px`, width: '0', height: '0' })
  el.append(probe)
  const p = probe.getBoundingClientRect()
  probe.remove()
  return { x: p.left, y: p.top }
}

const NS = 'http://www.w3.org/2000/svg'
const svg = document.createElementNS(NS, 'svg')
svg.classList.add('leaders')
svg.setAttribute('viewBox', `0 0 ${innerWidth} ${innerHeight}`)
document.body.append(svg)
const draw = (tag, attrs) => {
  const node = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  svg.append(node)
}

for (const c of document.querySelectorAll('.callout[data-to]')) {
  const p = pointOf(c.dataset.to, (c.dataset.at ?? '0.5 0.5').split(' ').map(Number))
  const line = parseFloat(getComputedStyle(c).lineHeight)
  // data-level: the label moves to the point's height, so its line runs level.
  if ('level' in c.dataset) c.style.top = `${p.y - line / 2}px`
  const b = c.getBoundingClientRect()
  // The line leaves the label from the side facing the point, level with its first line.
  const mid = b.top + line / 2
  const gap = 14
  const start = p.x > b.right ? { x: b.right + gap, y: mid } : p.x < b.left ? { x: b.left - gap, y: mid } : { x: p.x, y: p.y > b.bottom ? b.bottom + gap : b.top - gap }
  const tone = TONES[c.dataset.tone ?? 'blue']
  draw('line', { class: 'leader', x1: start.x, y1: start.y, x2: p.x, y2: p.y })
  draw('circle', { class: 'halo', cx: p.x, cy: p.y, r: 11, fill: tone })
  draw('circle', { class: 'stop', cx: p.x, cy: p.y, r: 5.5, fill: tone })
  c.style.setProperty('--tone', tone)
}

// A .rail.spans runs through the stops of the .on-rail callouts, from the first to the last.
for (const rail of document.querySelectorAll('.rail.spans')) {
  const stops = [...document.querySelectorAll('.callout.on-rail')].map((c) => {
    const b = c.getBoundingClientRect()
    return { x: b.left, y: b.top + parseFloat(getComputedStyle(c).lineHeight) / 2 }
  })
  const top = Math.min(...stops.map((s) => s.y))
  Object.assign(rail.style, { left: `${stops[0].x + 6}px`, top: `${top - 30}px`, height: `${Math.max(...stops.map((s) => s.y)) - top + 60}px` })
}
