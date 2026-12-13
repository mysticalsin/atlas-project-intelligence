// DC-5 (swarm/deadcode): replay seeds under test/fixtures/swarm-seeds/ are read by committed tests, so .gitignore must not hide them.
// Before the fix, `test/fixtures/` was ignored as a whole: a plain `git add -A` left the seeds out and the replay tests failed on a clean
// checkout with a missing file. Other files under test/fixtures/ stay ignored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ignored = rel => spawnSync('git', ['check-ignore', '--no-index', '-q', rel], { cwd: EDGE }).status; // 0 ignored, 1 not ignored
const inRepo = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: EDGE }).status === 0;

test('swarm replay seeds are not git-ignored; other test fixtures still are', { skip: !inRepo && 'not a git checkout' }, () => {
  for (const rel of ['test/fixtures/swarm-seeds/deadcode/dead-exports-5974738.json', 'test/fixtures/swarm-seeds/any-hunter/new-seed.json']) {
    assert.equal(ignored(rel), 1, rel + ' is git-ignored, so a plain git add leaves it out');
  }
  assert.equal(ignored('test/fixtures/generated.json'), 0, 'other files under test/fixtures/ stay ignored');
});
