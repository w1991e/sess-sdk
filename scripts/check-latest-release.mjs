// Readback for the stable releases of the four packages (owner decision 2026-10-31). Each package has
// its own version and its own release tags: v* (@sess.si/sdk), mcp-v*, openclaw-v* and
// create-agent-v*. After the owner approves a staged release, `latest` on each package shows the
// version its newest stable tag names, that version carries the Apache-2.0 license field, and its
// tarball holds a LICENSE file. The versions come from the origin's tags, not from local tags, which
// may be behind, nor from package.json, which may hold a prepared version. Read-only: git ls-remote,
// npm view and npm pack --dry-run, no publish, no token.
// Usage: node scripts/check-latest-release.mjs                    every package, at its newest tag
//        node scripts/check-latest-release.mjs openclaw-v0.4.1    only the packages of the named tags
// Self-test: node --test scripts/test-check-latest-release.mjs
import { execFileSync } from 'node:child_process';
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

/** The package and stable version a release tag names, or undefined. */
export function releaseOf(tag) {
  for (const name of PACKAGES) {
    const prefix = TAG_FAMILIES[name];
    if (tag.startsWith(prefix) && STABLE.test(tag.slice(prefix.length)))
      return { name, expected: tag.slice(prefix.length) };
  }
  return undefined;
}

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

const runGit = (args) =>
  execFileSync('git', args, {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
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
 * The versions to check: the named tags' own, or each package's newest stable tag. Throws on a name
 * that is no stable release tag of the repository, and on a package with no stable tag.
 * @param {string[]} tags the origin's tags
 * @param {string[]} [named] the tags asked for
 * @returns {{ name: string, expected: string }[]}
 */
export function expectedReleases(tags, named = []) {
  if (named.length)
    return named.map((tag) => {
      const release = tags.includes(tag) ? releaseOf(tag) : undefined;
      if (!release) throw new Error(`${tag} is not a stable release tag of this repository`);
      return release;
    });
  const releases = tags.map(releaseOf).filter((r) => r !== undefined);
  return PACKAGES.map((name) => {
    const versions = releases.filter((r) => r.name === name).map((r) => r.expected);
    if (!versions.length) throw new Error(`${name} has no stable ${TAG_FAMILIES[name]}* tag on origin`);
    return { name, expected: versions.sort(newer).at(-1) };
  });
}

/**
 * Pure check of one package's registry facts.
 * @param {{ name: string, expected: string, tags: Record<string, string> | undefined,
 *   license: string | undefined, files: string[] }} facts
 * @returns {string[]} problems (empty when the package is released as expected)
 */
export function latestProblems({ name, expected, tags, license, files }) {
  const problems = [];
  if (!STABLE.test(expected)) problems.push(`${name}: ${expected} is not a stable version`);
  if (tags?.latest !== expected)
    problems.push(`${name}: latest is ${tags?.latest ?? 'missing'}, expected ${expected}`);
  if (license !== 'Apache-2.0') problems.push(`${name}@${expected}: license is ${license ?? 'missing'}`);
  if (!files.includes('LICENSE')) problems.push(`${name}@${expected}: no LICENSE file in the tarball`);
  return problems;
}

function gather({ name, expected }) {
  const npm = (args) => execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const tags = JSON.parse(npm(['view', name, 'dist-tags', '--json', '--prefer-online']));
  let license;
  let files = [];
  try {
    license =
      JSON.parse(npm(['view', `${name}@${expected}`, 'license', '--json', '--prefer-online']) || 'null') ??
      undefined;
    files = JSON.parse(
      npm(['pack', `${name}@${expected}`, '--dry-run', '--json', '--ignore-scripts']),
    )[0].files.map((f) => f.path);
  } catch {
    // The version is not published: latestProblems reports it through the latest tag.
  }
  return { name, expected, tags, license, files };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let releases;
  // Only a version from a stable release tag reaches npm: a git or URL spec would make npm fetch it.
  try {
    releases = expectedReleases(originTags(), process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error('usage: node scripts/check-latest-release.mjs [<release tag> ...]');
    process.exit(2);
  }
  const problems = releases.flatMap((release) => latestProblems(gather(release)));
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  const shown = releases.map(({ name, expected }) => `${name} ${expected}`).join(', ');
  console.log(`latest is ${shown}; each is Apache-2.0 with its LICENSE file.`);
}
