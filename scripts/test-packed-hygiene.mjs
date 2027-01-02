// Self-test for scripts/check-packed-hygiene.mjs: node --test scripts/test-packed-hygiene.mjs
// Every tarball is built at runtime in a temporary directory. Credential-shaped values are
// assembled from fragments here so no key-shaped literal is ever committed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  CONTENT_RULES,
  PATH_RULES,
  PENDING_FILE,
  PROCESS_RULES,
  TRACKED_EXCEPTIONS,
  checkTarball,
  compareBaseline,
  formatFinding,
  loadBaseline,
  processRulesFor,
  readTarball,
  scanMessages,
  scanTracked,
} from './check-packed-hygiene.mjs';

const guard = join(dirname(fileURLToPath(import.meta.url)), 'check-packed-hygiene.mjs');
const work = mkdtempSync(join(tmpdir(), 'sess-packed-hygiene-'));
after(() => rmSync(work, { recursive: true, force: true }));

/** A minimal ustar .tgz the way npm lays it out (package/<path>). */
function tgz(files) {
  const blocks = [];
  for (const [path, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(`package/${path}`, 0, 100);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
let count = 0;
function write(files) {
  const path = join(work, `fixture-${++count}.tgz`);
  writeFileSync(path, tgz(files));
  return path;
}

const CLEAN = {
  'package.json': JSON.stringify({ name: '@sess.si/example', version: '1.0.0' }),
  'README.md': [
    '# Example',
    'Docs: https://docs.sess.si/start and https://github.com/w1991e/sess-sdk#readme.',
    'Registry: https://registry.npmjs.org/@sess.si/sdk and https://www.npmjs.com/package/@sess.si/sdk.',
    'Local test flag: --api-url http://localhost:8080 or http://127.0.0.1:3000 or http://[::1]:3000.',
    'Origins are exact (scheme://host[:port]); an absolute https:// URL on port 443.',
    'MCP registry name io.github.w1991e/sess. Packed from sess-sdk 3dbd7fd239a9a91c9e7b97b55d99dd1e413e8d2b.',
    'The Sess link /s/short is a placeholder.',
    'Short links look like https://sess.si/n/<token>; /n/short is a placeholder too.',
  ].join('\n'),
  'dist/index.js': [
    "export const base = 'https://api.sess.si';",
    'export const url = (host) => new URL("/", `http://${host}`).href;',
    "const svg = 'http://www.w3.org/2000/svg';",
  ].join('\n'),
  'dist/index.d.ts': 'export declare const base: string;\n',
  'dist/docs/specification.js': '// receipt-v1 §10, docs/spec/receipt-v1.md in this repository\n',
};

test('a clean synthetic package passes', () => {
  const result = checkTarball(write(CLEAN));
  assert.deepEqual(result.findings, []);
  assert.equal(result.files, Object.keys(CLEAN).length);
});

// Credential-shaped values, assembled at runtime.
const r = (n, alphabet = 'Ab3') =>
  Array.from({ length: n }, (_, i) => alphabet[i % alphabet.length]).join('');
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const SECRETS = {
  'sess-credential': ['sess', 'sk', r(40)].join('_'),
  'human-link-token': `https://sess.si/s/${r(43)}`,
  'stripe-key': ['sk', 'live', r(24)].join('_'),
  'github-token': ['gh', 'p_', r(36)].join(''),
  'npm-token': ['np', 'm_', r(36)].join(''),
  'aws-key': ['AK', 'IA', r(16, 'QZ7')].join(''),
  'private-key': ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
  jwt: [b64({ alg: 'HS256' }), b64({ sub: 'synthetic-subject' }), r(43)].join('.'),
  'anthropic-key': ['sk', 'ant', 'api03', `${r(93)}AA`].join('-'),
  'openai-key': ['sk', 'proj', r(48)].join('-'),
  'openai-legacy-key': ['sk', r(48)].join('-'),
  'openrouter-key': ['sk', 'or', 'v1', r(64, 'a1f')].join('-'),
  'google-api-key': ['AI', 'za', r(35, 'Sy9_-')].join(''),
};
const MORE_SECRETS = [
  ['anthropic-key', ['sk', 'ant', 'admin01', `${r(93)}AA`].join('-')],
  ['openai-key', ['sk', 'svcacct', r(48)].join('-')],
  ['openai-key', ['sk', 'admin', r(48)].join('-')],
  ['openai-legacy-key', ['sk', `${r(20, 'Ab')}T3Blbk${'FJ'}${r(20, 'x7')}`].join('-')],
  ['stripe-key', ['rk', 'live', r(24)].join('_')],
  ['stripe-key', ['sk', 'test', r(24)].join('_')],
  ['github-token', ['github', 'pat', r(40)].join('_')],
  ['sess-credential', ['sess', 'mg', r(40)].join('_')],
  ['private-key', ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ')],
  ['human-link-token', `https://sess.si/n/${r(22)}`],
  ['human-link-token', `/n/${r(22, 'x-_9')}`],
  // A canonical single-case token, and tokens glued to more token characters (a review finding).
  ['human-link-token', `/n/${r(22, 'abcdefghijklmnopqrstug')}`],
  ['human-link-token', `/n/${r(23)}`],
  ['human-link-token', `/n/${r(42, 'x-_9')}`],
  ['human-link-token', `/s/${r(44)}`],
];

// Private process references are assembled from fragments too, so this file passes the tip check
// (npm run check:public-source) that the same table defines.
const j = (...parts) => parts.join('');
const INTERNAL = {
  'internal-docs': j('See DO', 'CS/spec/receipt-v1.md.'),
  'internal-execution': j('Recorded in EXEC', 'UTION/NOW.md.'),
  'internal-review': j('Approved in AST', 'RA review.'),
  'internal-decision-maker': j('Waits on the Found', 'er.'),
  'internal-agent-process': j('The orches', 'trator merges it.'),
  'internal-worktree': 'Built in a registered worktree.',
  'local-path': j('Built in /Us', 'ers/someone/dev.'),
  'agent-config': j('Policy in .cla', 'ude/settings.json.'),
  'local-keychain': 'Key from the macOS Keychain.',
  'private-pr': j('Fixed by se', 'ss-sdk #27.'),
  'private-commit': j('Runtime from se', `ss ${'e63d0074'.repeat(5)}.`),
  'private-repo-path': j('Built from ap', 'ps/api/src/index.ts.'),
  'private-package': j('Uses @se', 'ss/core at runtime.'),
  'private-repo': j('Cloned from w1991e', '/sess.'),
  'internal-signer': j('Signed by Fab', 'le.'),
  'internal-row-id': j('Tracked as L', '-1030.'),
  'internal-decision': j('Per Deci', 'sion 0022.'),
  'internal-mailbox': j('In her mess', 'age 849.'),
  'internal-train': j('Shipped in ca', 'r e.'),
  'source-map-comment': '//# sourceMappingURL=index.js.map',
  'non-public-host-name': 'Deployed to sess-api-abc12.ondigitalocean.app.',
};
const MORE_INTERNAL = [
  ['local-path', j('Home is /ho', 'me/runner/work.')],
  ['private-pr', j('Se', 'ss PR #444 merged.')],
  ['private-pr', j('se', 'ss #12 merged.')],
  [['private-repo', 'private-pr'], j('Snapshot (w1991e', '/sess master, PR #431).')],
  ['private-repo', j('See https://github.com/w1991e', '/sess/pull/1.')],
  ['private-repo-path', j('Checked against pack', 'ages/security/test/fixtures/a.json.')],
  ['private-repo-path', j('Origin from infra/digital', 'ocean/production.yaml.')],
  ['private-package', j('Built in @se', 'ss/evidence.')],
  ['internal-decision-maker', j('The found', "er's ruling, the found", 'ers.')],
  ['internal-row-id', j('Moved (Se', 'ss L', '-853).')],
  ['internal-decision', j('Under deci', 'sions 0012 and 0017.')],
  ['internal-decision', j('Per Amend', 'ment 14 §3.')],
  ['internal-mailbox', j('Mess', 'ages 826 and 829.')],
  ['internal-train', j('The pin ca', 'r ships next.')],
  ['internal-train', j('Sheet ca', 'r-e-and-receiving-skills.')],
  ['non-public-host-name', 'Preview at preview.sess.si.'],
  ['non-public-host-name', 'Staging at app.sigstage.dev.'],
];

// Public names and plain words the process rules must not flag.
const PUBLIC_PROSE = [
  'Source: https://github.com/w1991e/sess-sdk and npm i @sess.si/sdk @sess.si/mcp @sess.si/openclaw.',
  'Registry names io.github.w1991e/sess (0.1.0) and si.sess/sess; hosts mcp.sess.si and api.sess.si.',
  'The SDK was once called @sess/sdk; npm create @sess.si/agent makes apps/weekend or packages/lib.',
  'A cart, a card, a careful carrier, Carlos and a vicar are not the word.',
  'Tokens URL-1, CL-26, x-L-2, L-shaped and HL-7 are not row ids.',
  'Decision: proceed. The decision, decisions 7 and the amendment are English; a message arrived.',
  'Show message 1 of 3; the founding team; an orchestration step.',
  'Home directories are /Users/ and /home/ on a machine (no user name here).',
].join('\n');

test('every content rule has a failing fixture', () => {
  const covered = new Set([...Object.keys(SECRETS), ...Object.keys(INTERNAL)]);
  for (const rule of CONTENT_RULES) assert.ok(covered.has(rule.id), `no fixture for ${rule.id}`);
});

for (const [rule, value] of [...Object.entries(SECRETS), ...MORE_SECRETS]) {
  test(`credential shape ${rule} fails without echoing the value`, () => {
    const { findings } = checkTarball(write({ ...CLEAN, 'dist/config.js': `\nconst v = '${value}';\n` }));
    assert.deepEqual(
      findings.filter((f) => f.rule !== 'non-public-host').map((f) => [f.file, f.line, f.rule]),
      [['dist/config.js', 2, rule]],
    );
    const printed = findings.map(formatFinding).join('\n');
    assert.ok(!printed.includes(value) && !printed.includes(value.slice(-16)), printed);
  });
}

for (const [rule, text] of [...Object.entries(INTERNAL), ...MORE_INTERNAL]) {
  test(`internal reference ${rule} fails: ${text}`, () => {
    const { findings } = checkTarball(write({ ...CLEAN, 'README.md': `# Example\n\n${text}\n` }));
    assert.deepEqual(
      findings.map((f) => [f.file, f.line, f.rule]),
      [rule].flat().map((id) => ['README.md', 3, id]),
    );
  });
}

test('every process rule is a packed content rule', () => {
  const content = new Set(CONTENT_RULES);
  for (const rule of PROCESS_RULES) assert.ok(content.has(rule), `${rule.id} is not packed`);
});

test('a pinned package: the process table applies only to a version other than the published pin', () => {
  assert.equal(processRulesFor('0.11.0', '0.11.0'), false);
  assert.equal(processRulesFor('0.11.1', '0.11.0'), true);
  assert.equal(processRulesFor('0.12.0-rc.1', '0.11.0'), true);
  assert.throws(() => processRulesFor('0.11.0', undefined), /both versions are required/);
  assert.throws(() => processRulesFor('', '0.11.0'), /both versions are required/);
  // One file per fixture, so every content rule shows up once.
  const files = { ...CLEAN };
  for (const [rule, value] of Object.entries(SECRETS)) files[`dist/${rule}.js`] = `const v = '${value}';\n`;
  for (const [rule, text] of Object.entries(INTERNAL)) files[`docs/${rule}.md`] = `${text}\n`;
  const tarball = write(files);
  const rulesOf = (options) => new Set(checkTarball(tarball, options).findings.map((f) => f.rule));
  const processIds = new Set(PROCESS_RULES.map((r) => r.id));
  const everyRule = CONTENT_RULES.map((r) => r.id);
  // Same version as the pin: every rule but the process table still applies.
  const off = rulesOf({ processRules: false });
  for (const id of everyRule) assert.equal(off.has(id), !processIds.has(id), `${id} with the table off`);
  // A different version, and the default: every rule applies.
  for (const on of [rulesOf({ processRules: true }), rulesOf()])
    for (const id of everyRule) assert.ok(on.has(id), `${id} with the table on`);
});

test('public names and plain words pass the process rules', () => {
  const { findings } = checkTarball(write({ ...CLEAN, 'README.md': PUBLIC_PROSE }));
  assert.deepEqual(findings, [], findings.map(formatFinding).join('\n'));
});

test('a packed NOTICE is still checked: the named exception is the tip check only', () => {
  const { findings } = checkTarball(write({ ...CLEAN, NOTICE: `\n${INTERNAL['internal-row-id']}\n` }));
  assert.deepEqual(
    findings.map((f) => [f.file, f.line, f.rule]),
    [['NOTICE', 2, 'internal-row-id']],
  );
});

/** A git repository with these files tracked (and an untracked one beside them). */
function trackedRepo(files) {
  const root = mkdtempSync(join(work, 'tracked-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '--quiet');
  git('add', '--', ...Object.keys(files));
  writeFileSync(join(root, 'untracked.md'), `${INTERNAL['internal-signer']}\n`);
  return root;
}
const tip = (root) => spawnSync(process.execPath, [guard, '--tracked'], { cwd: root, encoding: 'utf8' });

test('the tip check refuses every process rule in a tracked file, listing file:line', () => {
  const lines = [...Object.entries(INTERNAL), ...MORE_INTERNAL].filter(([rule]) =>
    [rule].flat().every((id) => PROCESS_RULES.some((p) => p.id === id)),
  );
  const root = trackedRepo({ 'docs/notes.md': lines.map(([, text]) => text).join('\n') });
  const { findings } = scanTracked(root);
  assert.deepEqual(
    findings.map((f) => [f.file, f.line, f.rule]),
    lines.flatMap(([rule], index) => [rule].flat().map((id) => ['docs/notes.md', index + 1, id])),
  );
  for (const rule of PROCESS_RULES)
    assert.ok(
      findings.some((f) => f.rule === rule.id),
      `no tip fixture for ${rule.id}`,
    );
  const out = tip(root);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /public-source: FAIL/);
  assert.match(out.stderr, /docs\/notes\.md:1 internal-docs:/);
});

test('the tip check passes public prose, skips binary, untracked and NOTICE files', () => {
  const word = INTERNAL['internal-row-id'];
  const root = trackedRepo({
    'README.md': PUBLIC_PROSE,
    'src/a.ts': '// packaged and carefully carded\nexport const a = 1;\n',
    NOTICE: `${word}\n`,
    'adapters/x/NOTICE': `${word}\n`,
    'assets/logo.bin': Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(word)]),
  });
  assert.deepEqual(scanTracked(root), { files: 3, findings: [] });
  const out = tip(root);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /public-source: PASS \(3 tracked files\)/);
});

test('NOTICE is excepted by its exact name only', () => {
  const word = INTERNAL['internal-row-id'];
  const root = trackedRepo({ 'NOTICE.md': `${word}\n`, 'docs/NOTICES': `${word}\n` });
  assert.deepEqual(
    scanTracked(root).findings.map((f) => [f.file, f.rule]),
    [
      ['NOTICE.md', 'internal-row-id'],
      ['docs/NOTICES', 'internal-row-id'],
    ],
  );
  assert.deepEqual([...TRACKED_EXCEPTIONS], ['NOTICE']);
});

// Baseline fixtures: record numbers built from fragments, so this file carries none literally.
const ROW = (n) => j('L', `-${n}`);
const writePending = (root, ...args) =>
  spawnSync(process.execPath, [guard, '--write-pending', ...args], { cwd: root, encoding: 'utf8' });
const readPending = (root) => readFileSync(join(root, PENDING_FILE), 'utf8');
/** A repository whose two deferred findings are recorded by the write mode: a passing baseline. */
function baselineRepo(extra = {}) {
  const root = trackedRepo({
    'docs/held.md': `Moved in ${ROW(11)}.\nPlain words.\n`,
    'src/a.ts': `// As in ${ROW(12)}.\nexport const a = 1;\n`,
    'docs/clean.md': 'Plain words.\n',
    ...extra,
  });
  const out = writePending(root, '--add', 'docs/held.md', '--add', 'src/a.ts', '--reason', 'Held.');
  assert.equal(out.status, 0, out.stderr);
  return root;
}
const edit = (root, path, content) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
  execFileSync('git', ['add', '--', path], { cwd: root, stdio: 'pipe' });
};

test('the baseline: a passing tip records each deferred finding by file, rule, text and count', () => {
  const root = baselineRepo();
  assert.deepEqual(loadBaseline(root), [
    {
      path: 'docs/held.md',
      reason: 'Held.',
      findings: [{ rule: 'internal-row-id', text: ROW(11), count: 1 }],
    },
    { path: 'src/a.ts', reason: 'Held.', findings: [{ rule: 'internal-row-id', text: ROW(12), count: 1 }] },
  ]);
  const { findings } = scanTracked(root);
  assert.deepEqual(compareBaseline(root, findings, loadBaseline(root)), {
    unlisted: [],
    grown: [],
    shrunk: [],
    held: 2,
  });
  const pass = tip(root);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(
    pass.stdout,
    /public-source: PASS \(\d+ tracked files\)\npublic-source: 2 occurrences held in 2 baseline files/,
  );
});

test('the baseline refuses growth: one more reference in a deferred file, on a new line or the same one', () => {
  const root = baselineRepo();
  edit(root, 'docs/held.md', `Moved in ${ROW(11)}.\nAlso ${ROW(13)}.\n`);
  const out = tip(root);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /0 findings in files not in the baseline, 1 grown and 0 shrunk/);
  assert.ok(
    out.stderr.includes(`docs/held.md internal-row-id [${ROW(13)}]: 1 found, 0 recorded`),
    out.stderr,
  );
  // The same text once more, even on a line that already has it, is growth too.
  edit(root, 'docs/held.md', `Moved in ${ROW(11)} and ${ROW(11)}.\n`);
  const again = tip(root);
  assert.equal(again.status, 1);
  assert.ok(
    again.stderr.includes(`docs/held.md internal-row-id [${ROW(11)}]: 2 found, 1 recorded`),
    again.stderr,
  );
});

