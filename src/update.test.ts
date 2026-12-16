import { assert, test } from 'orca/testing'
import { readFile } from 'node:fs/promises'
import { CATALOG_URL, checkLatest, compareSemVer, LATEST_API, parseCheck, parseSemVer, readRelease, releaseUrl, VERSION, verdict, type Fetcher } from './update'

const order = (a: string, b: string): number => compareSemVer(parseSemVer(a)!, parseSemVer(b)!)
const release = (tag: unknown, extra: Record<string, unknown> = {}) => ({ tag_name: tag, draft: false, prerelease: false, ...extra })
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** A fetcher that answers once with `answer` and records what it was asked. */
function fake(answer: (signal: AbortSignal) => Promise<Response>): Fetcher & { calls: { url: string; init: Parameters<Fetcher>[1] }[] } {
  const calls: { url: string; init: Parameters<Fetcher>[1] }[] = []
  return Object.assign((url: string, init: Parameters<Fetcher>[1]) => (calls.push({ url, init }), answer(init.signal)), { calls })
}

test('the version shown and sent to MCP clients is the shipped manifest’s', async () => {
  const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url).pathname, 'utf8')) as { version: string }
  assert.equal(VERSION, manifest.version)
  assert.ok(parseSemVer(VERSION), 'the manifest version is SemVer')
})

test('SemVer order follows the spec: numbers, then prereleases before their release, build metadata ignored', () => {
  assert.equal(order('0.2.0', '0.2.0'), 0)
  assert.equal(order('v0.2.0', '0.2.0'), 0)
  assert.equal(order('0.2.0', '0.10.0'), -1, 'numeric, not text')
  assert.equal(order('1.0.0', '0.99.99'), 1)
  assert.equal(order('0.3.0-beta.1', '0.3.0'), -1)
  assert.equal(order('0.3.0-beta.1', '0.2.0'), 1)
  const chain = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0']
  for (let i = 1; i < chain.length; i++) assert.equal(order(chain[i - 1]!, chain[i]!), -1, `${chain[i - 1]} < ${chain[i]}`)
  assert.equal(order('1.0.0+build.5', '1.0.0+build.9'), 0)
  assert.equal(parseSemVer('1.0.0-rc.9007199254740993'), null, 'do not round a prerelease identifier')
  for (const bad of ['', '1.0', '01.0.0', '1.0.0-', '1.0.0-01', 'v', 'latest', '1.0.0 ', '1.0.0.0', `1.0.${'9'.repeat(400)}`, '99999999999999999999.0.0']) assert.equal(parseSemVer(bad), null, bad)
})

test('only a stable, well-formed release counts', () => {
  assert.equal(readRelease(release('v0.3.0')), '0.3.0')
  assert.equal(readRelease(release('0.3.0+abc')), '0.3.0')
  assert.equal(readRelease(release('v0.4.0-rc.1')), null, 'a prerelease tag')
  assert.equal(readRelease(release('v0.4.0', { prerelease: true })), null, 'marked prerelease')
  assert.equal(readRelease(release('v0.4.0', { draft: true })), null, 'a draft')
  assert.equal(readRelease(release('nightly')), null)
  assert.equal(readRelease(release(3)), null)
  assert.equal(readRelease({ tag_name: 'v0.4.0' }), null, 'missing flags')
  assert.equal(readRelease(null), null)
  assert.equal(readRelease('v0.4.0'), null)
})

test('current, newer and ahead, including prerelease builds', () => {
  assert.equal(verdict('0.2.0', '0.2.0').state, 'current')
  assert.equal(verdict('0.2.0', '0.3.0').state, 'newer')
  assert.equal(verdict('0.2.0', '0.1.4').state, 'ahead')
  assert.equal(verdict('0.3.0-beta.1', '0.2.0').state, 'ahead')
  assert.equal(verdict('0.3.0-beta.1', '0.3.0').state, 'newer')
  assert.deepEqual(verdict('0.2.0', 'garbage'), { state: 'failed', current: '0.2.0', reason: 'unreadable', retryAt: null })
})

test('the check is one anonymous GET of this repository’s latest release, with no credentials', async () => {
  const fetcher = fake(async () => json(release(`v${VERSION}`)))
  assert.deepEqual(await checkLatest(fetcher), { state: 'current', current: VERSION, latest: VERSION })
  assert.equal(fetcher.calls.length, 1)
  const [{ url, init }] = fetcher.calls as [{ url: string; init: Parameters<Fetcher>[1] }]
  assert.equal(url, 'https://api.github.com/repos/0xskars/agent-report-umlando/releases/latest')
  assert.equal(url, LATEST_API)
  assert.equal(init.method, 'GET')
  assert.equal(init.redirect, 'error')
  assert.equal(init.credentials, 'omit')
  assert.deepEqual(Object.keys(init.headers).sort(), ['accept', 'user-agent', 'x-github-api-version'])
  assert.ok(!JSON.stringify(init.headers).includes(VERSION), 'the user agent does not report the version')
})

