// The receipt-v1, receipt-v2, bundle-v1, bundle-v2 and closing-receipt-v1 specifications and the
// bundle-v1, bundle-v2 and closing-receipt-v1 conformance corpora are verbatim copies of the Sess
// repository's files. This check fails if any copy differs from the SHA-256 of the Sess copy
// recorded in docs/spec/source.json, or if the record itself is incomplete. A copy taken from
// another commit than the record's names its own `commit`.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const record = JSON.parse(await readFile('docs/spec/source.json', 'utf8'));
const required = [
  'docs/spec/receipt-v1.md',
  'docs/spec/bundle-v1.md',
  'tests/fixtures/bundle/bundle-v1-corpus.json',
  'docs/spec/receipt-v2.md',
  'docs/spec/bundle-v2.md',
  'tests/fixtures/bundle/bundle-v2-corpus.json',
  'docs/spec/closing-receipt-v1.md',
  'tests/fixtures/bundle/closing-receipt-v1-corpus.json',
];
if (record.repository !== 'Sess runtime' || !/^[0-9a-f]{40}$/.test(record.commit ?? ''))
  throw new Error('docs/spec/source.json must record the Sess runtime and a full source commit.');
const paths = (record.files ?? []).map((f) => f.path);
if (JSON.stringify([...paths].sort()) !== JSON.stringify([...required].sort()))
  throw new Error(`docs/spec/source.json must record exactly: ${required.join(', ')}`);
const commits = new Set();
for (const file of record.files) {
  const commit = file.commit ?? record.commit;
  commits.add(commit.slice(0, 12));
  if (
    typeof file.source !== 'string' ||
    !/^[0-9a-f]{64}$/.test(file.sha256 ?? '') ||
    !/^[0-9a-f]{40}$/.test(commit)
  )
    throw new Error(`docs/spec/source.json: incomplete record for ${file.path}`);
  const actual = createHash('sha256')
    .update(await readFile(file.path))
    .digest('hex');
  if (actual !== file.sha256)
    throw new Error(
      `${file.path} differs from the Sess copy ${file.source} at ${commit} (sha256 ${actual}, recorded ${file.sha256}). ` +
        'Copy the file again verbatim from that commit, or record a newer commit and digest.',
    );
}
console.log(
  `Specification copies verified: ${record.files.length} files equal the Sess copies at ${[...commits].join(' and ')}.`,
);
