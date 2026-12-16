import { assert, test } from 'orca/testing'
import { newEntry } from './model'
import { metadata, organizeBrief, validateProposal } from './organize'

const entries = ['a', 'b', 'c', 'd'].map((id, i) => newEntry(id, i, {
  project: 'acme/web', repo: i === 3 ? 'acme/api' : 'acme/web', title: `Title ${id}`, branch: 'main',
  body: 'private notes', sessionId: 'private session', files: ['/private/file.ts', 'src/file2.ts', 'src/file3.ts', 'hidden.ts'],
  next: ['private next'], commits: [{ sha: '1234', subject: 'private commit' }]
}))

test('the preview and agent use the same minimal metadata with opaque numbers and basenames', () => {
  const rows = metadata(entries)
  assert.deepEqual(rows[0], { id: 1, title: 'Title a', project: 1, branch: 'main', files: ['file.ts', 'file2.ts', 'file3.ts'] })
  assert.equal(rows[3]!.project, 2)
  assert.ok(!/private|hidden|acme|src\//.test(organizeBrief(rows)))
  assert.ok(organizeBrief(rows).includes(JSON.stringify(rows)))
})

test('validation rejects the entire response for unknown, duplicated, cross-repository, malformed or oversized groups', () => {
  const ok = { title: 'Proposed login', ids: [1, 2] }
  assert.deepEqual(validateProposal([ok], entries), [{ title: 'Proposed login', ids: ['a', 'b'] }])
  assert.deepEqual(validateProposal([], entries), [])
  for (const bad of [null, {}, [null], [{ ...ok, title: ' ' }], [{ ...ok, title: 'x'.repeat(101) }], [ok, { ...ok, ids: [2, 3] }],
    ...[[1], [1, 1], [1, 4], [1, 5], [1, 2.1], [0, 1], ['1', 2]].map((ids) => [{ ...ok, ids }])]) {
    assert.throws(() => validateProposal(bad, entries), /Invalid grouping/)
  }
})
