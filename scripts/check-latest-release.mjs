// Readback for the stable releases of the four packages (owner decision 2026-10-31). Each package has
// its own version and its own release tags: v* (@sess.si/sdk), mcp-v*, openclaw-v* and
// create-agent-v*. The versions come from the origin's tags, not from local tags, which may be
// behind, nor from package.json, which may hold a prepared version. Read-only: git ls-remote,
// npm view and npm pack, no publish, no deprecation, no dist-tag change, no token.
//
// Fails (exit 1), for each package:
//   latest        is not the version its newest stable tag names, is a prerelease, is deprecated or is
//                 not among the published versions; or that version lacks the Apache-2.0 license field
//                 or a LICENSE file;
//   next          is not the newest planned candidate on npm, whatever tag a run names, or is newer than
//                 the release with no candidate planned. Planned candidates are the -rc.N tags above the
//                 newest stable tag: one its stable version has replaced is no longer planned;
//   broken stable install: an install command or a pinned dependency this repository gives its readers
//                 names a version that is not published, is a prerelease or is deprecated; or latest
//                 itself installs such a @sess.si version, as a dependency or in its starter template,
//                 so that a first install shows npm's deprecation warning;
//   records       this repository's release record names a version above every release tag.
// Says, without failing: a stale next (left behind by the release, which breaks no stable install), a
// planned candidate not on npm yet, an install command on an older supported version (older is not
// unsupported), a release record behind its tag, and a generated connector listing that names the
// version it is prepared for.
// Exit 2: the origin, the registry or the repository's files could not be read; nothing is claimed.
//
// Usage: node scripts/check-latest-release.mjs                    every package, at its newest tags
//        node scripts/check-latest-release.mjs openclaw-v0.4.1    only the packages of the named tags,
//                                                                 each at its newest stable tag
//        node scripts/check-latest-release.mjs v0.13.0-rc.1       a candidate: next must show it, and
//                                                                 latest must still be the newest stable
// Self-test: node --test scripts/test-check-latest-release.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Each package and the prefix of its release tags. */
export const TAG_FAMILIES = {
  '@sess.si/sdk': 'v',
  '@sess.si/mcp': 'mcp-v',
  '@sess.si/openclaw': 'openclaw-v',
  '@sess.si/create-agent': 'create-agent-v',
};
export const PACKAGES = Object.keys(TAG_FAMILIES);
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CANDIDATE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.(0|[1-9]\d*)$/;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** The package and stable version a release tag names, or undefined. */
export function releaseOf(tag) {
  for (const name of PACKAGES) {
    const prefix = TAG_FAMILIES[name];
    if (tag.startsWith(prefix) && STABLE.test(tag.slice(prefix.length)))
      return { name, expected: tag.slice(prefix.length) };
  }
  return undefined;
}

/** A version's numbers; a candidate sorts before its stable version, another prerelease before both. */
const parts = (version) => {
  const [core, ...rest] = version.split('-');
  const candidate = /^rc\.(\d+)$/.exec(rest.join('-'));
  return [...core.split('.').map(Number), rest.length ? Number(candidate?.[1] ?? -1) : Infinity];
};

const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  const at = x.findIndex((n, i) => n !== y[i]);
  return at < 0 ? 0 : x[at] > y[at] ? 1 : -1;
};

const runGit = (args) =>
  execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/**
 * The names of the origin's tags. Throws when the origin cannot be read: local tags never stand in.
 * @param {(args: string[]) => string} [git] runs git with these arguments and returns its output
 * @returns {string[]}
 */
export function originTags(git = runGit) {
  let listed;
  try {
    listed = git(['ls-remote', '--tags', 'origin']);
  } catch {
    // git's own message can hold the remote's URL, so it is not repeated.
    throw new Error(
      'The release tags could not be read from origin (git ls-remote --tags origin), so nothing was checked. Local tags are not used, because they can be out of date.',
    );
  }
  // An annotated tag is listed twice, the second time as <name>^{}.
  const names = [...listed.matchAll(/^[0-9a-f]+\trefs\/tags\/(.+?)(?:\^\{\})?$/gm)].map((m) => m[1]);
  return [...new Set(names)];
}

