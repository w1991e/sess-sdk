// Self-test of scripts/check-limits.mjs (node --test scripts/test-check-limits.mjs): the check
// passes on this repository's files, and fails on a scratch copy holding a wrong limit number or
// an unlisted "at most N". It reads files relative to its working directory, so each case runs it
// in a temporary copy of the files it reads; the repository itself is never changed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CHECK = fileURLToPath(new URL('./check-limits.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Everything check-limits.mjs reads: the contract, the SDK and adapter sources, the documents. */
const READS = [
  'contract/openapi.json',
  'README.md',
  'docs/api.md',
  'src',
  'adapters/mcp/README.md',
  'adapters/mcp/src',
  'adapters/openclaw/README.md',
  'adapters/openclaw/src',
  'adapters/openclaw/skills',
  'create-agent/template/README.md',
  'examples/quickstart-node/README.md',
];

const scratch = [];
after(() => Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true }))));

/** A scratch copy of what the check reads, with `edit(text)` applied to `file`. */
async function copy(file, edit) {
  const dir = await mkdtemp(join(tmpdir(), 'check-limits-'));
  scratch.push(dir);
  for (const path of READS)
    await cp(join(ROOT, path), join(dir, path), {
      recursive: true,
      filter: (from) => !from.includes('node_modules'),
    });
  if (file) {
    const before = await readFile(join(dir, file), 'utf8');
    const changed = edit(before);
    assert.notEqual(changed, before, `the edit changed nothing in ${file}`);
    await writeFile(join(dir, file), changed);
  }
  return dir;
}

const run = (cwd) => spawnSync(process.execPath, [CHECK], { cwd, encoding: 'utf8' });

test("the repository's limits equal the contract", () => {
  const r = run(ROOT);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Limits verified: \d+ constants and mentions in \d+ files equal the contract/);
});

test('an untouched copy passes', async () => {
  const r = run(await copy());
  assert.equal(r.status, 0, r.stderr);
});

test('a wrong number in a listed mention fails', async () => {
  const dir = await copy('src/types.ts', (t) =>
    t.replace(
      'Optional line under the name: a reference or a note; at most 160.',
      'Optional line under the name: a reference or a note; at most 161.',
    ),
  );
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /src\/types\.ts: says 161 for itemDetail, the contract says 160/);
});

test('a wrong number in a limit constant fails', async () => {
  const dir = await copy('adapters/mcp/src/validate.ts', (t) =>
    t.replace(/(\bconst TEXT_LIMITS = Object\.freeze\(\{[^}]*?\bratingLabel:\s*)\d+/, '$125'),
  );
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(
    r.stderr,
    /adapters\/mcp\/src\/validate\.ts:\d+: TEXT_LIMITS\.ratingLabel is 25, the contract says 24/,
  );
});

test('an unlisted "at most N" fails', async () => {
  const dir = await copy('src/commerce/items.ts', (t) => `${t}\n/** A note of at most 77 characters. */\n`);
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /src\/commerce\/items\.ts:\d+: "at most 77" is not a listed limit mention/);
});

test('a listed mention the text no longer holds fails', async () => {
  const dir = await copy('src/types.ts', (t) =>
    t.replace('What one line is: at most 30.', 'What one line is: no more than 30.'),
  );
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /src\/types\.ts: no mention matches \/What one line is: at most/);
});

test("the receipt record's size: a wrong number in either README line fails", async () => {
  for (const [from, to] of [
    [
      "(a receipt record's JSON text, at most 65,536 bytes)",
      "(a receipt record's JSON text, at most 65,537 bytes)",
    ],
    ['as `content` (at most 65,536 bytes;', 'as `content` (at most 65,537 bytes;'],
  ]) {
    const r = run(await copy('adapters/mcp/README.md', (t) => t.replace(from, to)));
    assert.equal(r.status, 1);
    assert.match(
      r.stderr,
      /adapters\/mcp\/README\.md: says 65,537 for receiptRecordBytes, the contract says 65,536/,
    );
  }
});

test("the receipt record's size: a wrong constant in the connector fails", async () => {
  const dir = await copy('adapters/mcp/src/verify-words.ts', (t) =>
    t.replace('VERIFY_RECORD_MAX_BYTES = 65_536;', 'VERIFY_RECORD_MAX_BYTES = 65_537;'),
  );
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(
    r.stderr,
    /adapters\/mcp\/src\/verify-words\.ts: VERIFY_RECORD_MAX_BYTES is 65_537, the contract says 65,536/,
  );
});

test("a respondent's name: one number in the field, the connector, the words and the contract", async () => {
  for (const file of ['docs/api.md', 'src/ask.ts', 'src/types.ts', 'adapters/mcp/README.md']) {
    const r = run(
      await copy(file, (t) =>
        t.replace("respondent's name is at most 40", "respondent's name is at most 80"),
      ),
    );
    assert.equal(r.status, 1, file);
    assert.match(r.stderr, /says 80 for respondentName, the contract says 40/, file);
  }
  const connector = run(
    await copy('adapters/mcp/src/validate.ts', (t) =>
      t.replace('RESPONDENT_NAME_MAX = 40;', 'RESPONDENT_NAME_MAX = 80;'),
    ),
  );
  assert.equal(connector.status, 1);
  assert.match(connector.stderr, /RESPONDENT_NAME_MAX is 80, the contract says 40/);
  // The contract says it for each create: without the sentence, or with another number, either fails.
  const SENTENCE = ' A respondent’s name is at most 40 characters.';
  for (const path of ['/v1/asks', '/v1/trial/asks'])
    for (const [instead, said] of [
      ['', 'no limit'],
      [SENTENCE.replace('40', '80'), '80'],
    ]) {
      const r = run(
        await copy('contract/openapi.json', (t) => {
          const document = JSON.parse(t);
          const media = document.paths[path].post.requestBody.content['application/json'];
          // A schema of its own, so that the other create keeps the sentence.
          const own = structuredClone(document.components.schemas[media.schema.$ref.split('/').pop()]);
          const { name } = own.properties.respondents.properties;
          assert.ok(name.description.includes(SENTENCE), path);
          name.description = name.description.replace(SENTENCE, instead);
          document.components.schemas.OneCreate = own;
          media.schema = { $ref: '#/components/schemas/OneCreate' };
          return JSON.stringify(document);
        }),
      );
      assert.equal(r.status, 1, path);
      assert.ok(r.stderr.includes(`POST ${path} says ${said} for a respondent’s name`), r.stderr);
    }
});