test('the baseline exempts no directory: a new file under src/ with a reference fails', () => {
  const root = baselineRepo();
  edit(root, 'src/new-note.md', `See ${ROW(14)}.\n`);
  const out = tip(root);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /1 findings in files not in the baseline, 0 grown and 0 shrunk/);
  assert.match(out.stderr, /src\/new-note\.md:1 internal-row-id:/);
  // A path the baseline holds is held by exact path: a sibling with the same words is not.
  edit(root, 'src/a.ts.bak', `// As in ${ROW(12)}.\n`);
  assert.match(tip(root).stderr, /src\/a\.ts\.bak:1 internal-row-id:/);
});

test('the baseline refuses a changed reference text in a deferred file', () => {
  const root = baselineRepo();
  edit(root, 'src/a.ts', `// As in ${ROW(15)}.\nexport const a = 1;\n`);
  const out = tip(root);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /1 grown and 1 shrunk/);
  assert.ok(out.stderr.includes(`src/a.ts internal-row-id [${ROW(15)}]: 1 found, 0 recorded`), out.stderr);
  // The write mode does not take the new text in either.
  const before = readPending(root);
  const write = writePending(root);
  assert.equal(write.status, 1);
  assert.match(write.stderr, /the write mode only lowers or drops; refused/);
  assert.equal(readPending(root), before);
});

