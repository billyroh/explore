import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ownedTemporaryName, removeOwnTemporaryDirectoriesSync, staleTemporaryDirectories, STALE_TEMPORARY_AGE_MS } from '../../dist/shared/owned-temporary.js';
import { pruneStaleReviewFiles } from '../../dist/ci/local-review.js';

async function temporary(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** The pid of a process that has ended. */
const endedPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

async function folder(root, name, ageMs = 0) {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'file'), 'x');
  const when = new Date(Date.now() - ageMs);
  await utimes(path, when, when);
  return path;
}

test('an owned temporary folder is named by its kind and the process that made it', () => {
  assert.deepEqual(ownedTemporaryName('explore-web-4242-AbC123'), { kind: 'explore-web', pid: 4242 });
  assert.deepEqual(ownedTemporaryName('expo-explore-browser-7-x1y2z3'), { kind: 'expo-explore-browser', pid: 7 });
  assert.deepEqual(ownedTemporaryName('expo-explore-review-AbC123'), { kind: 'expo-explore-review' }, 'named before the pid was');
  for (const name of ['explore-web-capture-AbC123', 'explore-web-test-AbC123', 'explore-web-4242-AbC12', 'my-explore-web-4242-AbC123', 'expo-explore-builds-AbC123']) {
    assert.equal(ownedTemporaryName(name), undefined, name);
  }
});

test('only the folders of ended processes, a day old, are stale', async t => {
  const root = await temporary(t, 'explore-owned-');
  const old = STALE_TEMPORARY_AGE_MS + 60_000;
  const ended = endedPid();
  const stale = [await folder(root, `explore-web-${ended}-aaaaaa`, old), await folder(root, `expo-explore-browser-${ended}-bbbbbb`, old),
    await folder(root, 'expo-explore-review-cccccc', old)];
  await folder(root, `explore-web-${ended}-dddddd`, 60_000);
  await folder(root, `explore-web-${process.pid}-eeeeee`, old);
  await folder(root, `explore-web-${process.ppid}-ffffff`, old);
  await folder(root, 'explore-web-capture-gggggg', old);
  await writeFile(join(root, `explore-web-${ended}-hhhhhh`), 'a file, not a folder');
  assert.deepEqual((await staleTemporaryDirectories({ root })).map(entry => entry.path).sort(), stale.sort());
});

test('a second Ctrl+C removes this process\'s own web folders at once, and nothing else', async t => {
  const root = await temporary(t, 'explore-owned-');
  const own = [await folder(root, `explore-web-${process.pid}-aaaaaa`), await folder(root, `expo-explore-browser-${process.pid}-bbbbbb`)];
  const kept = [`expo-explore-review-${process.pid}-cccccc`, `explore-web-${endedPid()}-dddddd`, 'explore-web-eeeeee'];
  for (const name of kept) await folder(root, name);
  assert.deepEqual(removeOwnTemporaryDirectoriesSync(['explore-web', 'expo-explore-browser'], root).sort(), own.sort());
  assert.deepEqual((await readdir(root)).sort(), kept.sort());
});

test('a later review removes a killed review\'s folder and its worktrees, not the user\'s own', async t => {
  const root = await temporary(t, 'explore-owned-');
  const repository = join(root, 'app');
  const git = (...args) => {
    const result = spawnSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  await mkdir(repository);
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  const temporaryRoot = join(root, 'tmp');
  await mkdir(temporaryRoot);
  const review = join(temporaryRoot, `expo-explore-review-${endedPid()}-aaaaaa`);
  await mkdir(review);
  git('worktree', 'add', '--detach', '--quiet', join(review, 'head'));
  // The user's own worktree, on a disk that is not mounted now: never Explore's to remove.
  git('worktree', 'add', '--detach', '--quiet', join(root, 'mine'));
  await rm(join(root, 'mine'), { recursive: true });
  // A review folder that is gone already leaves only its registration.
  const gone = join(temporaryRoot, `expo-explore-review-${endedPid()}-bbbbbb`);
  git('worktree', 'add', '--detach', '--quiet', join(gone, 'base'));
  await rm(gone, { recursive: true });
  const old = new Date(Date.now() - STALE_TEMPORARY_AGE_MS - 60_000);
  await utimes(review, old, old);
  assert.deepEqual(await pruneStaleReviewFiles(repository, { temporaryRoot }), [review]);
  assert.deepEqual(await readdir(temporaryRoot), []);
  const worktrees = git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
  assert.deepEqual(worktrees.map(path => path.replace(/^\/private/, '')), [repository, join(root, 'mine')].map(path => path.replace(/^\/private/, '')));
});
