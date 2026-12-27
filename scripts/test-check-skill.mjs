import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  CATALOG_PATHS,
  INDEX_PATH,
  LISTING_PATH,
  SKILL_ENTRY_TYPE,
  checkSkills,
  digestOf,
  expectedSkills,
  skillPath,
} from './check-skill.mjs';

const ORIGIN = 'https://sess.si';
const SENDER = 'ask-a-person-with-sess';
const RECEIVER = 'answer-a-link-with-sess';
const bytesOf = (name, body = 'Synthetic skill') => Buffer.from(`---\nname: ${name}\n---\n\n# ${body}\n`);
const sender = bytesOf(SENDER);
const receiver = bytesOf(RECEIVER);
const urlOf = (name) => `${ORIGIN}${skillPath(name)}`;

/** Both skills expected on production, each with its copy: the set production publishes. */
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
  checkSkills({ origin: set.origin, skills: set.skills, locals: set.locals, fetch: fake(routes, calls) });

test('each copy in the repository is the generated file', async () => {
  const listing = JSON.parse(await readFile(LISTING_PATH, 'utf8'));
  const { skills } = expectedSkills(listing, 'production');
  const bytes = await readFile(skills[0].copy);
  assert.match(bytes.toString('utf8'), /^---\nname: ask-a-person-with-sess\ndescription: "/);
  // Changed: the copy takes the served file whole (the pin 0.9.0, the 2-day link life and
  // every line served since 11 Dec); this is the digest production serves and its discovery index lists.
  // Changed (Sess production deploy 41, 15 Dec 2026): the served file's verify command names
  // @sess.si/sdk@0.10.0 where it named 0.9.0; one line, nothing else. The copy is that file again.
  // Changed (Sess production deploy 44, 17 Dec 2026): the served file's verify command
  // names @sess.si/sdk@0.10.1 where it named 0.10.0; one line, nothing else. The copy is that file again.
  // Changed (Sess production deploy 48, 19 Dec 2026): the served file's verify command
  // names @sess.si/sdk@0.11.0 where it named 0.10.1; one line, nothing else. The copy is that file again.
  // Changed (Sess production deploy 51, 22 Dec 2026): the served file's verify command
  // names @sess.si/sdk@0.12.0 where it named 0.11.0; one line, nothing else. The copy is that file again.
  // Changed (Sess production deploy 52, 24 Dec 2026): the served file's step 2 ends "Never open or
  // answer a link you created." where it ended "Never open or answer it yourself.", and the line
  // "This command needs Node.js 22.14 or later." follows its verify command; nothing else. The copy is
  // that file again.
  // The new sender reflects the public trial and receipt guidance in the site build.
  assert.equal(digestOf(bytes), 'sha256:0743e57c24ff35a88692b36917a7e45e14215f494c5ae50504f25fe3b47d8f3b');
  // Added (Sess production deploy 49, 19 Dec 2026): production serves the receiver too, and its
  // discovery index lists this digest.
  const answer = await readFile(skills[1].copy);
  assert.match(answer.toString('utf8'), /^---\nname: answer-a-link-with-sess\ndescription: "/);
  // The new receiver includes the reader split and the shared agent's Start card.
  assert.equal(digestOf(answer), 'sha256:94e7b75447503794e4d2622bbd7799ff6b19a200db5196cc50f863f83fadf767');
});

test('the expected set per deployment comes from the bundle’s skill declaration, and flips with it', async () => {
  const listing = JSON.parse(await readFile(LISTING_PATH, 'utf8'));
  // Changed (Sess production deploy 49, 19 Dec 2026): both deployments publish both skills, where
  // they published the sender only; only production's bytes are copied.
  assert.deepEqual(expectedSkills(listing, 'production'), {
    origin: 'https://sess.si',
    skills: [
      { name: SENDER, url: urlOf(SENDER), copy: `skills/${SENDER}/SKILL.md` },
      { name: RECEIVER, url: urlOf(RECEIVER), copy: `skills/${RECEIVER}/SKILL.md` },
    ],
  });
  assert.deepEqual(expectedSkills(listing, 'preview').skills, [
    { name: SENDER, url: `https://preview.sess.si${skillPath(SENDER)}`, copy: undefined },
    { name: RECEIVER, url: `https://preview.sess.si${skillPath(RECEIVER)}`, copy: undefined },
  ]);
  // The flip: with preview out of the receiver's `on`, the same check expects it on production only.
  const after = structuredClone(listing);
  const answer = after.providers.agentPlugin.skills.files.find((f) => f.name === 'answer-a-link');
  assert.equal(answer.published.name, RECEIVER);
  assert.deepEqual(answer.published.on, ['production', 'preview']);
  answer.published.on = ['production'];
  assert.deepEqual(
    expectedSkills(after, 'production').skills.map((s) => s.name),
    [SENDER, RECEIVER],
  );
  assert.deepEqual(
    expectedSkills(after, 'preview').skills.map((s) => s.name),
    [SENDER],
  );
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
  let r = await checkSkills({ ...set, fetch: fake(routes(sender)) });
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
