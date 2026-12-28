// scripts/copy-from-sess.mjs: the copies this repository keeps of Sess files, taken again from one
// commit of a synthetic checkout into a synthetic tree.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  write('contract/openapi.json', '{}\n');
  write('contract/contract-lock.json', {
    source: 'Sess runtime spec/openapi.json at source_runtime_commit (the blob last changed at 11111111)',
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
    const run = call(`copyContract(sess, '2026-12-28')`, 'HEAD');
    expect(run.stderr).toBe('');
    const bytes = '{"paths":{"/new":{}}}\n';
    expect(read('contract/openapi.json')).toBe(bytes);
    expect(JSON.parse(read('contract/contract-lock.json'))).toEqual({
      source: `Sess runtime spec/openapi.json at source_runtime_commit (the blob last changed at ${head.slice(0, 8)})`,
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
    expect(call(`copySpecs(sess, ['docs/spec/a.md'])`, 'HEAD').stderr).toBe('');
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
    expect(call(`copySpecs(sess, ['docs/spec/b.md'])`, 'HEAD').stderr).toBe('');
    const whole = JSON.parse(read('docs/spec/source.json'));
    expect(whole.commit).toBe(head);
    for (const file of whole.files) expect(file).not.toHaveProperty('commit');
  });

  it('refuses a commit that is not on origin/master, and an unrecorded copy, writing nothing', () => {
    writeFileSync(join(sess, 'spec/a.md'), 'local only\n');
    git('commit', '-qam', 'two');
    const local = call(`copySpecs(sess, ['docs/spec/a.md'])`, 'HEAD');
    expect(local.status).not.toBe(0);
    expect(local.stderr).toContain('is not on origin/master');
    const unknown = call(`copySpecs(sess, ['docs/spec/c.md'])`, 'origin/master');
    expect(unknown.stderr).toContain('docs/spec/c.md is not recorded');
    expect(JSON.parse(read('docs/spec/source.json')).files[0].sha256).toBe(sha256('old'));
  });
});
