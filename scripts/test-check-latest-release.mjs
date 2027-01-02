import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PACKAGES,
  checkReleases,
  expectedReleases,
  instructionsIn,
  isForReaders,
  latestProblems,
  originTags,
  plannedCandidate,
  registryReader,
  releaseOf,
  releaseRecords,
  repositoryInstructions,
} from './check-latest-release.mjs';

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

/** A git whose local tags lag its origin: only `ls-remote` lists mcp-v0.13.1. */
const lagging = (args) => {
  const names = TAGS.filter((t) => t);
  if (args[0] !== 'ls-remote') return names.filter((t) => t !== 'mcp-v0.13.1').join('\n');
  assert.deepEqual(args, ['ls-remote', '--tags', 'origin']);
  const sha = 'a'.repeat(40);
  // Annotated tags, each with its second, peeled line.
  return names.map((t) => `${sha}\trefs/tags/${t}\n${sha}\trefs/tags/${t}^{}\n`).join('');
};

test('the versions come from the origin when the local tags are behind it', () => {
  const tags = originTags(lagging);
  assert.deepEqual(
    tags,
    TAGS.filter((t) => t),
  );
  assert.equal(expectedReleases(tags).find((r) => r.name === '@sess.si/mcp').expected, '0.13.1');
  assert.deepEqual(expectedReleases(tags, ['mcp-v0.13.1']), [{ name: '@sess.si/mcp', expected: '0.13.1' }]);
  // The same local list alone would have expected the older release.
  const local = lagging(['tag', '--list']).split('\n');
  assert.equal(expectedReleases(local).find((r) => r.name === '@sess.si/mcp').expected, '0.9.0');
});