/**
 * The versions to check: the named tags' own, or each package's newest stable tag. A named candidate
 * is checked on `next`, beside its package's newest stable version on `latest`. Throws on a name that
 * is no stable release tag of the repository nor a candidate above the newest one, and on a package
 * with no stable tag.
 * @param {string[]} tags the origin's tags
 * @param {string[]} [named] the tags asked for
 * @returns {{ name: string, expected: string, candidate?: string }[]}
 */
export function expectedReleases(tags, named = []) {
  if (named.length)
    return named.map((tag) => {
      const release = tags.includes(tag) ? releaseOf(tag) : undefined;
      if (release) return release;
      for (const { name, expected } of tags.includes(tag) ? expectedReleases(tags) : []) {
        const candidate = plannedCandidate([tag], name, expected);
        if (candidate) return { name, expected, candidate };
      }
      throw new Error(
        `${tag} is not a stable release tag of this repository, nor a candidate above the newest one`,
      );
    });
  const releases = tags.map(releaseOf).filter((r) => r !== undefined);
  return PACKAGES.map((name) => {
    const versions = releases.filter((r) => r.name === name).map((r) => r.expected);
    if (!versions.length) throw new Error(`${name} has no stable ${TAG_FAMILIES[name]}* tag on origin`);
    return { name, expected: versions.sort(newer).at(-1) };
  });
}

/**
 * The candidate a package's `next` should show: its newest -rc.N tag, when that is above its newest
 * stable version. Undefined when no candidate is planned.
 * @param {string[]} tags the origin's tags
 * @param {string} name the package
 * @param {string} newest its newest stable version
 * @returns {string | undefined}
 */
export function plannedCandidate(tags, name, newest) {
  const prefix = TAG_FAMILIES[name];
  return tags
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => tag.slice(prefix.length))
    .filter((version) => CANDIDATE.test(version) && newer(version, newest) > 0)
    .sort(newer)
    .at(-1);
}

/**
 * Pure check of one package's `latest`.
 * @param {{ name: string, expected: string, tags: Record<string, string> | undefined,
 *   license: string | undefined, files: string[], published?: boolean, deprecated?: string }} facts
 *   `published`: whether `expected` is on npm; `deprecated`: the message of the version latest shows
 * @returns {string[]} problems (empty when the package is released as expected)
 */
export function latestProblems({ name, expected, tags, license, files, published = true, deprecated }) {
  const problems = [];
  const latest = tags?.latest;
  if (!STABLE.test(expected)) problems.push(`${name}: ${expected} is not a stable version`);
  if (latest !== expected) {
    let how = '';
    if (latest && !STABLE.test(latest)) how = ', a prerelease';
    else if (latest) how = newer(latest, expected) < 0 ? ', an older version' : ', a newer version';
    problems.push(`${name}: latest is ${latest ?? 'missing'}${how}, expected ${expected}`);
  }
  if (deprecated) problems.push(`${name}: latest is ${latest}, which is deprecated: "${deprecated}"`);
  return [...problems, ...artifactProblems({ name, version: expected, published, license, files })];
}

/** A version's own release facts: it is on npm, with the Apache-2.0 license field and a LICENSE file. */
function artifactProblems({ name, version, published, license, files }) {
  if (!published) return [`${name}@${version} is not among the versions on npm`];
  const problems = [];
  if (license !== 'Apache-2.0') problems.push(`${name}@${version}: license is ${license ?? 'missing'}`);
  if (!files.includes('LICENSE')) problems.push(`${name}@${version}: no LICENSE file in the tarball`);
  return problems;
}

