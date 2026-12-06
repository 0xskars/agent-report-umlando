import { assert, test } from 'orca/testing'
import { parseLog, parseStatus, repoName } from './git'

test('remote URLs name their repository', () => {
  assert.equal(repoName('https://github.com/acme/web.git'), 'acme/web')
  assert.equal(repoName('git@github.com:acme/api.git'), 'acme/api')
  assert.equal(repoName('ssh://git@gitlab.example.com:2222/group/sub/docs'), 'sub/docs')
  assert.equal(repoName('not a url'), null)
})

test('log and status output become commits and paths', () => {
  assert.deepEqual(parseLog('a1b2c3d\u001fFix login\nb2c3d4e\u001fAdd \u001f test\n'), [
    { sha: 'a1b2c3d', subject: 'Fix login' },
    { sha: 'b2c3d4e', subject: 'Add \u001f test' }
  ])
  assert.deepEqual(parseStatus(' M src/a.ts\n?? notes.md\nR  old.ts -> new.ts\n'), ['src/a.ts', 'notes.md', 'new.ts'])
})
