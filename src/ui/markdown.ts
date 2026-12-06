// A small, safe markdown renderer: text is escaped first; links allow only http(s) and mailto.
import { esc } from './html'

const LINK = /\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(https?:\/\/[^\s<]+)/g

/** A link's short name: host and path, without the scheme, `www.` or a trailing slash. */
export const shortUrl = (url: string): string =>
  url
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/$/, '')

export function inline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`
      // Set links aside so `_` or `*` in a URL is not read as emphasis.
      const anchors: string[] = []
      const keep = (html: string): string => `\u0000${anchors.push(html) - 1}\u0000`
      return esc(part)
        .replace(LINK, (_match, label: string | undefined, href: string | undefined, bare: string | undefined) => {
          if (label && href) return keep(`<a href="${href}" data-action="link" data-href="${href}">${label}</a>`)
          const url = (bare ?? '').replace(/[.,;:!?)\]]+$/, '')
          const tail = (bare ?? '').slice(url.length)
          return keep(`<a href="${url}" data-action="link" data-href="${url}" title="${url}">${shortUrl(url)}</a>`) + tail
        })
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>')
        .replace(/(^|[^_\w])_([^_\s][^_]*)_(?!\w)/g, '$1<em>$2</em>')
        .replace(/~~([^~]+)~~/g, '<del>$1</del>')
        .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => anchors[Number(index)])
    })
    .join('')
}

const depth = (indent: string): number => Math.min(3, Math.floor(indent.replace(/\t/g, '  ').length / 2))

const CHECK_ICON = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 6.3 5 8.6l4.4-5"/></svg>'

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'))

/** Read-only markdown: headings, lists and checklists, quotes, rules, code, tables. */
export function renderMarkdown(markdown: string): string {
  const out: string[] = []
  const lines = markdown.split('\n')
  let list: 'ul' | 'ol' | null = null
  let paragraph: string[] = []
  let quote: string[] = []
  let fence: { lines: string[]; indent: number; nested: boolean } | null = null
  let table: { aligns: string[]; rows: string[] } | null = null

  const closeParagraph = (): void => {
    if (paragraph.length) out.push(`<p>${paragraph.join('<br>')}</p>`)
    paragraph = []
  }
  const closeQuote = (): void => {
    if (quote.length) out.push(`<blockquote>${quote.join('<br>')}</blockquote>`)
    quote = []
  }
  const closeList = (): void => {
    if (list) out.push(`</${list}>`)
    list = null
  }
  const closeTable = (): void => {
    if (table) out.push(`<div class="md-table"><table>${table.rows.join('')}</tbody></table></div>`)
    table = null
  }
  const closeBlocks = (): void => {
    closeParagraph()
    closeQuote()
    closeList()
    closeTable()
  }
  const openList = (kind: 'ul' | 'ol', start = 1): void => {
    closeParagraph()
    closeQuote()
    if (list === kind) return
    closeList()
    out.push(`<${kind} class="md-list"${start !== 1 ? ` start="${start}"` : ''}>`)
    list = kind
  }
  const row = (line: string, tag: 'th' | 'td', aligns: string[]): string =>
    `<tr>${cells(line)
      .map((c, k) => `<${tag}${aligns[k] ? ` class="${aligns[k]}"` : ''}>${inline(c)}</${tag}>`)
      .join('')}</tr>`
  const fenced = (block: { lines: string[]; nested: boolean }): string => {
    const pre = `<pre><code>${esc(block.lines.join('\n'))}</code></pre>`
    return block.nested ? `<li class="md-nested">${pre}</li>` : pre
  }

  let skip = -1
  lines.forEach((line, i) => {
    if (i === skip) return
    if (fence) {
      if (/^\s*```/.test(line)) {
        out.push(fenced(fence))
        fence = null
      } else {
        const { indent } = fence
        fence.lines.push(line.replace(/^[ \t]+/, (ws) => ws.slice(indent)))
      }
      return
    }
    const open = /^([ \t]*)```/.exec(line)
    if (open) {
      // An indented fence right under a list item stays in the list; its lines drop the item's indentation, up to the opener's.
      const nested = list !== null && open[1].length > 0
      if (!nested) closeBlocks()
      fence = { lines: [], indent: open[1].length, nested }
      return
    }
    if (table) {
      if (line.includes('|') && line.trim()) {
        table.rows.push(row(line, 'td', table.aligns))
        return
      }
      closeTable()
    }
    if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      closeBlocks()
      const aligns = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''))
      table = { aligns, rows: [`<thead>${row(line, 'th', aligns)}</thead><tbody>`] }
      skip = i + 1
      return
    }
    const task = /^(\s*)[-*+]\s+\[( |x|X)\]\s?(.*)$/.exec(line)
    if (task) {
      openList('ul')
      const done = task[2] !== ' '
      out.push(`<li class="md-task d${depth(task[1])}${done ? ' is-done' : ''}"><span class="md-box" aria-hidden="true">${done ? CHECK_ICON : ''}</span><span>${inline(task[3])}</span></li>`)
      return
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line)
    if (bullet) {
      openList('ul')
      out.push(`<li class="d${depth(bullet[1])}">${inline(bullet[2])}</li>`)
      return
    }
    const ordered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line)
    if (ordered) {
      openList('ol', Number(ordered[2]))
      out.push(`<li class="d${depth(ordered[1])}">${inline(ordered[3])}</li>`)
      return
    }
    closeList()
    const quoted = /^\s*>\s?(.*)$/.exec(line)
    if (quoted) {
      closeParagraph()
      quote.push(inline(quoted[1]))
      return
    }
    closeQuote()
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      closeParagraph()
      out.push(`<p class="md-h md-h${Math.min(3, heading[1].length)}">${inline(heading[2].replace(/\s+#+\s*$/, ''))}</p>`)
      return
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      closeParagraph()
      out.push('<hr>')
      return
    }
    if (!line.trim()) {
      closeParagraph()
      return
    }
    paragraph.push(inline(line))
  })
  if (fence) out.push(fenced(fence))
  closeBlocks()
  return out.join('')
}

/** Markdown as one line of plain text, for previews: fences, rules and table rules go; heading, quote and list marks, link targets and inline marks drop. */
export function plainText(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => !/^\s*(```|~~~)/.test(line) && !TABLE_RULE.test(line) && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(line))
    .map((line) => line.replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/, '').replace(/\|/g, ' '))
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|~~)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])(\*|__?)([^*_\s][^*_]*?)\2(?=[\s).,!?:;]|$)/g, '$1$3')
    .replace(/\s+/g, ' ')
    .trim()
}
