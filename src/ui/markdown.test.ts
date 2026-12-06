import { assert, test } from 'orca/testing'
import { inline, plainText, renderMarkdown, shortUrl } from './markdown'

test('headings, lists, quotes, rules and paragraphs', () => {
  const html = renderMarkdown('## Title\ntext\nmore\n\n- a\n- b\n1. c\n> quote\n---')
  assert.match(html, /<p class="md-h md-h2">Title<\/p><p>text<br>more<\/p>/)
  assert.match(html, /<ul class="md-list"><li class="d0">a<\/li><li class="d0">b<\/li><\/ul><ol class="md-list"><li class="d0">c<\/li><\/ol>/)
  assert.match(html, /<blockquote>quote<\/blockquote><hr>/)
})

test('checklists read as ticked or open items, not controls', () => {
  const html = renderMarkdown('- [x] done\n- [ ] open')
  assert.match(html, /<li class="md-task d0 is-done"><span class="md-box" aria-hidden="true"><svg[^]*<\/span><span>done<\/span><\/li>/)
  assert.match(html, /<li class="md-task d0"><span class="md-box" aria-hidden="true"><\/span><span>open<\/span><\/li>/)
  assert.ok(!html.includes('<button'))
})

test('inline marks and links; only http(s) and mailto links, everything escaped', () => {
  assert.equal(inline('**b** *i* ~~s~~ `<x>`'), '<strong>b</strong> <em>i</em> <del>s</del> <code>&#60;x&#62;</code>')
  assert.match(inline('[docs](https://x.dev/a?b=1&c=2)'), /<a href="https:\/\/x.dev\/a\?b=1&#38;c=2" data-action="link"/)
  assert.ok(!inline('[x](javascript:alert(1))').includes('<a'))
  assert.ok(!renderMarkdown('<img src=x onerror=alert(1)>').includes('<img'))
  assert.equal(inline('snake_case_name and 2*3*4'), 'snake_case_name and 2*3*4')
  assert.equal(
    inline('See https://github.com/acme/web/pull/7, and _x_'),
    'See <a href="https://github.com/acme/web/pull/7" data-action="link" data-href="https://github.com/acme/web/pull/7" title="https://github.com/acme/web/pull/7">github.com/acme/web/pull/7</a>, and <em>x</em>'
  )
  assert.match(inline('https://x.dev/a_b_c'), /data-href="https:\/\/x.dev\/a_b_c"/, 'underscores in a URL are not emphasis')
  assert.equal(shortUrl('https://www.acme.dev/docs/'), 'acme.dev/docs')
})

test('tables with alignment, escaped cells and pipes', () => {
  const html = renderMarkdown('| Name | Size |\n|:-----|-----:|\n| <a> | 1 \\| 2 |\nafter')
  assert.match(html, /<div class="md-table"><table><thead><tr><th>Name<\/th><th class="right">Size<\/th><\/tr><\/thead>/)
  assert.match(html, /<tr><td>&#60;a&#62;<\/td><td class="right">1 \| 2<\/td><\/tr><\/tbody><\/table><\/div><p>after<\/p>/)
  assert.ok(!renderMarkdown('a | b\nplain').includes('<table'), 'a pipe alone is not a table')
})

test('code blocks are escaped; a fence nested in a list item stays in the list', () => {
  assert.equal(renderMarkdown('```ts\nconst a = "<b>"\n```'), '<pre><code>const a = &#34;&#60;b&#62;&#34;</code></pre>')
  const md = '1. Run it:\n   ```sh\n   npm test\n     --watch\n   ```\n2. Next'
  assert.equal(
    renderMarkdown(md),
    '<ol class="md-list"><li class="d0">Run it:</li><li class="md-nested"><pre><code>npm test\n  --watch</code></pre></li><li class="d0">Next</li></ol>'
  )
  assert.match(renderMarkdown('1. a\n\n2. b'), /<\/ol><ol class="md-list" start="2"><li class="d0">b/, 'a list split by a blank line keeps counting')
})

test('quotes join across lines; deep headings cap at h3; trailing hashes and ___ rules', () => {
  assert.equal(renderMarkdown('> one\n> two\n\n#### Deep ##\n___'), '<blockquote>one<br>two</blockquote><p class="md-h md-h3">Deep</p><hr>')
})

test('plain text for previews: marks, link targets, bullets, fences and table rules drop; words stay', () => {
  assert.equal(plainText('## Why\n- [x] **done** and *this*\n> quoted `code`\n\n```ts\nconst a = 1\n```\n| a | b |\n|---|---|\n---\n1. See [the PR](https://x.dev/7)'), 'Why done and this quoted code const a = 1 a b See the PR')
  assert.equal(plainText('snake_case_name and 2*3*4'), 'snake_case_name and 2*3*4')
  assert.equal(plainText(''), '')
})
