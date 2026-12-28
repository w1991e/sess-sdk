// scripts/copy-from-sess.mjs: the copies this repository keeps of Sess files, taken again from one
// commit of a synthetic checkout into a synthetic tree.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'copy-from-sess.mjs');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const OLD = '1'.repeat(40);
let root: string;
let sess: string;
let tree: string;
const git = (...args: string[]) =>
  execFileSync(
    'git',
    [
      '-C',
      sess,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim();
const read = (path: string) => readFileSync(join(tree, path), 'utf8');
const write = (path: string, value: unknown) =>
  writeFileSync(join(tree, path), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
/** Calls one function of the script in the synthetic tree, as its command does before the checks. */
const call = (expression: string, commit: string) =>
  spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { copyContract, copySpecs, sessAt } from ${JSON.stringify(SCRIPT)};
       const sess = sessAt(process.argv[1], process.argv[2]); ${expression}`,
      sess,
      commit,
    ],
    { cwd: tree, encoding: 'utf8' },
  );
/** Runs the script's own command in the synthetic tree. */
const command = (mode: string[], commit: string) =>
  spawnSync(process.execPath, [SCRIPT, ...mode, '--sess', sess, '--commit', commit], {
    cwd: tree,
    encoding: 'utf8',
  });
/** Every file of the tree with its bytes, so an absent file that appears is a difference too. */
const files = () =>
  Object.fromEntries(
    readdirSync(tree, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [path, readFileSync(path).toString('base64')]),
  );
/** The run fails with this message, and every file is as it was. */
const refuses = (run: () => ReturnType<typeof spawnSync>, message: string) => {
  const before = files();
  const { status, stderr } = run();
  expect(status).not.toBe(0);
  expect(String(stderr)).toContain(message);
  expect(files()).toEqual(before);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'copy-from-sess-'));
  [sess, tree] = [join(root, 'sess'), join(root, 'tree')];
  for (const dir of [sess, join(sess, 'spec'), tree, join(tree, 'contract'), join(tree, 'docs/spec')])
    mkdirSync(dir, { recursive: true });
  git('init', '-q');
  writeFileSync(join(sess, 'spec/openapi.json'), '{"paths":{"/new":{}}}\n');
  writeFileSync(join(sess, 'spec/a.md'), 'a, again\n');
  writeFileSync(join(sess, 'spec/b.md'), 'b, again\n');
  git('add', 'spec');
  git('commit', '-qm', 'one');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  git('remote', 'add', 'origin', 'https://github.com/owner/runtime.git');
  write('contract/openapi.json', '{}\n');
  write('contract/contract-lock.json', {
    source:
      'Sess runtime spec/openapi.json at source_runtime_commit (owner/runtime master; the blob last changed at 11111111)',
    source_runtime_commit: OLD,
    generator_version: '7.13.0',
  });
  const line = (sha: string) => `- Contract snapshot from Sess runtime commit \`${sha}\`.\n`;
  write(
    'CHANGELOG.md',
    `# C\n\n## 1.1.0 — unreleased\n\n${line('1111111')}\n## 1.0.0 — 2026-01-01\n\n${line('2222222')}`,
  );
  write('docs/spec/source.json', {
    commit: OLD,
    files: ['a', 'b'].map((n) => ({
      path: `docs/spec/${n}.md`,
      source: `spec/${n}.md`,
      sha256: sha256('old'),
    })),
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('copy-from-sess', () => {
  it('takes the contract, its lock and only the unreleased changelog line', () => {
    const head = git('rev-parse', 'HEAD');
    const run = call(`copyContract(sess, '2026-12-28')`, 'origin/master');
    expect(run.stderr).toBe('');
    const bytes = '{"paths":{"/new":{}}}\n';
    expect(read('contract/openapi.json')).toBe(bytes);
    expect(JSON.parse(read('contract/contract-lock.json'))).toEqual({
      source: `Sess runtime spec/openapi.json at source_runtime_commit (owner/runtime master; the blob last changed at ${head.slice(0, 8)})`,
      source_runtime_commit: head,
      source_git_blob_sha1: git('rev-parse', 'HEAD:spec/openapi.json'),
      snapshot_sha256: sha256(bytes),
      generator_version: '7.13.0',
      recorded_at: '2026-12-28',
    });
    expect(read('CHANGELOG.md')).toContain(`commit \`${head.slice(0, 7)}\``);
    expect(read('CHANGELOG.md')).toContain('commit `2222222`');
    expect(read('CHANGELOG.md')).not.toContain('1111111');
  });

  it('records a named copy at its own commit, and one commit once every copy is at it', () => {
    const head = git('rev-parse', 'HEAD');
    expect(call(`copySpecs(sess, ['docs/spec/a.md'])`, head).stderr).toBe('');
    expect(read('docs/spec/a.md')).toBe('a, again\n');
    const partial = JSON.parse(read('docs/spec/source.json'));
    expect(partial.commit).toBe(OLD);
    expect(partial.files[0]).toEqual({
      path: 'docs/spec/a.md',
      source: 'spec/a.md',
      sha256: sha256('a, again\n'),
      commit: head,
    });
    expect(partial.files[1]).not.toHaveProperty('commit');
    expect(call(`copySpecs(sess, ['docs/spec/b.md'])`, head).stderr).toBe('');
    const whole = JSON.parse(read('docs/spec/source.json'));
    expect(whole.commit).toBe(head);
    for (const file of whole.files) expect(file).not.toHaveProperty('commit');
  });

  it('refuses a commit that is not on origin/master, and an unrecorded copy, writing nothing', () => {
    writeFileSync(join(sess, 'spec/a.md'), 'local only\n');
    git('commit', '-qam', 'two');
    const local = git('rev-parse', 'HEAD');
    refuses(() => command(['spec', 'docs/spec/a.md'], local), 'is not on origin/master');
    refuses(() => command(['contract'], local), 'is not on origin/master');
    // One recorded copy beside the unrecorded one: neither is written.
    refuses(
      () => command(['spec', 'docs/spec/a.md', 'docs/spec/c.md'], 'origin/master'),
      'docs/spec/c.md is not recorded',
    );
  });

  it('copies the committed bytes, not uncommitted edits in the checkout', () => {
    writeFileSync(join(sess, 'spec/a.md'), 'edited\n');
    writeFileSync(join(sess, 'spec/openapi.json'), '{"edited":true}\n');
    git('add', 'spec/openapi.json'); // One staged, one not.
    expect(call(`copySpecs(sess, ['docs/spec/a.md'])`, 'origin/master').stderr).toBe('');
    expect(call(`copyContract(sess, '2026-12-28')`, 'origin/master').stderr).toBe('');
    expect(read('docs/spec/a.md')).toBe('a, again\n');
    expect(read('contract/openapi.json')).toBe('{"paths":{"/new":{}}}\n');
  });

  it('refuses a contract that is not JSON, or that the lock does not name, writing nothing', () => {
    writeFileSync(join(sess, 'spec/openapi.json'), 'not json\n');
    git('commit', '-qam', 'two');
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    refuses(() => command(['contract'], 'origin/master'), 'JSON');
    write('contract/contract-lock.json', { source: 'elsewhere (owner/runtime master; again)' });
    refuses(() => command(['contract'], 'origin/master'), 'source does not name the contract file');
    write('contract/contract-lock.json', { source: 'elsewhere' });
    refuses(() => command(['contract'], 'origin/master'), 'source does not name the Sess repository');
  });

  it('refuses any --commit but a full SHA or origin/master, writing nothing', () => {
    const head = git('rev-parse', 'HEAD');
    git('branch', 'some-branch');
    for (const commit of ['HEAD', 'some-branch', 'master', head.slice(0, 12), `${head}^{commit}`, '--all'])
      for (const mode of [['contract'], ['spec', 'docs/spec/a.md']])
        refuses(
          () => command(mode, commit),
          '--commit must be a full 40-character commit SHA or origin/master',
        );
  });

  it('reads origin/master as the remote branch, not a local branch of that name', () => {
    const head = git('rev-parse', 'HEAD');
    writeFileSync(join(sess, 'spec/a.md'), 'local only\n');
    git('commit', '-qam', 'two');
    git('update-ref', 'refs/heads/origin/master', 'HEAD');
    expect(call(`copySpecs(sess, ['docs/spec/a.md'])`, 'origin/master').stderr).toBe('');
    expect(read('docs/spec/a.md')).toBe('a, again\n');
    expect(JSON.parse(read('docs/spec/source.json')).files[0].commit).toBe(head);
  });

  it('takes a checkout only when its origin is Sess, by https or ssh', () => {
    const message = 'its origin is not the repository named in contract/contract-lock.json';
    for (const url of [
      'https://github.com/owner/runtime',
      'git@github.com:owner/runtime.git',
      'ssh://git@github.com/owner/runtime.git',
    ]) {
      git('remote', 'set-url', 'origin', url);
      expect(call('', 'origin/master').stderr).toBe('');
    }
    for (const url of [
      'https://github.com/owner/runtime-sdk.git',
      'git@github.com:owner/runtime-sdk.git',
      'https://github.com/w1991e/sess-sdk.git',
      'https://github.com/someone/runtime.git',
      'https://example.com/github.com/owner/runtime.git',
    ]) {
      git('remote', 'set-url', 'origin', url);
      for (const mode of [['contract'], ['spec', 'docs/spec/a.md']])
        refuses(() => command(mode, 'origin/master'), message);
    }
    git('config', '--unset', 'remote.origin.url');
    refuses(() => command(['contract'], git('rev-parse', 'HEAD')), message);
  });

  it('refuses this public repository under the real lock', () => {
    write(
      'contract/contract-lock.json',
      readFileSync(join(import.meta.dirname, '../../contract/contract-lock.json'), 'utf8'),
    );
    git('remote', 'set-url', 'origin', 'https://github.com/w1991e/sess-sdk.git');
    refuses(() => command(['contract'], 'origin/master'), 'its origin is not the repository');
  });

  it('refuses a destination that is a symbolic link, writing nothing through it', () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    /** Moves a path out of the tree and leaves a link to it in its place. */
    const link = (path: string, name: string) => {
      renameSync(join(tree, path), join(outside, name));
      symlinkSync(join(outside, name), join(tree, path));
    };
    const target = (name: string) => readFileSync(join(outside, name), 'utf8');
    link('CHANGELOG.md', 'changelog');
    const changelog = target('changelog');
    refuses(() => command(['contract'], 'origin/master'), 'CHANGELOG.md is a symbolic link');
    expect(target('changelog')).toBe(changelog);
    writeFileSync(join(outside, 'a'), 'outside\n');
    symlinkSync(join(outside, 'a'), join(tree, 'docs/spec/a.md'));
    refuses(
      () => command(['spec', 'docs/spec/b.md', 'docs/spec/a.md'], 'origin/master'),
      'docs/spec/a.md is a symbolic link',
    );
    expect(target('a')).toBe('outside\n');
    // A directory on the way is one too.
    link('docs', 'docs');
    refuses(() => command(['spec', 'docs/spec/b.md'], 'origin/master'), 'docs is a symbolic link');
    expect(readdirSync(join(outside, 'docs/spec')).sort()).toEqual(['a.md', 'source.json']);
  });
});
