// Takes the copies this repository keeps of Sess files again, from one commit on Sess's master, with
// their recorded commit and digests. A maintainer runs it with a local Sess checkout; nothing is
// downloaded, and no check or build runs it.
//
//   node scripts/copy-from-sess.mjs contract --sess <checkout> --commit <sha>
//     contract/openapi.json, its lock, the generated types, and the commit an unreleased changelog
//     line names. Review the contract's change first (CONTRIBUTING.md).
//   node scripts/copy-from-sess.mjs spec <path in docs/spec/source.json> [...] --sess <checkout> --commit <sha>
//     Those specification or corpus copies and their records. Read the new text first: this
//     repository is public, and check-packed-hygiene.mjs --tracked refuses new private references.
//
// The generated types and the changelog are packed, so the prepared record follows a new contract:
// `node scripts/sdk-pin.mjs prepare` (docs/releasing.md).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const hash = (algorithm, ...parts) => {
  const h = createHash(algorithm);
  for (const part of parts) h.update(part);
  return h.digest('hex');
};
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** Reads files of one commit, which must be on the checkout's origin/master. */
export function sessAt(checkout, commit) {
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { maxBuffer: 1 << 28 });
  const sha = git('rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`).toString().trim();
  try {
    git('merge-base', '--is-ancestor', sha, 'origin/master');
  } catch {
    throw new Error(`${sha} is not on origin/master of ${checkout}.`);
  }
  return {
    sha,
    read: (path) => git('show', `${sha}:${path}`),
    lastChanged: (path) => git('log', '-1', '--format=%H', sha, '--', path).toString().trim().slice(0, 8),
  };
}

/** The contract snapshot, its lock and the commit an unreleased changelog line names. */
export function copyContract(sess, today) {
  const lock = readJson('contract/contract-lock.json');
  // The lock's own `source` says where the contract is kept.
  const path = /^Sess runtime (\S+) at source_runtime_commit /.exec(lock.source)?.[1];
  if (!path) throw new Error('contract/contract-lock.json: source does not name the contract file.');
  const bytes = sess.read(path);
  JSON.parse(bytes); // Refuse anything that is not one JSON document before writing.
  writeFileSync('contract/openapi.json', bytes);
  writeJson('contract/contract-lock.json', {
    ...lock,
    source: lock.source.replace(/last changed at [0-9a-f]+/, `last changed at ${sess.lastChanged(path)}`),
    source_runtime_commit: sess.sha,
    source_git_blob_sha1: hash('sha1', `blob ${bytes.length}\0`, bytes),
    snapshot_sha256: hash('sha256', bytes),
    recorded_at: today,
  });
  const changelog = readFileSync('CHANGELOG.md', 'utf8');
  const moved = changelog.replace(/^## [^\n]*unreleased\n[\s\S]*?(?=^## )/m, (section) =>
    section.replace(
      /(Contract snapshot from Sess runtime commit `)[0-9a-f]{7,40}(`)/g,
      (_, before, after) => `${before}${sess.sha.slice(0, 7)}${after}`,
    ),
  );
  if (moved !== changelog) writeFileSync('CHANGELOG.md', moved);
}

/** Named copies in docs/spec/source.json. A copy not at the record's own commit names its commit. */
export function copySpecs(sess, paths) {
  const record = readJson('docs/spec/source.json');
  const files = paths.map((path) => {
    const file = record.files.find((f) => f.path === path);
    if (!file) throw new Error(`${path} is not recorded in docs/spec/source.json.`);
    return { file, bytes: sess.read(file.source) };
  });
  for (const { file, bytes } of files) {
    writeFileSync(file.path, bytes);
    file.sha256 = hash('sha256', bytes);
    file.commit = sess.sha;
  }
  // Every copy at one commit: the record names it once.
  const commits = new Set(record.files.map((f) => f.commit ?? record.commit));
  if (commits.size === 1) {
    record.commit = sess.sha;
    for (const file of record.files) delete file.commit;
  } else for (const file of record.files) if (file.commit === record.commit) delete file.commit;
  writeJson('docs/spec/source.json', record);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  const options = {};
  const paths = [];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--sess' || rest[i] === '--commit') options[rest[i].slice(2)] = rest[(i += 1)];
    else paths.push(rest[i]);
  }
  const usable = mode === 'contract' ? paths.length === 0 : mode === 'spec' && paths.length > 0;
  if (!usable || !options.sess || !options.commit) {
    console.error(
      'usage: node scripts/copy-from-sess.mjs contract|spec [<path> ...] --sess <checkout> --commit <sha>',
    );
    process.exit(2);
  }
  const sess = sessAt(options.sess, options.commit);
  if (mode === 'contract') {
    copyContract(sess, new Date().toISOString().slice(0, 10));
    execFileSync(process.execPath, ['scripts/check-contract.mjs', '--write'], { stdio: 'inherit' });
  } else {
    copySpecs(sess, paths);
    execFileSync(process.execPath, ['scripts/check-spec.mjs'], { stdio: 'inherit' });
  }
}
