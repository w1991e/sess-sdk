import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CATALOG_PATHS,
  INDEX_PATH,
  LISTING_PATH,
  SKILL_ENTRY_TYPE,
  WORKFLOWS_DIR,
  adopt,
  adopted,
  checkSkills,
  digestOf,
  expectedSkills,
  failure,
  readRepository,
  skillPath,
  summary,
  webSkillProblems,
} from './check-skill.mjs';

const ORIGIN = 'https://sess.si';
const SENDER = 'ask-a-person-with-sess';
const RECEIVER = 'answer-a-link-with-sess';
const bytesOf = (name, body = 'Synthetic skill') => Buffer.from(`---\nname: ${name}\n---\n\n# ${body}\n`);
const sender = bytesOf(SENDER);
const receiver = bytesOf(RECEIVER);
const urlOf = (name) => `${ORIGIN}${skillPath(name)}`;

/** Two published skills, each with its copy. */
const both = {
  origin: ORIGIN,
  skills: [
    { name: SENDER, url: urlOf(SENDER), copy: `skills/${SENDER}/SKILL.md` },
    { name: RECEIVER, url: urlOf(RECEIVER), copy: `skills/${RECEIVER}/SKILL.md` },
  ],
  locals: new Map([
    [SENDER, sender],
    [RECEIVER, receiver],
  ]),
};