test('an origin that cannot be read is refused, with no other source and without its URL', () => {
  const calls = [];
  assert.throws(
    () =>
      originTags((args) => {
        calls.push(args[0]);
        throw new Error('fatal: could not read from https://user:hidden@example.com/x.git');
      }),
    (error) =>
      /could not be read from origin .* nothing was checked/.test(error.message) &&
      !error.message.includes('example.com'),
  );
  assert.deepEqual(calls, ['ls-remote']);
  // An origin that answers with no tags names no version either.
  assert.throws(() => expectedReleases(originTags(() => '')), /has no stable v\* tag on origin/);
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

/**
 * The registry as read on 2027-01-02, shortened: dist-tags, versions, and the messages and
 * dependencies of the versions that have them. Every `next` is behind its `latest`.
 */
const OLD = 'This version is no longer supported. Use @sess.si/sdk 0.8.0 or later.';
const registry = () => ({
  '@sess.si/sdk': {
    tags: { latest: '0.12.1', next: '0.1.0-rc.10' },
    versions: ['0.0.0-stage', '0.1.0-rc.10', '0.7.0', '0.9.0', '0.10.0', '0.12.0', '0.12.1'],
    deprecated: { '0.1.0-rc.10': OLD, '0.7.0': OLD },
  },
  '@sess.si/mcp': {
    tags: { latest: '0.13.1', next: '0.1.0-rc.4' },
    versions: ['0.1.0-rc.4', '0.13.0', '0.13.1'],
    deprecated: {},
    dependencies: { '0.13.1': { '@sess.si/sdk': '0.12.1', '@modelcontextprotocol/server': '2.4.0' } },
  },
  '@sess.si/openclaw': {
    tags: { latest: '0.4.1', next: '0.1.0-rc.5' },
    versions: ['0.1.0-rc.5', '0.4.1'],
    deprecated: {},
    dependencies: { '0.4.1': { '@sess.si/sdk': '0.10.0' } },
  },
  '@sess.si/create-agent': {
    tags: { latest: '0.3.3', next: '0.1.0-rc.6' },
    versions: ['0.1.0-rc.6', '0.3.3'],
    deprecated: {},
  },
});

/** An npm that answers from a fixture and refuses every command but the two that read. */
const npmOf = (packages) => (args) => {
  const [command, spec, field] = args;
  assert.ok(command === 'view' || (command === 'pack' && args.includes('--dry-run')), args.join(' '));
  const [, name, version] = /^(@[^@]+)(?:@(.+))?$/.exec(spec);
  const facts = packages[name];
  if (version) assert.ok(facts.versions.includes(version), `${spec} is asked for and not published`);
  if (command === 'pack') return JSON.stringify([{ files: [{ path: 'LICENSE' }] }]);
  const value = {
    'dist-tags': facts.tags,
    versions: facts.versions,
    license: 'Apache-2.0',
    deprecated: facts.deprecated[version],
    dependencies: facts.dependencies?.[version],
  }[field];
  return value === undefined ? '' : JSON.stringify(value);
};

/** The published initializer's template, which pins an older SDK than the repository's. */
const template = (spec, path) => {
  assert.deepEqual([spec, path], ['@sess.si/create-agent@0.3.3', 'template/package.json']);
  return '{"dependencies":{"@sess.si/sdk":"0.9.0"}}';
};

const RECORDS = [
  { file: 'sdk.json', name: '@sess.si/sdk', version: '0.12.1' },
  { file: 'mcp.json', name: '@sess.si/mcp', version: '0.13.1' },
  { file: 'openclaw.json', name: '@sess.si/openclaw', version: '0.4.1' },
  { file: 'README.md', name: '@sess.si/create-agent', version: '0.3.3' },
];

/** The whole check on the fixture, after `change` has altered it. */
const check = ({ change = () => {}, tags = TAGS, ...input } = {}) => {
  const packages = registry();
  change(packages);
  const reader = registryReader(npmOf(packages), template);
  return checkReleases({ tags, reader, instructions: [], records: RECORDS, prepared: '0.14.0', ...input });
};
const sdk = (version, file = 'README.md') => ({ file, name: '@sess.si/sdk', version });
const SDK_NEXT = '@sess.si/sdk: stale next: 0.1.0-rc.10, behind the release 0.12.1, and deprecated';

test('with no candidate planned, a next left behind is said for each package and fails nothing', () => {
  const { releases, problems, notices } = check();
  assert.equal(releases.length, 4);
  assert.deepEqual(problems, []);
  assert.deepEqual(notices, [
    SDK_NEXT,
    '@sess.si/mcp: stale next: 0.1.0-rc.4, behind the release 0.13.1',
    '@sess.si/openclaw: stale next: 0.1.0-rc.5, behind the release 0.4.1',
    '@sess.si/create-agent: stale next: 0.1.0-rc.6, behind the release 0.3.3',
  ]);
});

test('a stale latest fails: the release is on npm and latest still shows the one before', () => {
  const { problems } = check({ change: (r) => (r['@sess.si/sdk'].tags.latest = '0.12.0') });
  assert.deepEqual(problems, ['@sess.si/sdk: latest is 0.12.0, an older version, expected 0.12.1']);
});

test('a tagged release that is not on npm fails, with no license or tarball read for it', () => {
  const { problems } = check({ tags: [...TAGS, 'v0.13.0'] });
  assert.deepEqual(problems, [
    '@sess.si/sdk: latest is 0.12.1, an older version, expected 0.13.0',
    '@sess.si/sdk@0.13.0 is not among the versions on npm',
  ]);
});

test('a dist-tag on a version the registry does not list fails, also with no instruction that pins it', () => {
  const missing = '@sess.si/sdk@0.12.1 is not among the versions on npm';
  const facts = { name: '@sess.si/sdk', expected: '0.12.1', tags: { latest: '0.12.1' }, files: [] };
  assert.deepEqual(latestProblems({ ...facts, published: false }), [missing]);
  const drop = (version) => (r) => {
    r['@sess.si/sdk'].versions = r['@sess.si/sdk'].versions.filter((v) => v !== version);
  };
  // The connector installs 0.12.1 too; the SDK's own release is enough to find it.
  assert.deepEqual(check({ named: ['v0.12.1'], instructions: [], change: drop('0.12.1') }).problems, [
    missing,
  ]);
  assert.deepEqual(check({ named: ['v0.12.1'], instructions: [], change: drop('0.1.0-rc.10') }).problems, [
    '@sess.si/sdk: next is 0.1.0-rc.10, which is not among the versions on npm',
  ]);
});

test('a deprecated latest fails, with its message', () => {
  const { problems } = check({
    change: (r) => (r['@sess.si/mcp'].deprecated['0.13.1'] = 'Use a later version.'),
  });
  assert.deepEqual(problems, ['@sess.si/mcp: latest is 0.13.1, which is deprecated: "Use a later version."']);
});

test('an accidental promotion fails: a candidate, or a version past the intended one, on latest', () => {
  const promote = (version) => (r) => {
    r['@sess.si/sdk'].versions.push(version);
    r['@sess.si/sdk'].tags.latest = version;
  };
  assert.deepEqual(check({ change: promote('0.13.0-rc.1') }).problems, [
    '@sess.si/sdk: latest is 0.13.0-rc.1, a prerelease, expected 0.12.1',
  ]);
  assert.deepEqual(check({ change: promote('0.13.0') }).problems, [
    '@sess.si/sdk: latest is 0.13.0, a newer version, expected 0.12.1',
  ]);
});

const PLANNED = [...TAGS, 'v0.13.0-rc.2', 'v0.13.0-rc.10'];
const candidate = (next, more = () => {}) => ({
  tags: PLANNED,
  change: (r) => {
    r['@sess.si/sdk'].versions.push('0.13.0-rc.2', '0.13.0-rc.10');
    r['@sess.si/sdk'].tags.next = next;
    more(r['@sess.si/sdk']);
  },
});

test('the planned candidate on next passes, beside an unchanged latest', () => {
  const { problems, notices } = check(candidate('0.13.0-rc.10'));
  assert.deepEqual(problems, []);
  assert.ok(!notices.some((n) => n.startsWith('@sess.si/sdk')));
});

test('with a candidate planned and on npm, any other next fails, and so does a deprecated candidate', () => {
  const expected = 'expected the planned candidate 0.13.0-rc.10';
  assert.deepEqual(check(candidate('0.13.0-rc.2')).problems, [
    `@sess.si/sdk: next is 0.13.0-rc.2, ${expected}`,
  ]);
  assert.deepEqual(check(candidate('0.1.0-rc.10')).problems, [
    `@sess.si/sdk: next is 0.1.0-rc.10, ${expected}`,
  ]);
  assert.deepEqual(check(candidate(undefined)).problems, [`@sess.si/sdk: next is missing, ${expected}`]);
  assert.deepEqual(
    check(candidate('0.13.0-rc.10', (s) => (s.deprecated['0.13.0-rc.10'] = 'Broken.'))).problems,
    ['@sess.si/sdk: next is 0.13.0-rc.10, which is deprecated: "Broken."'],
  );
});

test('a planned candidate not on npm yet is said; its stable version ends the plan', () => {
  const waiting = check({ tags: PLANNED });
  assert.deepEqual(waiting.problems, []);
  assert.deepEqual(waiting.notices.slice(0, 2), [
    '@sess.si/sdk: the planned candidate 0.13.0-rc.10 is not on npm yet',
    SDK_NEXT,
  ]);
  assert.equal(plannedCandidate(PLANNED, '@sess.si/sdk', '0.12.1'), '0.13.0-rc.10');
  assert.equal(plannedCandidate(PLANNED, '@sess.si/sdk', '0.13.0'), undefined);
  assert.equal(plannedCandidate(PLANNED, '@sess.si/mcp', '0.13.1'), undefined);
});

test('a next above the release that no tag plans fails; a next on the release, or none, is fine', () => {
  const next = (version) =>
    check({
      change: (r) => {
        r['@sess.si/sdk'].versions.push('0.14.0-rc.1');
        r['@sess.si/sdk'].tags.next = version;
      },
    });
  assert.deepEqual(next('0.14.0-rc.1').problems, [
    '@sess.si/sdk: next is 0.14.0-rc.1, above the release 0.12.1, and it is not the planned candidate',
  ]);
  for (const version of ['0.12.1', undefined]) {
    assert.deepEqual(next(version).problems, []);
    assert.ok(!next(version).notices.some((n) => n.startsWith('@sess.si/sdk')));
  }
});

test('a candidate named on its own release is checked on next, with latest still on the newest stable', () => {
  const named = ['v0.13.0-rc.10'];
  const good = check({ ...candidate('0.13.0-rc.10'), named });
  assert.deepEqual(good.releases, [{ name: '@sess.si/sdk', expected: '0.12.1', candidate: '0.13.0-rc.10' }]);
  assert.deepEqual([good.problems, good.notices], [[], []]);
  // The candidate took latest as well as next.
  assert.deepEqual(
    check({ ...candidate('0.13.0-rc.10', (s) => (s.tags.latest = '0.13.0-rc.10')), named }).problems,
    ['@sess.si/sdk: latest is 0.13.0-rc.10, a prerelease, expected 0.12.1'],
  );
  // It was published without next, and it was not published at all.
  assert.deepEqual(check({ ...candidate('0.1.0-rc.10'), named }).problems, [
    '@sess.si/sdk: next is 0.1.0-rc.10, expected the planned candidate 0.13.0-rc.10',
  ]);
  assert.deepEqual(check({ tags: PLANNED, named }).problems, [
    '@sess.si/sdk@0.13.0-rc.10 is not among the versions on npm',
  ]);
  // Once its stable version is tagged, it is no release to read back.
  assert.throws(
    () => check({ tags: [...PLANNED, 'v0.13.0'], named }),
    /is not a stable release tag .*, nor a candidate above the newest one/,
  );
});

test('a next moved back behind a newer candidate fails, also when the run names the older tag', () => {
  const named = ['v0.13.0-rc.2'];
  const older = '@sess.si/sdk: the tag names 0.13.0-rc.2, and the newest candidate on npm is 0.13.0-rc.10';
  const moved = '@sess.si/sdk: next is 0.13.0-rc.2, expected the planned candidate 0.13.0-rc.10';
  assert.deepEqual(check({ ...candidate('0.13.0-rc.2'), named }).problems, [older, moved]);
  assert.deepEqual(check({ ...candidate('0.13.0-rc.10'), named }).problems, [older]);
  // While the newer one is only tagged, the older one is what next shows, with a tag named or not.
  const change = (r) => {
    r['@sess.si/sdk'].versions.push('0.13.0-rc.2');
    r['@sess.si/sdk'].tags.next = '0.13.0-rc.2';
  };
  for (const only of [named, []]) {
    const { problems, notices } = check({ tags: PLANNED, change, named: only });
    assert.deepEqual(problems, []);
    assert.equal(notices[0], '@sess.si/sdk: the planned candidate 0.13.0-rc.10 is not on npm yet');
  }
});

test('a latest moved back behind a newer release fails, also when the run names the older tag', () => {
  const tags = [...TAGS, 'v0.12.0'];
  const back = (r) => (r['@sess.si/sdk'].tags.latest = '0.12.0');
  const older = '@sess.si/sdk: the tag names 0.12.0, and the newest stable release is 0.12.1';
  assert.deepEqual(check({ tags, change: back, named: ['v0.12.0'] }).problems, [
    older,
    '@sess.si/sdk: latest is 0.12.0, an older version, expected 0.12.1',
  ]);
  assert.deepEqual(check({ tags, named: ['v0.12.0'] }).problems, [older]);
});

test('a stable release that installs our candidate is a broken stable install, in the starter too', () => {
  const pinned = '0.13.0-rc.10';
  const packages = registry();
  candidate(pinned).change(packages);
  packages['@sess.si/openclaw'].dependencies['0.4.1'] = { '@sess.si/sdk': pinned };
  const starter = () => JSON.stringify({ dependencies: { '@sess.si/sdk': pinned } });
  const reader = registryReader(npmOf(packages), starter);
  const input = { tags: PLANNED, reader, instructions: [], records: RECORDS };
  const broken = (latest) =>
    `broken stable install: ${latest} installs @sess.si/sdk@${pinned}, which is a prerelease`;
  assert.deepEqual(checkReleases({ ...input, named: ['openclaw-v0.4.1'] }).problems, [
    broken('@sess.si/openclaw@latest (0.4.1)'),
  ]);
  assert.deepEqual(checkReleases({ ...input, named: ['create-agent-v0.3.3'] }).problems, [
    broken('@sess.si/create-agent@latest (0.3.3)'),
  ]);
});

test('a latest that installs a deprecated or unpublished version of ours is a broken stable install', () => {
  const warned = check({
    change: (r) => {
      r['@sess.si/sdk'].deprecated['0.9.0'] = 'Update.';
      r['@sess.si/sdk'].deprecated['0.10.0'] = 'Update.';
    },
  });
  assert.deepEqual(warned.problems, [
    'broken stable install: @sess.si/openclaw@latest (0.4.1) installs @sess.si/sdk@0.10.0, which is deprecated',
    'broken stable install: @sess.si/create-agent@latest (0.3.3) installs @sess.si/sdk@0.9.0, which is deprecated',
  ]);
  assert.deepEqual(
    check({
      change: (r) => (r['@sess.si/openclaw'].dependencies['0.4.1'] = { '@sess.si/sdk': '0.99.0' }),
    }).problems,
    [
      'broken stable install: @sess.si/openclaw@latest (0.4.1) installs @sess.si/sdk@0.99.0, which is not a published version',
    ],
  );
});

test('an install instruction on an unpublished, deprecated or prerelease version fails', () => {
  const { problems } = check({
    instructions: [sdk('0.13.0'), sdk('0.7.0'), sdk('next'), sdk('^0.12.1'), sdk('0.12.1'), sdk('latest')],
  });
  assert.deepEqual(problems, [
    'broken stable install: README.md: @sess.si/sdk@0.13.0 is not a published version',
    `broken stable install: README.md: @sess.si/sdk@0.7.0 is deprecated: "${OLD}"`,
    'broken stable install: README.md: @sess.si/sdk@next (0.1.0-rc.10) is a prerelease',
    'broken stable install: README.md: @sess.si/sdk@^0.12.1 is not a published version',
  ]);
  const unknown = { file: 'README.md', name: '@sess.si/sess', version: 'latest' };
  assert.deepEqual(check({ instructions: [unknown] }).problems, [
    'broken stable install: README.md: @sess.si/sess is not one of the published packages',
  ]);
});

test('an install instruction on an older version that is not deprecated is said, not failed', () => {
  const { problems, notices } = check({ instructions: [sdk('0.12.0')] });
  assert.deepEqual(problems, []);
  assert.equal(notices.at(-1), 'README.md: @sess.si/sdk@0.12.0 is supported, and older than latest, 0.12.1');
});

test('only the generated listings may name the prepared connector, and only that version', () => {
  const mcp = (file, version = '0.14.0') => ({ file, name: '@sess.si/mcp', version });
  const { problems, notices } = check({
    instructions: [
      mcp('adapters/mcp/server.json'),
      mcp('adapters/mcp/README.md'),
      mcp('adapters/mcp/listings/cursor-install.json', '0.15.0'),
    ],
  });
  assert.deepEqual(problems, [
    'broken stable install: adapters/mcp/README.md: @sess.si/mcp@0.14.0 is not a published version',
    'broken stable install: adapters/mcp/listings/cursor-install.json: @sess.si/mcp@0.15.0 is not a published version',
  ]);
  assert.match(notices.at(-1), /^adapters\/mcp\/server\.json: .* is prepared and not released/);
});

test('a release record behind its tag is said; one above every tag, or with no version, fails', () => {
  const record = (version) => check({ records: [{ ...RECORDS[0], version }] });
  assert.deepEqual(record('0.12.0').problems, []);
  assert.match(record('0.12.0').notices.at(-1), /^sdk\.json records @sess\.si\/sdk 0\.12\.0 as published/);
  assert.equal(record('0.13.0').problems.length, 1);
  assert.equal(record(undefined).problems.length, 1);
});

test('a named tag checks only its package: its tags, its record and its instructions', () => {
  const { problems, notices } = check({
    named: ['mcp-v0.13.1'],
    change: (r) => (r['@sess.si/sdk'].tags.latest = '0.12.0'),
    instructions: [sdk('0.13.0')],
  });
  assert.deepEqual(problems, []);
  assert.equal(notices.length, 1);
});

test('a registry that cannot be read is refused, never read as a missing or supported version', () => {
  const answer = npmOf(registry());
  for (const field of ['dist-tags', 'versions', 'deprecated', 'license', 'dependencies', '--dry-run']) {
    const reader = registryReader((args) => {
      if (args.includes(field)) throw new Error('ETIMEDOUT');
      return answer(args);
    }, template);
    assert.throws(
      () => checkReleases({ tags: TAGS, reader, instructions: [], records: RECORDS }),
      /registry could not be read .* nothing was checked/,
      field,
    );
  }
  const noTemplate = registryReader(answer, () => {
    throw new Error('ETIMEDOUT');
  });
  assert.throws(
    () => checkReleases({ tags: TAGS, reader: noTemplate, instructions: [], records: RECORDS }),
    /the template of @sess\.si\/create-agent@0\.3\.3\), so nothing was checked/,
  );
});

test('instructions are read from commands, client configurations, manifests and server.json', () => {
  const read = (file, text) => instructionsIn(file, text).map((i) => `${i.name}@${i.version}`);
  assert.deepEqual(
    read(
      'README.md',
      [
        'npm create @sess.si/agent@latest my-agent',
        'npm install --save-exact @sess.si/sdk@0.12.1',
        'openclaw plugins install npm:@sess.si/openclaw@0.4.1 --no-enable',
        'Run `npx @sess.si/sdk verify <file>`, or `npx -y @sess.si/mcp@0.13.1`.',
        '"args": ["-y", "@sess.si/mcp@0.13.0"],',
        'It replaced `@sess.si/sdk@0.7.0`, and `npx -y @sess.si/mcp@<version>` is a placeholder.',
      ].join('\n'),
    ).sort(),
    [
      '@sess.si/create-agent@latest',
      '@sess.si/mcp@0.13.0',
      '@sess.si/mcp@0.13.1',
      '@sess.si/openclaw@0.4.1',
      '@sess.si/sdk@0.12.1',
      '@sess.si/sdk@latest',
    ],
  );
  assert.deepEqual(
    read('create-agent/template/package.json', '{"dependencies":{"@sess.si/sdk":"0.12.1","x":"1"}}'),
    ['@sess.si/sdk@0.12.1'],
  );
  assert.deepEqual(
    read('adapters/mcp/server.json', '{"packages":[{"identifier":"@sess.si/mcp","version":"0.14.0"}]}'),
    ['@sess.si/mcp@0.14.0'],
  );
});

test("this repository's pages, template, recipes and skill are read; history and runbooks are not", () => {
  const files = new Set(repositoryInstructions().map((i) => i.file));
  for (const file of [
    'README.md',
    'adapters/mcp/README.md',
    'adapters/mcp/server.json',
    'adapters/openclaw/README.md',
    'create-agent/README.md',
    'create-agent/template/package.json',
    'docs/migration.md',
    'examples/quickstart-node/README.md',
    'examples/recipes/README.md',
    'skills/ask-a-person-with-sess/SKILL.md',
  ])
    assert.ok(files.has(file), file);
  for (const file of ['CHANGELOG.md', 'create-agent/RELEASING.md', 'adapters/mcp/compatibility.json'])
    assert.ok(!isForReaders(file), file);
  assert.deepEqual(
    releaseRecords().map((r) => [r.name, /^\d+\.\d+\.\d+$/.test(r.version)]),
    PACKAGES.map((name) => [name, true]),
  );
});