test('removal: fewer than recorded fails with the instruction, and the write mode lowers and drops', () => {
  const root = baselineRepo({ 'docs/two.md': `${ROW(16)} and ${ROW(16)}; ${ROW(17)}.\n` });
  assert.equal(writePending(root, '--add', 'docs/two.md', '--reason', 'Held too.').status, 0);
  edit(root, 'docs/two.md', `${ROW(16)}.\n`);
  edit(root, 'src/a.ts', 'export const a = 1;\n');
  const out = tip(root);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /0 grown and 3 shrunk/);
  assert.ok(out.stderr.includes('run node scripts/check-packed-hygiene.mjs --write-pending'), out.stderr);
  const write = writePending(root);
  assert.equal(write.status, 0, write.stderr);
  assert.match(write.stdout, /wrote scripts\/public-source-pending\.json \(2 files, 2 occurrences\)/);
  assert.deepEqual(
    loadBaseline(root).map((e) => [e.path, e.findings.map((f) => [f.text, f.count])]),
    [
      ['docs/held.md', [[ROW(11), 1]]],
      ['docs/two.md', [[ROW(16), 1]]],
    ],
  );
  assert.equal(tip(root).status, 0);
});

test('the write mode never adds: growth, unlisted files and listed files are refused or left out', () => {
  const root = baselineRepo();
  edit(root, 'docs/held.md', `Moved in ${ROW(11)}.\nAlso ${ROW(13)}.\n`);
  const before = readPending(root);
  const grown = writePending(root);
  assert.equal(grown.status, 1);
  assert.ok(
    grown.stderr.includes(`docs/held.md internal-row-id [${ROW(13)}]: 1 found, 0 recorded`),
    grown.stderr,
  );
  assert.equal(readPending(root), before);
  // A new file is not taken in without --add; the tip check still refuses it.
  edit(root, 'docs/held.md', `Moved in ${ROW(11)}.\n`);
  edit(root, 'docs/new.md', `${ROW(18)}\n`);
  assert.equal(writePending(root).status, 0);
  assert.equal(readPending(root), before);
  assert.equal(tip(root).status, 1);
  // --add is explicit: it needs a reason, admits only files not listed, and only with findings.
  assert.equal(writePending(root, '--add', 'docs/new.md').status, 1);
  assert.match(writePending(root, '--add', 'docs/held.md', '--reason', 'r').stderr, /already listed/);
  assert.match(writePending(root, '--add', 'docs/clean.md', '--reason', 'r').stderr, /no finding to add/);
  assert.equal(writePending(root, '--reason', 'r').status, 2);
  assert.equal(readPending(root), before);
  assert.equal(writePending(root, '--add', 'docs/new.md', '--reason', 'Held.').status, 0);
  assert.equal(tip(root).status, 0);
});

