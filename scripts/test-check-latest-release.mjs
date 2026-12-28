import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PACKAGES, expectedReleases, latestProblems, releaseOf } from './check-latest-release.mjs';

const ok = {
  name: '@sess.si/openclaw',
  expected: '0.1.0',
  tags: { latest: '0.1.0', next: '0.1.0-rc.5' },
  license: 'Apache-2.0',
  files: ['LICENSE', 'package.json'],
};

test('all four packages are checked', () => {
  assert.deepEqual(PACKAGES, ['@sess.si/sdk', '@sess.si/mcp', '@sess.si/openclaw', '@sess.si/create-agent']);
});

const TAGS = [
  'v0.9.0',
  'v0.12.1',
  'v0.1.0-rc.10',
  'mcp-v0.13.1',
  'mcp-v0.9.0',
  'openclaw-v0.4.1',
  'openclaw-v0.1.0-rc.5',
  'create-agent-v0.3.3',
  'claude-plugin',
  '',
];

test('each package is expected at the newest stable version of its own tag family', () => {
  assert.deepEqual(expectedReleases(TAGS), [
    { name: '@sess.si/sdk', expected: '0.12.1' },
    { name: '@sess.si/mcp', expected: '0.13.1' },
    { name: '@sess.si/openclaw', expected: '0.4.1' },
    { name: '@sess.si/create-agent', expected: '0.3.3' },
  ]);
});

test('named tags check only their packages', () => {
  assert.deepEqual(expectedReleases(TAGS, ['openclaw-v0.4.1', 'v0.9.0']), [
    { name: '@sess.si/openclaw', expected: '0.4.1' },
    { name: '@sess.si/sdk', expected: '0.9.0' },
  ]);
});

test('a bare version, a candidate, another tag, an unknown tag and a package with no tag are refused', () => {
  for (const named of ['0.12.1', 'v0.1.0-rc.10', 'claude-plugin', 'mcp-v9.9.9', 'git+https://example.com/x'])
    assert.throws(() => expectedReleases(TAGS, [named]), /is not a stable release tag/);
  assert.throws(
    () =>
      expectedReleases(
        TAGS.filter((t) => !t.startsWith('mcp-')),
        [],
      ),
    /@sess\.si\/mcp has no stable mcp-v\* tag/,
  );
  assert.equal(releaseOf('xv0.1.0'), undefined);
});

test('a stable latest with the license field and file passes', () => {
  assert.deepEqual(latestProblems(ok), []);
});

test('the 0.0.0-stage placeholder or a candidate on latest fails', () => {
  assert.equal(latestProblems({ ...ok, tags: { latest: '0.0.0-stage' } }).length, 1);
  assert.equal(latestProblems({ ...ok, tags: {} }).length, 1);
  assert.equal(latestProblems({ ...ok, expected: '0.1.0-rc.6', tags: { latest: '0.1.0-rc.6' } }).length, 1);
});

test('a missing or other license, or no LICENSE file, fails', () => {
  assert.equal(latestProblems({ ...ok, license: undefined }).length, 1);
  assert.equal(latestProblems({ ...ok, license: 'MIT' }).length, 1);
  assert.equal(latestProblems({ ...ok, files: ['package.json'] }).length, 1);
});
