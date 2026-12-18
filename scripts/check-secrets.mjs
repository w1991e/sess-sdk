import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';

const forbidden = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /sess_(?:sk|mg|tk|mk)_[A-Za-z0-9_-]{30,}/,
  /whsec_[A-Za-z0-9+/]{43}=/,
  /(?:github_pat_|gh[pousr]_|npm_)[A-Za-z0-9_]{30,}/,
  // A legacy link token followed by any further token character is still a usable token
  // (a review finding): 43 or more, with no terminator required.
  /https?:\/\/[^\s"'<>]+\/s\/[A-Za-z0-9_-]{43,}/,
  // Short human links: /n/ then a 22-character base64url token (128 bits), alone or glued to more
  // token characters.
  /https?:\/\/[^\s"'<>]+\/n\/[A-Za-z0-9_-]{22,}/,
  /(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"]@sess\/(?:core|db|renderer|security)(?:\/[^'"]*)?['"]/,
];
// Only the exact pinned public-contract examples may match a rule, and only in the contract: the
// management credential example (the SESS rule) and the webhook signing secret example, whose
// value spells "SYNTHETIC EXAMPLE NOT A SIGNING SECRET" (the whsec_ rule). The generated wire
// types leave the contract's examples out (scripts/check-contract.mjs).
const publicContractExamples = new Set([
  'e965759b8e4ca58c60d152b31ab2fd27985c053ef7c818c7459e7dc260dd812d',
  '9d7734da43dfe1f78cdfd3b9fb38db999e76fc320433e48184df130ad7639d9f',
]);
const root = process.cwd();
let files;
try {
  files = execFileSync('git', ['ls-files', '--cached', '-z'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\0')
    .filter(Boolean);
} catch {
  throw new Error('Tracked-source boundary check needs an actual Git checkout.');
}
if (!files.length) throw new Error('Tracked-source boundary check cannot accept an empty source tree.');
for (const file of files) {
  const absolute = join(root, file);
  const stat = await lstat(absolute);
  // Scan a tracked symlink's literal target; never follow it into ignored local credentials.
  if (!stat.isFile() && !stat.isSymbolicLink())
    throw new Error(`Unsupported tracked content needs separate review: ${file}`);
  const text = stat.isSymbolicLink() ? await readlink(absolute) : await readFile(absolute, 'utf8');
  for (const pattern of forbidden) {
    for (const [match] of text.matchAll(new RegExp(pattern.source, 'g'))) {
      const reviewedExample =
        file === 'contract/openapi.json' &&
        publicContractExamples.has(createHash('sha256').update(match).digest('hex'));
      if (!reviewedExample) throw new Error(`Potential secret/private dependency requires review: ${file}`);
    }
  }
}
console.log(
  `Fast credential/private-import boundary checked in ${files.length} tracked files; maintained source/history scanning runs in its separate CI job.`,
);