test('the baseline is validated strictly and is the one path the tip check skips besides NOTICE', () => {
  const root = baselineRepo();
  const good = JSON.parse(readPending(root));
  // Each case changes one thing in the written baseline, kept in the written layout.
  const first = (v) => v.files[0];
  const finding = (v) => v.files[0].findings[0];
  const cases = [
    ...['docs/', 'docs/*.md', '/abs.md', '../up.md', 'a/./b.md', ''].map((path) => [
      (v) => (first(v).path = path),
      /an exact relative file path/,
    ]),
    [(v) => (first(v).path = PENDING_FILE), /cannot list itself/],
    [(v) => (first(v).until = 'never'), /exactly the fields path, reason, findings/],
    [(v) => (finding(v).line = 1), /exactly the fields rule, text, count/],
    [(v) => (v.extra = 1), /exactly the fields \$comment, files/],
    [(v) => (v.$comment = 'Edited.'), /not the written one/],
    [(v) => (first(v).reason = 'two\nlines'), /one-line reason/],
    [(v) => (first(v).reason = `Held, see ${ROW(19)}.`), /reason carries a reference/],
    [(v) => (finding(v).rule = 'no-such-rule'), /is not a process rule/],
    [(v) => (finding(v).text = 'plain words'), /is not a match of internal-row-id/],
    [(v) => (finding(v).count = 0), /at least 1/],
    [(v) => (first(v).findings = []), /at least one finding/],
    [(v) => v.files.reverse(), /not in canonical form/],
    [(v) => v.files.push(structuredClone(v.files[1])), /listed twice/],
    [(v) => first(v).findings.push(structuredClone(finding(v))), /lists a finding twice/],
  ];
  for (const [mutate, error] of cases) {
    const value = structuredClone(good);
    mutate(value);
    writeFileSync(join(root, PENDING_FILE), `${JSON.stringify(value, null, 2)}\n`);
    assert.throws(() => loadBaseline(root), error, String(mutate));
  }
  writeFileSync(join(root, PENDING_FILE), JSON.stringify(good));
  assert.throws(() => loadBaseline(root), /not in canonical form/);
  // The baseline itself is not read by the tip check (it lists the refused words); the same name
  // anywhere else is.
  edit(root, PENDING_FILE, `${JSON.stringify(good, null, 2)}\n`);
  edit(root, 'docs/public-source-pending.json', `"${ROW(11)}"\n`);
  assert.deepEqual(
    scanTracked(root).findings.map((f) => f.file),
    ['docs/held.md', 'docs/public-source-pending.json', 'src/a.ts'],
  );
  assert.deepEqual([...TRACKED_EXCEPTIONS], ['NOTICE']);
});