/**
 * Pure check of one package's `next`, apart from `latest`.
 * @param {{ name: string, newest: string, planned?: string, current?: string,
 *   tags: Record<string, string> | undefined, versions: string[], deprecated?: string }} facts
 *   `newest`: the newest stable tag's version; `planned`: the newest candidate tagged after it;
 *   `current`: the newest of those candidates on npm; `deprecated`: the message of the version next shows
 * @returns {{ problems: string[], notices: string[] }}
 */
export function nextFindings({ name, newest, planned, current, tags, versions, deprecated }) {
  const next = tags?.next;
  const problems = [];
  const notices = [];
  if (planned && planned !== current)
    notices.push(`${name}: the planned candidate ${planned} is not on npm yet`);
  if (current) {
    if (next !== current)
      problems.push(`${name}: next is ${next ?? 'missing'}, expected the planned candidate ${current}`);
    else if (deprecated) problems.push(`${name}: next is ${next}, which is deprecated: "${deprecated}"`);
    return { problems, notices };
  }
  if (next && !versions.includes(next))
    problems.push(`${name}: next is ${next}, which is not among the versions on npm`);
  else if (next && newer(next, newest) > 0)
    problems.push(
      `${name}: next is ${next}, above the release ${newest}, and it is not the planned candidate`,
    );
  else if (next && newer(next, newest) < 0)
    notices.push(
      `${name}: stale next: ${next}, behind the release ${newest}${deprecated ? ', and deprecated' : ''}`,
    );
  return { problems, notices };
}