const entry = (name, bytes, over = {}) => ({
  name,
  type: 'skill-md',
  description: 'synthetic',
  url: urlOf(name),
  digest: digestOf(bytes),
  ...over,
});
const index = (...entries) =>
  JSON.stringify({ $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json', skills: entries });
const catalog = (...names) =>
  JSON.stringify({
    specVersion: '0.9',
    entries: [
      {
        identifier: 'urn:air:sess.si:sess:mcp',
        type: 'application/mcp-server-card+json',
        url: 'https://mcp.sess.si/mcp/server-card',
      },
      ...names.map((n) => ({
        identifier: `urn:air:sess.si:${n}:skill`,
        type: SKILL_ENTRY_TYPE,
        url: urlOf(n),
      })),
    ],
  });
const notFound = [404, '<!doctype html><title>Not found</title>'];

/** Every address served as it should be for the given skills. */
function served(names, bytes = { [SENDER]: sender, [RECEIVER]: receiver }) {
  const routes = {
    [`${ORIGIN}${INDEX_PATH}`]: [200, index(...names.map((n) => entry(n, bytes[n])))],
    ...Object.fromEntries(CATALOG_PATHS.map((p) => [`${ORIGIN}${p}`, [200, catalog(...names)]])),
  };
  for (const n of names) routes[urlOf(n)] = [200, bytes[n]];
  return routes;
}

/** A fake fetch answering each URL with [status, body]; it records every GET. */
function fake(routes, calls = []) {
  return async (url, init) => {
    assert.equal(init.redirect, 'manual');
    calls.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected GET ${url}`);
    if (route instanceof Error) throw route;
    const [status, body] = route;
    return new Response(status === 204 || status === 304 ? null : body, { status });
  };
}

const run = (routes, set = both, calls) =>
  checkSkills({
    origin: set.origin,
    skills: set.skills,
    awaiting: set.awaiting,
    locals: set.locals,
    fetch: fake(routes, calls),
  });

const listingOf = async () => JSON.parse(await readFile(LISTING_PATH, 'utf8'));
const filesOf = (listing) => listing.providers.agentPlugin.skills.files;

// Changed (28 Dec 2026: all five workflows are public web skills): each copy's digest is
// recorded beside its path in listing.json (published.digests), where it was written out here for two.
// Both still are what production has served since deploy 54, 28 Dec 2026 UTC.
test('the repository covers every plugin workflow, and each copy is the recorded file', async () => {
  assert.deepEqual(webSkillProblems(await listingOf(), readRepository()), []);
});

test('the plugin’s workflows are read from its folders: one with no web skill fails, whatever else holds', async () => {
  const listing = await listingOf();
  const repository = readRepository();
  assert.equal(repository.workflows.length, 5);
  for (const [i, workflow] of repository.workflows.entries()) {
    const at = filesOf(listing).findIndex((f) => f.name === workflow);
    const name = filesOf(listing)[at].published.name;
    // Its mapping removed, and its copy with it: every remaining file is consistent.
    const copies = new Map([...repository.copies].filter(([n]) => n !== name));
    const unmapped = structuredClone(listing);
    delete filesOf(unmapped)[at].published;
    const missing = [
      `${workflow}: a plugin workflow with no public web skill; give it published.name in ${LISTING_PATH}`,
    ];
    assert.deepEqual(webSkillProblems(unmapped, { ...repository, copies }), missing, `mapping ${i}`);
    // Its whole declaration removed: the folder still counts.
    const undeclared = structuredClone(listing);
    filesOf(undeclared).splice(at, 1);
    assert.deepEqual(webSkillProblems(undeclared, { ...repository, copies }), missing, `entry ${i}`);
  }
  // A sixth folder, declared nowhere; and a declared skill with no folder.
  const sixth = { ...repository, workflows: [...repository.workflows, 'a-new-workflow'] };
  assert.match(
    webSkillProblems(listing, sixth).join('\n'),
    /^a-new-workflow: a plugin workflow with no public/,
  );
  const fewer = { ...repository, workflows: repository.workflows.slice(1) };
  assert.match(webSkillProblems(listing, fewer).join('\n'), /declared, with no folder/);
  assert.match(webSkillProblems(listing, { ...repository, workflows: [] })[0], /no plugin workflow found/);
});

test('the folders are read from disk, and a stray copy is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sess-web-skills-'));
  try {
    await mkdir(join(root, WORKFLOWS_DIR, 'only-here'), { recursive: true });
    await mkdir(join(root, 'skills', 'stray'), { recursive: true });
    const found = readRepository(root);
    assert.deepEqual(found.workflows, ['only-here']);
    assert.deepEqual([...found.copies], [['stray', undefined]]);
    const problems = webSkillProblems(await listingOf(), found).join('\n');
    assert.match(problems, /only-here: a plugin workflow with no public web skill/);
    assert.match(problems, /skills\/stray: a copy of no declared web skill/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a published skill needs its copy and digest; an awaited one can have neither', async () => {
  const listing = await listingOf();
  const repository = readRepository();
  const problems = (change, copies = repository.copies) => {
    const next = structuredClone(listing);
    change(filesOf(next).find((f) => f.published.name === RECEIVER).published);
    return webSkillProblems(next, { ...repository, copies }).join('\n');
  };
  const without = new Map([...repository.copies].filter(([n]) => n !== RECEIVER));
  assert.match(
    problems(() => {}, without),
    /answer-a-link-with-sess: published on production with no copy at/,
  );
  assert.match(
    problems((p) => delete p.copies),
    /published on production with no copy at/,
  );
  assert.match(
    problems((p) => delete p.digests),
    /published.digests has undefined/,
  );
  const edited = new Map(repository.copies).set(RECEIVER, receiver);
  assert.match(
    problems(() => {}, edited),
    /published.digests has sha256:/,
  );
  const other = new Map(repository.copies).set(RECEIVER, sender);
  assert.match(
    problems((p) => (p.digests.production = digestOf(sender)), other),
    /header has another name/,
  );
  // A deployment left out of both lists, or in both, is not silently skipped.
  assert.match(
    problems((p) => (p.on = ['production'])),
    /preview must be in exactly one of/,
  );
  assert.match(
    problems((p) => (p.awaiting = ['production'])),
    /production must be in exactly one of/,
  );
  // A copy committed before production serves it, a placeholder included.
  const await_ = (p) => {
    p.on = ['preview'];
    p.awaiting = ['production'];
  };
  assert.match(problems(await_), /not published on production yet, so it can have no copy or digest/);
  assert.match(
    problems((p) => {
      await_(p);
      delete p.copies;
      delete p.digests;
    }),
    /not published on production yet/,
  );
  assert.match(
    problems((p) => (p.name = SENDER)),
    /the web skill of two workflows/,
  );
});

/** Both published, and a third mapped and awaited. */
const THIRD = 'synthetic-third-with-sess';
const third = bytesOf(THIRD);
const waiting = { ...both, awaiting: [{ name: THIRD, url: urlOf(THIRD) }] };
const bytes3 = { [SENDER]: sender, [RECEIVER]: receiver, [THIRD]: third };

test('an awaited skill is pending, named with its address, and never a match', async () => {
  const r = await run({ ...served([SENDER, RECEIVER]), [urlOf(THIRD)]: notFound }, waiting);
  assert.equal(r.outcome, 'pending');
  assert.deepEqual([r.matched, r.pending, r.failed], [[SENDER, RECEIVER], [THIRD], []]);
  assert.ok(r.lines.includes(`${THIRD}: mapped, not yet published at ${urlOf(THIRD)}`));
  assert.ok(!r.lines.some((l) => l.startsWith(`${THIRD}: matches`)));
  assert.equal(
    summary('production', r),
    'NOT COMPLETE: 2 of 3 public skills verified on production; 1 mapped, not yet published.',
  );
  assert.equal(
    summary('production', { matched: [SENDER], pending: [] }),
    'All 1 public skills verified on production.',
  );
  // A published skill's fault is still a failure while another is awaited.
  const broken = await run(
    { ...served([SENDER, RECEIVER]), [urlOf(THIRD)]: notFound, [urlOf(SENDER)]: notFound },
    waiting,
  );
  assert.equal(broken.outcome, 'fail');
  assert.deepEqual(broken.failed, [SENDER]);
});

test('an awaited skill found in any one place fails until it is adopted, naming only it', async () => {
  const before = { ...served([SENDER, RECEIVER]), [urlOf(THIRD)]: notFound };
  const after = served([SENDER, RECEIVER, THIRD], bytes3);
  for (const url of [urlOf(THIRD), `${ORIGIN}${INDEX_PATH}`, ...CATALOG_PATHS.map((p) => `${ORIGIN}${p}`)]) {
    const r = await run({ ...before, [url]: after[url] }, waiting);
    assert.equal(r.outcome, 'fail', url);
    assert.deepEqual([r.matched, r.pending, r.failed], [[SENDER, RECEIVER], [], [THIRD]], url);
    assert.match(r.lines.join('\n'), /still in awaiting; run node scripts\/check-skill.mjs with --adopt/);
  }
  // An answer that is not a plain 404 does not show that it is unpublished.
  const r = await run({ ...before, [urlOf(THIRD)]: [500, 'oops'] }, waiting);
  assert.equal(r.outcome, 'fail');
  assert.match(r.lines.join('\n'), /answered 500, expected 404/);
});

/** A declaration with both published and the third awaited on both deployments. */
const declaration = () => ({
  providers: {
    agentPlugin: {
      skills: {
        published: { deployments: { production: ORIGIN, preview: 'https://preview.sess.si' } },
        files: [
          ...[
            [SENDER, sender],
            [RECEIVER, receiver],
          ].map(([name, bytes]) => ({
            name: name.replace('-with-sess', ''),
            published: {
              name,
              on: ['production', 'preview'],
              copies: { production: `skills/${name}/SKILL.md` },
              digests: { production: digestOf(bytes) },
            },
          })),
          { name: 'third', published: { name: THIRD, on: [], awaiting: ['production', 'preview'] } },
        ],
      },
    },
  },
});

test('adopting records an awaited skill’s served bytes and digest, and the coverage then holds', async () => {
  const routes = served([SENDER, RECEIVER, THIRD], bytes3);
  const { listing, files } = await adopt({
    listing: declaration(),
    deployment: 'production',
    locals: both.locals,
    fetch: fake(routes),
  });
  assert.deepEqual([...files], [[`skills/${THIRD}/SKILL.md`, third]]);
  assert.deepEqual(filesOf(listing)[2].published, {
    name: THIRD,
    on: ['production'],
    awaiting: ['preview'],
    copies: { production: `skills/${THIRD}/SKILL.md` },
    digests: { production: digestOf(third) },
  });
  assert.deepEqual(filesOf(listing).slice(0, 2), filesOf(declaration()).slice(0, 2));
  const copies = new Map([...both.locals, [THIRD, third]]);
  const workflows = filesOf(listing).map((f) => f.name);
  assert.deepEqual(webSkillProblems(listing, { workflows, copies }), []);
  const { skills, awaiting } = expectedSkills(listing, 'production');
  const r = await checkSkills({ origin: ORIGIN, skills, awaiting, locals: copies, fetch: fake(routes) });
  assert.equal(r.outcome, 'match');
  await assert.rejects(adopt({ listing, deployment: 'production', locals: copies }), /no skill is awaited/);
});

test('adopting writes nothing unless the awaited skill is served, indexed by digest and in both catalogs', async () => {
  const routes = served([SENDER, RECEIVER, THIRD], bytes3);
  const refused = (over, message) =>
    assert.rejects(
      adopt({
        listing: declaration(),
        deployment: 'production',
        locals: both.locals,
        fetch: fake({ ...routes, ...over }),
      }),
      message,
    );
  await refused({ [urlOf(THIRD)]: notFound }, /^Error: nothing written:\n.*answered 404/);
  await refused({ [urlOf(THIRD)]: [200, bytesOf(THIRD, 'Altered')] }, /its index entry's digest is/);
  await refused(
    { [`${ORIGIN}${INDEX_PATH}`]: served([SENDER, RECEIVER])[`${ORIGIN}${INDEX_PATH}`] },
    /does not list it/,
  );
  for (const p of CATALOG_PATHS)
    await refused({ [`${ORIGIN}${p}`]: [200, catalog(SENDER, RECEIVER)] }, /lists it nowhere/);
  const misnamed = served([SENDER, RECEIVER, THIRD], { ...bytes3, [THIRD]: sender });
  await refused(misnamed, /header has another name/);
  // A published skill that differs is left for the ordinary check, and does not hold the new one back.
  const changed = served([SENDER, RECEIVER, THIRD], { ...bytes3, [SENDER]: bytesOf(SENDER, 'Newer') });
  const done = await adopt({
    listing: declaration(),
    deployment: 'production',
    locals: both.locals,
    fetch: fake(changed),
  });
  assert.deepEqual([...done.files.keys()], [`skills/${THIRD}/SKILL.md`]);
  // It says so: what is left is that skill's two edits, its copy and the digest production serves.
  const newer = digestOf(bytesOf(SENDER, 'Newer'));
  const edits = new RegExp(
    `${SENDER}: replace skills/${SENDER}/SKILL.md .* set its published.digests.production in ${LISTING_PATH} to ${newer}`,
  );
  const said = adopted('production', done);
  assert.match(said, /Not finished: .* --complete fails until these match too:/);
  assert.match(said, edits);
  assert.ok(!said.includes(RECEIVER) && !said.includes(THIRD));
  // The ordinary check's failure names the same two edits, and --adopt for an awaited skill only.
  const r = await run(changed, waiting);
  const failed = failure('production', r, waiting.awaiting);
  assert.match(failed, edits);
  assert.match(
    failed,
    new RegExp(`\\n${THIRD}: once served and listed everywhere, run .* production --adopt\\.$`),
  );
  // A published skill that is not served at all is no copy to refresh.
  const gone = await adopt({
    listing: declaration(),
    deployment: 'production',
    locals: both.locals,
    fetch: fake({ ...routes, [urlOf(SENDER)]: notFound }),
  });
  assert.match(adopted('production', gone), new RegExp(`\\n${SENDER}: run .* to see what differs\\.$`));
  assert.match(adopted('production', { unmatched: [], changed: [] }), /, then run .* --complete\.$/);
});

test('adopting retries a failed GET, never a status', async () => {
  const routes = served([SENDER, RECEIVER, THIRD], bytes3);
  const options = { listing: declaration(), deployment: 'production', locals: both.locals, pause: 0 };
  const calls = [];
  const answered = fake({ ...routes, [urlOf(THIRD)]: notFound }, calls);
  await assert.rejects(adopt({ ...options, fetch: answered }), /answered 404/);
  assert.equal(calls.filter((url) => url === urlOf(THIRD)).length, 1);
  let failures = 2;
  const flaky = (url, init) => {
    if (url === urlOf(THIRD) && failures-- > 0) throw new TypeError('fetch failed');
    return fake(routes)(url, init);
  };
  assert.equal((await adopt({ ...options, fetch: flaky })).files.size, 1);
  failures = 3;
  await assert.rejects(adopt({ ...options, fetch: flaky }), /fetch failed/);
});

test('the command: --complete exits 1 while a skill is awaited and 0 once every one matches', async () => {
  // The script itself, in a synthetic repository, with a synthetic production.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sess-web-skills-')));
  try {
    const put = async (path, bytes) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), bytes);
    };
    await put('scripts/fetch.mjs', '');
    await copyFile(
      fileURLToPath(new URL('./check-skill.mjs', import.meta.url)),
      join(root, 'scripts/check-skill.mjs'),
    );
    for (const f of filesOf(declaration())) await put(`${WORKFLOWS_DIR}/${f.name}/SKILL.md`, 'synthetic');
    for (const [name, bytes] of both.locals) await put(`skills/${name}/SKILL.md`, bytes);
    const command = async (listing, routes, ...args) => {
      await put(LISTING_PATH, JSON.stringify(listing));
      const texts = Object.entries(routes).map(([url, [status, body]]) => [url, [status, String(body)]]);
      await put(
        'scripts/fetch.mjs',
        `const routes = new Map(${JSON.stringify(texts)});\n` +
          'globalThis.fetch = async (url) => {\n' +
          '  const [status, body] = routes.get(url);\n' +
          '  return new Response(body, { status });\n};\n',
      );
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(join(root, 'scripts/fetch.mjs')).href,
          join(root, 'scripts/check-skill.mjs'),
          ...args,
        ],
        { encoding: 'utf8', env: {} },
      );
      return [child.status, child.stdout + child.stderr];
    };

    const before = { ...served([SENDER, RECEIVER]), [urlOf(THIRD)]: notFound };
    let [status, text] = await command(declaration(), before, 'production', '--complete');
    assert.equal(status, 1, text);
    assert.match(text, /NOT COMPLETE: 2 of 3 public skills verified on production/);
    // Without the flag the same state is a warning for the daily run, not a failure.
    [status, text] = await command(declaration(), before);
    assert.equal(status, 0, text);
    assert.match(text, /NOT COMPLETE: 2 of 3/);

    const after = served([SENDER, RECEIVER, THIRD], bytes3);
    const { listing } = await adopt({
      listing: declaration(),
      deployment: 'production',
      locals: both.locals,
      fetch: fake(after),
    });
    await put(`skills/${THIRD}/SKILL.md`, third);
    [status, text] = await command(listing, after, 'production', '--complete');
    assert.equal(status, 0, text);
    assert.match(text, /All 3 public skills verified on production\./);
    // One published skill that differs fails it too.
    const changed = served([SENDER, RECEIVER, THIRD], { ...bytes3, [SENDER]: bytesOf(SENDER, 'Newer') });
    [status, text] = await command(listing, changed, 'production', '--complete');
    assert.equal(status, 1, text);
    assert.match(text, /failed: ask-a-person-with-sess\)\. To do:\n.*published\.digests\.production/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the expected set per deployment comes from the bundle’s skill declaration, and flips with it', async () => {
  const listing = await listingOf();
  // Changed (28 Dec 2026): every plugin skill is expected or awaited on each deployment, where
  // two were expected and nothing said the rest were missing. This holds before and after --adopt.
  for (const [deployment, origin] of [
    ['production', 'https://sess.si'],
    ['preview', 'https://preview.sess.si'],
  ]) {
    const { origin: got, skills, awaiting } = expectedSkills(listing, deployment);
    assert.equal(got, origin);
    assert.deepEqual(
      [...skills, ...awaiting].map((s) => s.name).sort(),
      filesOf(listing)
        .map((f) => f.published.name)
        .sort(),
    );
    for (const s of [...skills, ...awaiting]) assert.equal(s.url, `${origin}${skillPath(s.name)}`);
    for (const s of skills)
      assert.equal(s.copy, deployment === 'production' ? `skills/${s.name}/SKILL.md` : undefined);
    for (const name of [SENDER, RECEIVER]) assert.ok(skills.some((s) => s.name === name));
  }
  // The flip: with preview out of the receiver's `on`, the same check expects it on production only.
  const after = structuredClone(listing);
  const answer = after.providers.agentPlugin.skills.files.find((f) => f.name === 'answer-a-link');
  assert.equal(answer.published.name, RECEIVER);
  assert.deepEqual(answer.published.on, ['production', 'preview']);
  answer.published.on = ['production'];
  const has = (deployment, name) => expectedSkills(after, deployment).skills.some((s) => s.name === name);
  assert.ok(has('production', SENDER) && has('production', RECEIVER));
  assert.ok(has('preview', SENDER) && !has('preview', RECEIVER));
  // A declaration naming an unknown deployment, or a name twice, is refused.
  const unknown = structuredClone(after);
  unknown.providers.agentPlugin.skills.files.find((f) => f.name === 'answer-a-link').published.on = [
    'staging',
  ];
  assert.throws(() => expectedSkills(unknown, 'production'), /unknown deployment staging/);
  assert.throws(() => expectedSkills(listing, 'staging'), /no origin/);
});

test('every expected skill served and listed in the index and both catalogs matches', async () => {
  const calls = [];
  const r = await run(served([SENDER, RECEIVER]), both, calls);
  assert.equal(r.outcome, 'match');
  assert.deepEqual(r.matched, [SENDER, RECEIVER]);
  // Each file was fetched at its exact path, the receiver's too.
  assert.ok(calls.includes(urlOf(SENDER)) && calls.includes(urlOf(RECEIVER)));
  for (const p of CATALOG_PATHS) assert.ok(calls.includes(`${ORIGIN}${p}`));
});

test('review fixture 1: an empty index with the sender file still reachable fails', async () => {
  // Before this change it returned a match.
  const sole = { ...both, skills: both.skills.slice(0, 1) };
  const routes = { ...served([SENDER]), [`${ORIGIN}${INDEX_PATH}`]: [200, index()] };
  const r = await run(routes, sole);
  assert.equal(r.outcome, 'fail');
  assert.deepEqual(r.failed, [SENDER]);
  assert.match(r.lines.join('\n'), /ask-a-person-with-sess: .*index.json does not list it/);
});

test('review fixture 2: a valid sender and a bad receiving digest fail, naming the receiver', async () => {
  // Before this change it returned a match, and the receiving file was never requested.
  const calls = [];
  const routes = { ...served([SENDER, RECEIVER]), [urlOf(RECEIVER)]: [200, bytesOf(RECEIVER, 'Altered')] };
  const r = await run(routes, both, calls);
  assert.equal(r.outcome, 'fail');
  assert.deepEqual(r.failed, [RECEIVER]);
  assert.deepEqual(r.matched, [SENDER]);
  assert.ok(calls.includes(urlOf(RECEIVER)));
  assert.match(r.lines.join('\n'), /answer-a-link-with-sess: .*serves sha256:/);
  assert.match(r.lines.join('\n'), /ask-a-person-with-sess: matches/);
});

test('a missing index entry, an unreachable file or an altered index digest of any one skill fails, naming it', async () => {
  const cases = [
    [
      'missing entry',
      { [`${ORIGIN}${INDEX_PATH}`]: [200, index(entry(SENDER, sender))] },
      /does not list it/,
    ],
    ['file 404', { [urlOf(RECEIVER)]: notFound }, /answered 404, expected 200/],
    ['file 500', { [urlOf(RECEIVER)]: [500, 'oops'] }, /answered 500, expected 200/],
    ['file redirect', { [urlOf(RECEIVER)]: [302, ''] }, /answered 302, expected 200/],
    [
      'index digest',
      { [`${ORIGIN}${INDEX_PATH}`]: [200, index(entry(SENDER, sender), entry(RECEIVER, sender))] },
      /index entry's digest is sha256:/,
    ],
    [
      'catalog misses it',
      { [`${ORIGIN}${CATALOG_PATHS[1]}`]: [200, catalog(SENDER)] },
      /ai-catalog.json lists it nowhere/,
    ],
    [
      'catalog twice',
      { [`${ORIGIN}${CATALOG_PATHS[0]}`]: [200, catalog(SENDER, RECEIVER, RECEIVER)] },
      /ard.json lists it 2 times/,
    ],
  ];
  for (const [label, override, message] of cases) {
    const r = await run({ ...served([SENDER, RECEIVER]), ...override });
    assert.equal(r.outcome, 'fail', label);
    assert.deepEqual(r.failed, [RECEIVER], label);
    assert.deepEqual(r.matched, [SENDER], label);
    assert.match(r.lines.join('\n'), new RegExp(`${RECEIVER}: .*${message.source}`), label);
  }
});

test('an entry or a catalog skill that is not expected fails; so does a missing catalog', async () => {
  const sole = { ...both, skills: both.skills.slice(0, 1) };
  const extraIndex = {
    ...served([SENDER]),
    [`${ORIGIN}${INDEX_PATH}`]: [200, index(entry(SENDER, sender), entry(RECEIVER, receiver))],
  };
  let r = await run(extraIndex, sole);
  assert.equal(r.outcome, 'fail');
  assert.match(r.lines.join('\n'), /lists answer-a-link-with-sess, which is not expected here/);
  assert.deepEqual(r.matched, [SENDER]);
  r = await run(
    { ...served([SENDER]), [`${ORIGIN}${CATALOG_PATHS[0]}`]: [200, catalog(SENDER, RECEIVER)] },
    sole,
  );
  assert.equal(r.outcome, 'fail');
  assert.match(r.lines.join('\n'), /ard.json: lists a skill at .*answer-a-link-with-sess.*not expected here/);
  for (const p of CATALOG_PATHS) {
    r = await run({ ...served([SENDER]), [`${ORIGIN}${p}`]: notFound }, sole);
    assert.equal(r.outcome, 'fail', p);
    assert.match(r.lines.join('\n'), /answered 404, expected 200/);
  }
});

test('the index entry must be a skill-md at the file’s own address with a sha256 digest', async () => {
  const sole = { ...both, skills: both.skills.slice(0, 1) };
  for (const over of [{ url: 'https://example.test/SKILL.md' }, { type: 'archive' }, { digest: 'md5:00' }]) {
    const routes = {
      ...served([SENDER]),
      [`${ORIGIN}${INDEX_PATH}`]: [200, index(entry(SENDER, sender, over))],
    };
    const r = await run(routes, sole);
    assert.equal(r.outcome, 'fail', JSON.stringify(over));
    assert.deepEqual(r.failed, [SENDER]);
  }
});

test('with no copy for a deployment, the served bytes must equal the index digest', async () => {
  const preview = 'https://preview.sess.si';
  const set = { origin: preview, skills: [{ name: SENDER, url: `${preview}${skillPath(SENDER)}` }] };
  const routes = (servedBytes) => ({
    [`${preview}${INDEX_PATH}`]: [
      200,
      index(entry(SENDER, sender, { url: `${preview}${skillPath(SENDER)}` })),
    ],
    [`${preview}${skillPath(SENDER)}`]: [200, servedBytes],
    ...Object.fromEntries(
      CATALOG_PATHS.map((p) => [
        `${preview}${p}`,
        [
          200,
          JSON.stringify({ entries: [{ type: SKILL_ENTRY_TYPE, url: `${preview}${skillPath(SENDER)}` }] }),
        ],
      ]),
    ),
  });
  // Production's copy, handed over with it, is not this deployment's.
  const locals = new Map([[SENDER, bytesOf(SENDER, 'Production')]]);
  let r = await checkSkills({ ...set, locals, fetch: fake(routes(sender)) });
  assert.equal(r.outcome, 'match');
  assert.match(r.lines.join('\n'), /no copy for this deployment/);
  r = await checkSkills({ ...set, fetch: fake(routes(bytesOf(SENDER, 'Other'))) });
  assert.equal(r.outcome, 'fail');
  assert.deepEqual(r.failed, [SENDER]);
});

test('a skill whose copy is missing fails, never passes on the served bytes alone', async () => {
  const r = await run(served([SENDER, RECEIVER]), { ...both, locals: new Map([[SENDER, sender]]) });
  assert.equal(r.outcome, 'fail');
  assert.deepEqual(r.failed, [RECEIVER]);
  assert.match(r.lines.join('\n'), /no copy at skills\/answer-a-link-with-sess\/SKILL.md/);
});

test('with nothing expected, nothing published skips; anything listed fails', async () => {
  const none = { origin: ORIGIN, skills: [] };
  const empty = {
    [`${ORIGIN}${INDEX_PATH}`]: notFound,
    ...Object.fromEntries(CATALOG_PATHS.map((p) => [`${ORIGIN}${p}`, notFound])),
  };
  assert.equal((await run(empty, none)).outcome, 'skip');
  const r = await run({ ...empty, [`${ORIGIN}${INDEX_PATH}`]: [200, index(entry(SENDER, sender))] }, none);
  assert.equal(r.outcome, 'fail');
});

test('an unreadable index or another status fails, never skips', async () => {
  const sole = { ...both, skills: both.skills.slice(0, 1) };
  for (const [status, body] of [
    [200, 'not json'],
    [200, '{}'],
    [500, 'oops'],
    [301, ''],
    [404, 'gone'],
  ]) {
    const r = await run({ ...served([SENDER]), [`${ORIGIN}${INDEX_PATH}`]: [status, body] }, sole);
    assert.equal(r.outcome, 'fail', `${status} ${body}`);
  }
});

test('a network error is thrown, not passed', async () => {
  await assert.rejects(
    run({ ...served([SENDER, RECEIVER]), [urlOf(RECEIVER)]: new TypeError('fetch failed') }),
  );
});