test('the repository baseline is valid, lists exact files only and is in no package', () => {
  const root = join(dirname(guard), '..');
  const files = loadBaseline(root);
  assert.ok(files.length > 0);
  for (const { path } of files) assert.ok(!path.endsWith('/'), path);
  // No package's files list can include the baseline: none packs scripts/.
  for (const dir of ['.', 'adapters/mcp', 'adapters/openclaw', 'create-agent']) {
    const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    assert.ok(Array.isArray(manifest.files), `${dir} has a files list`);
    for (const entry of manifest.files) assert.ok(!/^\.?\/?scripts/.test(entry), `${dir} packs ${entry}`);
  }
});

test('the message check reads only the commits in base..head, and refuses a process reference there', () => {
  const root = mkdtempSync(join(work, 'messages-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  git('init', '--quiet');
  // Merged history carrying a reference: outside the range, so never read.
  git('commit', '--quiet', '--allow-empty', '-m', `old: ${INTERNAL['internal-signer']}`);
  const base = git('rev-parse', 'HEAD');
  git('commit', '--quiet', '--allow-empty', '-m', 'docs: say the change\n\nPlain body.');
  const clean = git('rev-parse', 'HEAD');
  assert.deepEqual(scanMessages(`${base}..${clean}`, root), { commits: 1, findings: [] });
  git('commit', '--quiet', '--allow-empty', '-m', `fix: the change\n\nAs in ${INTERNAL['internal-row-id']}`);
  const head = git('rev-parse', 'HEAD');
  const { commits, findings } = scanMessages(`${base}..${head}`, root);
  assert.equal(commits, 2);
  assert.deepEqual(
    findings.map((f) => [f.file, f.line, f.rule]),
    [[`commit ${git('rev-parse', '--short', head)}`, 3, 'internal-row-id']],
  );
  const run = (...args) => spawnSync(process.execPath, [guard, ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(run('--messages', `${base}..${clean}`).status, 0);
  const failed = run('--messages', `${base}..${head}`);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /public-source: FAIL \(2 commit messages, 1 findings\)/);
  // No range, no read of the whole history.
  assert.throws(() => scanMessages(head, root), /a commit range base\.\.head is required/);
  assert.equal(run('--messages').status, 2);
});

test('the check and this self-test pass the tip check they define', () => {
  const root = join(dirname(guard), '..');
  const own = scanTracked(root).findings.filter((f) =>
    ['scripts/check-packed-hygiene.mjs', 'scripts/test-packed-hygiene.mjs'].includes(f.file),
  );
  assert.deepEqual(own, [], own.map(formatFinding).join('\n'));
});

for (const path of [
  'dist/index.js.map',
  'dist/index.d.ts.map',
  'test/unit.js',
  'tests/fixtures/a.json',
  'dist/__tests__/x.js',
  'fixture/body.json',
  'spec/receipt.md',
  'dist/client.test.js',
  'dist/client.spec.mjs',
]) {
  test(`path ${path} fails`, () => {
    const { findings } = checkTarball(write({ ...CLEAN, [path]: 'export {};\n' }));
    assert.ok(findings.length > 0);
    assert.ok(findings.every((f) => f.file === path && f.line === 0));
    assert.ok(findings.some((f) => PATH_RULES.some((rule) => rule.id === f.rule)));
  });
}

for (const [url, host] of [
  ['https://sess-preview.preview.sess.si/v1', 'sess-preview.preview.sess.si'],
  ['https://sess-api-abc12.ondigitalocean.app', 'sess-api-abc12.ondigitalocean.app'],
  ['https://api.sigstage.dev/', 'api.sigstage.dev'],
  ['https://staging.example.org/', 'staging.example.org'],
  ['http://db.internal:5432', 'db.internal'],
  ['http://build-mac.local/', 'build-mac.local'],
  ['https://user:pass@unlisted.example.net:8443/x', 'unlisted.example.net'],
  ['https://API.EXAMPLE.NET/', 'api.example.net'],
  ['https://evil.json-schema.org/draft/2020-12/schema', 'evil.json-schema.org'],
  ['https://json-schema.org.example.com/draft/2020-12/schema', 'json-schema.org.example.com'],
  ['https://json-schema.com/draft/2020-12/schema', 'json-schema.com'],
]) {
  test(`URL host ${host} fails`, () => {
    const { findings } = checkTarball(write({ ...CLEAN, 'dist/hosts.js': `fetch('${url}');\n` }));
    const hosts = findings.filter((f) => f.rule === 'non-public-host');
    assert.equal(hosts.length, 1, findings.map(formatFinding).join('\n'));
    assert.equal(hosts[0].match, host);
    assert.equal(hosts[0].file, 'dist/hosts.js');
    assert.equal(hosts[0].line, 1);
  });
}

test('the JSON Schema dialect identifier passes', () => {
  const line = `const dialect = 'https://json-schema.org/draft/2020-12/schema';\n`;
  const { findings } = checkTarball(write({ ...CLEAN, 'dist/schema.js': line }));
  assert.deepEqual(findings, [], findings.map(formatFinding).join('\n'));
});

// URL userinfo is refused whatever the host, and never echoed.
const USERINFO = [
  ['https', 'synthetic-user', `pw${r(20)}`, 'api.sess.si/v1/sessions'],
  ['https', 'x-access-token', ['gh', 's_', r(36)].join(''), 'github.com/w1991e/sess-sdk.git'],
  ['git+https', 'token', `t${r(30)}`, 'github.com/w1991e/sess-sdk.git'],
  ['http', 'admin', `p${r(12)}#frag`, 'localhost:8080/'],
  ['https', `only${r(16)}`, '', 'registry.npmjs.org/'],
].map(([scheme, user, pass, rest]) => {
  const userinfo = pass ? `${user}:${pass}` : user;
  return { url: `${scheme}://${userinfo}@${rest}`, secret: pass || user };
});
for (const { url, secret } of USERINFO) {
  test(`URL userinfo fails without echoing it (${url.slice(0, url.indexOf('://'))})`, () => {
    const { findings } = checkTarball(write({ ...CLEAN, 'dist/remote.js': `\nfetch('${url}');\n` }));
    assert.deepEqual(
      findings.filter((f) => f.rule === 'url-userinfo').map((f) => [f.file, f.line]),
      [['dist/remote.js', 2]],
    );
    const printed = findings.map(formatFinding).join('\n');
    assert.ok(!printed.includes(secret) && !printed.includes(secret.slice(-12)), printed);
  });
}

test('words and prose near the key prefixes pass', () => {
  const prose = [
    'Each task-runner, desk-check and risk-free mask-based flow is ordinary text.',
    'Keys start with sk- or sk-ant- or sk-proj-; never paste one here.',
    'Set ANTHROPIC_API_KEY=sk-ant-... and OPENAI_API_KEY=sk-... in your shell.',
    'The OpenRouter label sk-or-v1-abc...xyz is a placeholder; AIza is a Google prefix.',
    `A scikit-learn sk-learn-compatible name, sk-${'abcdefghijklmnopqrstuvwxyzabcdefgh'} (letters only).`,
    'Contact: someone@example.com; npm i @sess.si/sdk; see https://github.com/w1991e/sess-sdk?ref=main.',
    // Not a short-link token: /n/ then a run of 21 characters, too short to hold one.
    `Paths /n/${r(21)} and /n/${r(21)}/x are not short links.`,
  ].join('\n');
  const { findings } = checkTarball(write({ ...CLEAN, 'README.md': prose }));
  assert.deepEqual(findings, [], findings.map(formatFinding).join('\n'));
});

test('the CLI exits 1 for every model-provider key shape and URL userinfo, printing none', () => {
  const rules = ['anthropic-key', 'openai-key', 'openai-legacy-key', 'openrouter-key', 'google-api-key'];
  const values = rules.map((rule) => SECRETS[rule]);
  const lines = [...values.map((v) => `const k = '${v}';`), `fetch('${USERINFO[0].url}');`];
  const path = write({ ...CLEAN, 'dist/leak.js': lines.join('\n') });
  const out = spawnSync(process.execPath, [guard, path], { encoding: 'utf8' });
  assert.equal(out.status, 1);
  for (const [i, rule] of [...rules, 'url-userinfo'].entries())
    assert.match(out.stderr, new RegExp(`dist/leak\\.js:${i + 1} ${rule}:`));
  for (const secret of [...values, USERINFO[0].secret])
    assert.ok(
      !out.stderr.includes(secret.slice(-12)) && !out.stdout.includes(secret.slice(-12)),
      'a credential value was printed',
    );
});

test('the CLI exits 1 listing file:line and never the credential', () => {
  const secret = SECRETS['sess-credential'];
  const path = write({
    ...CLEAN,
    'dist/leak.js': `const k = '${secret}';\nconst d = '${j('DO', 'CS/x')}';\n`,
  });
  const out = spawnSync(process.execPath, [guard, path], { encoding: 'utf8' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /dist\/leak\.js:1 sess-credential/);
  assert.match(out.stderr, /dist\/leak\.js:2 internal-docs/);
  assert.ok(!out.stderr.includes(secret) && !out.stdout.includes(secret));
  const clean = spawnSync(process.execPath, [guard, write(CLEAN)], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /PASS/);
});

test('reads npm pack output, including long paths', () => {
  const pkg = join(work, 'npm-package');
  const deep = `dist/${'nested-directory-name/'.repeat(6)}module-with-a-long-file-name.js`;
  mkdirSync(join(pkg, dirname(deep)), { recursive: true });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: 'packed-hygiene-fixture', version: '1.0.0', files: ['dist/'] }),
  );
  writeFileSync(join(pkg, deep), 'export const x = 1;\n//# sourceMappingURL=x.js.map\n');
  const npm = process.env.npm_execpath
    ? [process.execPath, [process.env.npm_execpath]]
    : [process.platform === 'win32' ? 'npm.cmd' : 'npm', []];
  const [packed] = JSON.parse(
    execFileSync(npm[0], [...npm[1], 'pack', '--json', '--ignore-scripts', '--pack-destination', pkg], {
      cwd: pkg,
      encoding: 'utf8',
    }),
  );
  const tarball = join(pkg, packed.filename);
  const paths = readTarball(readFileSync(tarball)).map((e) => e.path);
  assert.ok(paths.includes(deep), paths.join(', '));
  const { findings } = checkTarball(tarball);
  assert.deepEqual(
    findings.map((f) => [f.file, f.line, f.rule]),
    [[deep, 2, 'source-map-comment']],
  );
});