const COMMAND =
  /\b(?:npx|npm (?:install|i|create|init|exec)|pnpm (?:add|dlx|create)|yarn (?:add|dlx|create)|bunx|bun add|plugins install)\s[^`\n]*/g;
const SPEC = /@sess\.si\/([a-z-]+)(?:@([^\s`'",;:)\]\\]+))?/g;
/** A whole quoted value, as in the `args` of a client's configuration. */
const QUOTED = /(["'])(?:npm:)?(@sess\.si\/[a-z-]+@[^\s"']+)\1/g;

/**
 * The packages a file tells its reader to install: in a command, in a client's configuration, in a
 * package.json's dependencies or in an MCP Registry server.json. Prose that only names a version is
 * not an instruction, and a placeholder such as @<version> is left out.
 * @param {string} file the file's path in the repository
 * @param {string} text its text
 * @returns {{ file: string, name: string, version: string }[]} no version is read as `latest`
 */
export function instructionsIn(file, text) {
  const found = new Map();
  const add = (name, version = 'latest') => {
    if (/^[<{$]/.test(version)) return;
    const clean = version.replace(/\.+$/, '');
    found.set(`${name}@${clean}`, { file, name, version: clean });
  };
  if (/(^|\/)package\.json$/.test(file)) {
    for (const [name, version] of Object.entries(JSON.parse(text).dependencies ?? {}))
      if (name.startsWith('@sess.si/')) add(name, version);
  } else if (/(^|\/)server\.json$/.test(file)) {
    for (const { identifier, version } of JSON.parse(text).packages ?? []) add(identifier, version);
  } else {
    const written = [
      ...[...text.matchAll(COMMAND)].map((m) => m[0]),
      ...[...text.matchAll(QUOTED)].map((m) => m[2]),
    ];
    for (const part of written)
      for (const [, name, version] of part.matchAll(SPEC))
        // npm create @sess.si/agent runs @sess.si/create-agent.
        add(name === 'agent' ? '@sess.si/create-agent' : `@sess.si/${name}`, version);
  }
  return [...found.values()];
}

/** The connector's generated listings name package.json's version while it is prepared. */
const GENERATED_LISTING = /^adapters\/mcp\/(?:server\.json$|listings\/)/;

/**
 * Pure check that install instructions resolve to supported published releases.
 * @param {{ file: string, name: string, version: string }[]} instructions
 * @param {Record<string, { tags: Record<string, string>, versions: string[] }>} registry
 * @param {(name: string, version: string) => string | undefined} deprecatedOf a version's message
 * @param {string} [prepared] the connector version package.json holds
 * @returns {{ problems: string[], notices: string[] }}
 */
export function instructionFindings(instructions, registry, deprecatedOf, prepared) {
  const problems = [];
  const notices = [];
  const broken = (what) => problems.push(`broken stable install: ${what}`);
  for (const { file, name, version } of instructions) {
    const facts = registry[name];
    if (!facts) {
      broken(`${file}: ${name} is not one of the published packages`);
      continue;
    }
    const { latest } = facts.tags;
    const resolved = Object.hasOwn(facts.tags, version) ? facts.tags[version] : version;
    const said = `${file}: ${name}@${version}${resolved === version ? '' : ` (${resolved})`}`;
    const published = facts.versions.includes(resolved);
    if (
      name === '@sess.si/mcp' &&
      version === prepared &&
      GENERATED_LISTING.test(file) &&
      !(published && STABLE.test(version))
    ) {
      notices.push(`${said} is prepared and not released: this listing is not for use yet`);
      continue;
    }
    const message = published ? deprecatedOf(name, resolved) : undefined;
    if (!published) broken(`${said} is not a published version`);
    else if (!STABLE.test(resolved)) broken(`${said} is a prerelease`);
    else if (message) broken(`${said} is deprecated: "${message}"`);
    else if (latest && newer(resolved, latest) < 0)
      notices.push(`${said} is supported, and older than latest, ${latest}`);
  }
  return { problems, notices };
}

/**
 * Pure check of the repository's release records against the newest stable tags. A record moves only
 * after its release is on npm, so one behind its tag is said and one above every tag fails.
 * @param {{ file: string, name: string, version: string | undefined }[]} records
 * @param {{ name: string, expected: string }[]} newest
 * @returns {{ problems: string[], notices: string[] }}
 */
export function recordFindings(records, newest) {
  const problems = [];
  const notices = [];
  for (const { file, name, version } of records) {
    const tagged = newest.find((r) => r.name === name).expected;
    if (version === tagged) continue;
    const said = `${file} records ${name} ${version ?? 'with no version'} as published; its newest release tag is ${tagged}`;
    if (version && STABLE.test(version) && newer(version, tagged) < 0) notices.push(said);
    else problems.push(said);
  }
  return { problems, notices };
}

/** The repository's own statement of each package's published version. */
export function releaseRecords() {
  const read = (file) => readFileSync(`${ROOT}${file}`, 'utf8');
  const json = (file, name, version) => ({ file, name, version: version(JSON.parse(read(file))) });
  const starter = 'create-agent/README.md';
  return [
    json('release/sdk-candidate.json', '@sess.si/sdk', (r) => r.version),
    json('adapters/mcp/compatibility.json', '@sess.si/mcp', (r) => r.release?.published?.version),
    json('adapters/openclaw/compatibility.json', '@sess.si/openclaw', (r) => r.publication?.version),
    {
      file: starter,
      name: '@sess.si/create-agent',
      version: /installs `@sess\.si\/create-agent@([^`]+)`/.exec(read(starter))?.[1],
    },
  ];
}

// Not read for instructions: history, maintainers' runbooks and records, tests and tooling, and the
// packages' own manifests, whose pins check:pin holds. A new page is read without being named here.
const NOT_FOR_READERS = [
  /(^|\/)(CHANGELOG|RELEASING|LISTINGS)\.md$/,
  /(^|\/)(compatibility|listing|package-lock)\.json$/,
  /(^|\/)(tests?|scripts)\//,
  /^(contract|release|\.github|\.claude)\//,
  /^docs\/releasing\.md$/,
  /^((adapters\/[a-z]+|create-agent)\/)?package\.json$/,
];

/** Whether a tracked file can hold an install instruction for the packages' readers. */
export const isForReaders = (file) =>
  /\.(md|json|toml|ya?ml|txt|[cm]?[jt]s)$/.test(file) && !NOT_FOR_READERS.some((path) => path.test(file));

/** Every install instruction in the repository's tracked files. */
export function repositoryInstructions(git = runGit) {
  return git(['ls-files', '-z'])
    .split('\0')
    .filter((file) => file && isForReaders(file))
    .flatMap((file) => instructionsIn(file, readFileSync(`${ROOT}${file}`, 'utf8')));
}

const runNpm = (args) => execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** One file's text from a published tarball, which npm packs into a temporary directory. */
function packedFile(spec, path) {
  const directory = mkdtempSync(join(tmpdir(), 'sess-latest-'));
  try {
    const packed = runNpm(['pack', spec, '--json', '--ignore-scripts', '--pack-destination', directory]);
    const tarball = JSON.parse(packed)[0].filename;
    return execFileSync('tar', ['-xzOf', tarball, `package/${path}`], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Reads the public registry, and only reads it. Throws when npm cannot answer: that is never a
 * missing or a supported version.
 * @param {(args: string[]) => string} [npm] runs npm with these arguments and returns its output
 * @param {(spec: string, path: string) => string} [fileOf] one file's text from a published tarball
 */
export function registryReader(npm = runNpm, fileOf = packedFile) {
  const run = (args) => {
    try {
      return npm(args);
    } catch {
      throw new Error(`The npm registry could not be read (npm ${args.join(' ')}), so nothing was checked.`);
    }
  };
  const view = (spec, field) => {
    const out = run(['view', spec, field, '--json', '--prefer-online']);
    // npm prints nothing for a field the version does not have.
    return out.trim() ? JSON.parse(out) : undefined;
  };
  const messages = new Map();
  return {
    /** A package's dist-tags and published versions; npm prints a single version as a string. */
    facts: (name) => ({
      tags: view(name, 'dist-tags') ?? {},
      versions: [view(name, 'versions') ?? []].flat(),
    }),
    /** A published version's deprecation message, or undefined. */
    deprecatedOf: (name, version) => {
      const spec = `${name}@${version}`;
      if (!messages.has(spec)) messages.set(spec, view(spec, 'deprecated') || undefined);
      return messages.get(spec);
    },
    /** What installing a published version installs, with the dependencies of the agent it creates. */
    installs: (name, version) => {
      const spec = `${name}@${version}`;
      const own = view(spec, 'dependencies') ?? {};
      if (name !== '@sess.si/create-agent') return own;
      try {
        return { ...own, ...JSON.parse(fileOf(spec, 'template/package.json')).dependencies };
      } catch {
        throw new Error(
          `The npm registry could not be read (the template of ${spec}), so nothing was checked.`,
        );
      }
    },
    license: (name, version) => view(`${name}@${version}`, 'license'),
    files: (name, version) =>
      JSON.parse(run(['pack', `${name}@${version}`, '--dry-run', '--json', '--ignore-scripts']))[0].files.map(
        (f) => f.path,
      ),
  };
}

/**
 * The whole check.
 * @param {{ tags: string[], named?: string[], reader: ReturnType<typeof registryReader>,
 *   instructions: { file: string, name: string, version: string }[],
 *   records: { file: string, name: string, version: string | undefined }[], prepared?: string }} input
 * @returns {{ releases: { name: string, expected: string, candidate?: string }[], problems: string[],
 *   notices: string[] }}
 */
export function checkReleases({ tags, named = [], reader, instructions, records, prepared }) {
  const releases = expectedReleases(tags, named);
  const newest = expectedReleases(tags);
  const checked = new Set(releases.map((r) => r.name));
  // All four are read, also for a named tag: latest of one package can depend on another.
  const registry = Object.fromEntries(PACKAGES.map((name) => [name, reader.facts(name)]));
  const deprecatedOf = (name, version) =>
    registry[name].versions.includes(version) ? reader.deprecatedOf(name, version) : undefined;
  const problems = [];
  const notices = [];
  const take = (found) => {
    problems.push(...found.problems);
    notices.push(...found.notices);
  };
  const artifact = (name, version) => {
    const published = registry[name].versions.includes(version);
    return {
      published,
      license: published ? reader.license(name, version) : undefined,
      files: published ? reader.files(name, version) : [],
    };
  };
  for (const { name, expected: named, candidate } of releases) {
    const { tags: distTags, versions } = registry[name];
    const { latest } = distTags;
    const deprecated = deprecatedOf(name, latest);
    // A tag names a package, never an older version for latest to go back to.
    const { expected } = newest.find((r) => r.name === name);
    if (named !== expected)
      problems.push(`${name}: the tag names ${named}, and the newest stable release is ${expected}`);
    problems.push(
      ...latestProblems({ name, expected, tags: distTags, deprecated, ...artifact(name, expected) }),
    );
    // A candidate named on its own release must be there; one only planned may still be to come.
    if (candidate)
      problems.push(...artifactProblems({ name, version: candidate, ...artifact(name, candidate) }));
    for (const [dependency, version] of Object.entries(
      versions.includes(latest) ? reader.installs(name, latest) : {},
    )) {
      if (!PACKAGES.includes(dependency)) continue;
      const installs = `broken stable install: ${name}@latest (${latest}) installs ${dependency}@${version}`;
      if (!registry[dependency].versions.includes(version))
        problems.push(`${installs}, which is not a published version`);
      else if (!STABLE.test(version)) problems.push(`${installs}, which is a prerelease`);
      else if (deprecatedOf(dependency, version)) problems.push(`${installs}, which is deprecated`);
    }
  }
  for (const { name, expected } of newest.filter((r) => checked.has(r.name))) {
    const { versions } = registry[name];
    const onNpm = tags.filter((tag) => versions.includes(tag.slice(TAG_FAMILIES[name].length)));
    const current = plannedCandidate(onNpm, name, expected);
    // As for latest: a tag never names an older candidate for next to go back to.
    for (const { candidate } of releases.filter((r) => r.name === name))
      if (versions.includes(candidate) && candidate !== current)
        problems.push(`${name}: the tag names ${candidate}, and the newest candidate on npm is ${current}`);
    take(
      nextFindings({
        name,
        newest: expected,
        planned: plannedCandidate(tags, name, expected),
        current,
        ...registry[name],
        deprecated: deprecatedOf(name, registry[name].tags.next),
      }),
    );
  }
  take(
    recordFindings(
      records.filter((r) => checked.has(r.name)),
      newest,
    ),
  );
  take(
    instructionFindings(
      instructions.filter((i) => checked.has(i.name) || !PACKAGES.includes(i.name)),
      registry,
      deprecatedOf,
      prepared,
    ),
  );
  return { releases, problems, notices };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let result;
  // Only names and versions the registry itself lists, or a stable release tag names, reach npm: a git
  // or URL spec would make npm fetch it.
  try {
    result = checkReleases({
      tags: originTags(),
      named: process.argv.slice(2),
      reader: registryReader(),
      instructions: repositoryInstructions(),
      records: releaseRecords(),
      prepared: JSON.parse(readFileSync(`${ROOT}adapters/mcp/package.json`, 'utf8')).version,
    });
  } catch (error) {
    console.error(error.message);
    console.error('usage: node scripts/check-latest-release.mjs [<release tag> ...]');
    process.exit(2);
  }
  for (const notice of result.notices) console.log(`notice: ${notice}`);
  if (result.problems.length) {
    for (const problem of result.problems) console.error(problem);
    process.exit(1);
  }
  const shown = result.releases
    .map(({ name, expected, candidate }) => `${name} ${expected}${candidate ? ` (next ${candidate})` : ''}`)
    .join(', ');
  console.log(
    `latest is ${shown}; each is stable, not deprecated and Apache-2.0 with its LICENSE file. Every install instruction names a supported published release, or is noted above.`,
  );
}