test('newer, older and prerelease answers', async () => {
  const [major, minor, patch] = VERSION.split('.').map(Number) as [number, number, number]
  const newer = `${major}.${minor + 1}.0`
  assert.deepEqual(await checkLatest(fake(async () => json(release(`v${newer}`)))), { state: 'newer', current: VERSION, latest: newer })
  const older = patch > 0 ? `${major}.${minor}.${patch - 1}` : minor > 0 ? `${major}.${minor - 1}.9` : '0.0.0'
  assert.equal((await checkLatest(fake(async () => json(release(`v${older}`))))).state, 'ahead')
  assert.deepEqual(await checkLatest(fake(async () => json(release(`v${newer}-rc.1`, { prerelease: true })))), { state: 'failed', current: VERSION, reason: 'unreadable', retryAt: null })
})

test('failures say why: malformed, missing, offline, timeout, rate limit, server error, oversized', async () => {
  const reason = async (fetcher: Fetcher, timeoutMs?: number): Promise<string> => {
    const check = await checkLatest(fetcher, timeoutMs, () => 1_000_000)
    return check.state === 'failed' ? `${check.reason}${check.retryAt ? `@${check.retryAt}` : ''}` : check.state
  }
  assert.equal(await reason(fake(async () => new Response('<html>not json</html>', { status: 200 }))), 'unreadable')
  assert.equal(await reason(fake(async () => json({ message: 'hello' }))), 'unreadable')
  assert.equal(await reason(fake(async () => json({ message: 'Not Found' }, 404))), 'no-release')
  assert.equal(await reason(fake(async () => Promise.reject(new TypeError('fetch failed')))), 'offline')
  const hang = fake((signal) => new Promise((_ok, fail) => signal.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError')))))
  assert.equal(await reason(hang, 20), 'timeout')
  assert.equal(await reason(fake(async () => json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800' }))), 'rate-limited@1800000')
  assert.equal(await reason(fake(async () => json({}, 429, { 'retry-after': '60' }))), 'rate-limited@1060000')
  assert.equal(await reason(fake(async () => json({}, 403, { 'x-ratelimit-remaining': '0' }))), 'rate-limited')
  assert.equal(await reason(fake(async () => json({}, 403))), 'unavailable', 'a 403 that is not the rate limit')
  assert.equal(await reason(fake(async () => json({}, 502))), 'unavailable')
  assert.equal(await reason(fake(async () => new Response('x'.repeat((1 << 20) + 1)))), 'unreadable')
  assert.equal(await reason(fake(async () => json(release('v9.9.9', { body: '界'.repeat(350_000) })))), 'unreadable', 'the limit is bytes, not characters')
  assert.equal(await reason(fake(async () => json(release('v9.9.9'), 200, { 'content-length': String(5 << 20) }))), 'unreadable')
})

test('the panel reads the worker’s answer, and treats anything else as a failure', () => {
  assert.deepEqual(parseCheck({ state: 'newer', current: VERSION, latest: '9.0.0' }), { state: 'newer', current: VERSION, latest: '9.0.0' })
  assert.deepEqual(parseCheck({ state: 'failed', current: VERSION, reason: 'rate-limited', retryAt: 5 }), { state: 'failed', current: VERSION, reason: 'rate-limited', retryAt: 5 })
  assert.deepEqual(parseCheck({ state: 'newer', latest: '<b>' }), { state: 'failed', current: VERSION, reason: 'unavailable', retryAt: null })
  assert.deepEqual(parseCheck(null), { state: 'failed', current: VERSION, reason: 'unavailable', retryAt: null })
  assert.equal(parseCheck({ state: 'newer', current: VERSION, latest: '9.0.0-rc.1' }).state, 'failed', 'never offer a prerelease')
  assert.equal(parseCheck({ state: 'newer', current: '0.0.1', latest: VERSION }).state, 'failed', 'a stale worker cannot offer the version shown as installed')
})

test('links are fixed: the catalog page, and a release page built from a checked version', () => {
  assert.equal(CATALOG_URL, 'https://orca.dev/plugins/0xskars/agent-report-umlando')
  assert.equal(releaseUrl('0.3.0'), 'https://github.com/0xskars/agent-report-umlando/releases/tag/v0.3.0')
})
