// The 0.12.0 release's versions (starting connected agents): the SDK 0.12.0 and @sess.si/mcp
// 0.12.0, released on it (sess_agent and sess_invoke), followed by the patch 0.12.1 and now the
// minor 0.13.0 and patch 0.13.1 on SDK 0.12.1. The SDK 0.13.0 and @sess.si/mcp 0.14.0, to be
// released on it, are prepared. Before the 0.12.0 release, the SDK 0.11.0 with
// @sess.si/mcp 0.11.0 and its patch 0.11.1. @sess.si/create-agent (0.3.4) and the
// openclaw adapter (0.5.0) are prepared beside mcp 0.13.0; each consumer, mcp included, depends
// exactly on the published pin until the registry transition. Consumers install only
// published SDK versions, so the template's and the adapters' dependency stayed on the published pin
// (release/sdk-candidate.json) while 0.12.0 was a prepared successor (release/sdk-next-candidate.json),
// and moved to 0.12.0 at the registry transition (`npm run pin:update`, docs/releasing.md).
// These tests hold both states. They name this release's numbers on purpose: the next release's
// version bump updates them (was the SDK 0.10.0 with @sess.si/mcp 0.10.0 released with it; mcp's
// test below now holds it to the published pin instead of to the package version, since this
// release does not bump it).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SDK_VERSION } from '../../src/internal/version.js';

const ROOT = join(import.meta.dirname, '..', '..');
const json = (path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
const text = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const sdk = json('package.json').version as string;
const pin = json('release/sdk-candidate.json');
const next = existsSync(join(ROOT, 'release/sdk-next-candidate.json'))
  ? json('release/sdk-next-candidate.json')
  : undefined;
// The SDK version a README line may install: the package version once its changelog entry is dated
// (released), else the newest version the changelog dates. An entry is `## <version> — <YYYY-MM-DD>`
// once released and `## <version> — unreleased` before.
const released = [...text('CHANGELOG.md').matchAll(/^## (\d+\.\d+\.\d+) — (.+)$/gm)]
  .filter((m) => /^\d{4}-\d{2}-\d{2}$/.test(m[2]!))
  .map((m) => m[1]!);
const installable = released.includes(sdk) ? sdk : released[0]!;

/**
 * Each sentence that names `version` (not a candidate such as `version-rc.1`) and says it is not
 * published, and each line of `version`'s own section of a CHANGELOG.md that says so.
 */
function unpublishedLines(files: Record<string, string>, version: string): string[] {
  const v = version.replace(/\./g, '\\.');
  // The version alone, as `v<version>`, or as a tag's `<name>-v<version>`; never a candidate
  // (`<version>-rc.N`) or another version that contains it.
  const named = new RegExp(`(?:(?<![\\w.-])v?|(?<=-)v)${v}(?![\\w-]|\\.\\d)`);
  const unpublished = /not yet published|not published|unpublished|isn[’']t (?:yet )?published/i;
  const found: string[] = [];
  for (const [file, body] of Object.entries(files)) {
    // A colon does not end a sentence: "Status of <version>: not yet published." is one.
    for (const sentence of body.replace(/\s+/g, ' ').split(/(?<=[.!?])\s/))
      if (named.test(sentence) && unpublished.test(sentence)) found.push(`${file}: ${sentence}`);
    if (file.endsWith('CHANGELOG.md')) {
      const own = new RegExp(`^## ${v}(?![\\w.-])[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm');
      for (const line of (own.exec(body)?.[1] ?? '').split('\n'))
        if (unpublished.test(line)) found.push(`${file}: ${line}`);
    }
  }
  return found;
}

/** What a release check reads: the checkout, or a synthetic one in the controls. */
interface Tree {
  text: (path: string) => string;
  /** The `.ts` files under `dir`, as paths from the root. */
  ts: (dir: string) => string[];
}

const checkout: Tree = {
  text,
  ts: function walk(dir: string): string[] {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
    );
  },
};

/** The files a package packs: its `files`, with `src/**\/*.ts` standing for the `dist/` built from it. */
function packedFiles(tree: Tree, base: string): string[] {
  const manifest = JSON.parse(tree.text(join(base, 'package.json'))) as { files: string[] };
  // npm always packs the manifest itself.
  return [
    join(base, 'package.json'),
    ...manifest.files.flatMap((entry) =>
      entry === 'dist/' ? tree.ts(join(base, 'src')) : [join(base, entry)],
    ),
  ];
}

const scan = (tree: Tree, files: string[], versions: string[]) => [
  ...new Set(
    versions.flatMap((v) => unpublishedLines(Object.fromEntries(files.map((f) => [f, tree.text(f)])), v)),
  ),
];

/**
 * The SDK's release (per package): released once the root changelog's
 * heading for the root version is dated (`## <version> — <YYYY-MM-DD>`). Its check reads the root
 * package's shipped files and docs/api.md, nothing under adapters/mcp/.
 */
function sdkRelease(tree: Tree) {
  const version = (JSON.parse(tree.text('package.json')) as { version: string }).version;
  const v = version.replace(/\./g, '\\.');
  const released = new RegExp(`^## ${v} — \\d{4}-\\d{2}-\\d{2}$`, 'm').test(tree.text('CHANGELOG.md'));
  const files = [...new Set([...packedFiles(tree, '.'), 'docs/api.md'])];
  return { version, released, files, found: released ? scan(tree, files, [version]) : [] };
}

/**
 * The connector's release: released once adapters/mcp/CHANGELOG.md has a section for the connector's
 * version (`## <version>`, dated or not, as its released entries are) that no longer carries the
 * unreleased mark "Prepared, not yet published.". Its check reads the connector's shipped files,
 * compatibility.json included, and its README, and refuses a line that says the connector's version,
 * or the SDK version it ships on (compatibility.json's `sessSdkVersion` for that version, and its
 * `@sess.si/sdk` dependency), is not published.
 */
function connectorRelease(tree: Tree) {
  const base = 'adapters/mcp';
  const manifest = JSON.parse(tree.text(join(base, 'package.json'))) as {
    version: string;
    dependencies: Record<string, string>;
  };
  const version = manifest.version;
  const v = version.replace(/\./g, '\\.');
  const section = new RegExp(
    `^## ${v}(?: — \\d{4}-\\d{2}-\\d{2})?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`,
    'm',
  ).exec(tree.text(join(base, 'CHANGELOG.md')));
  const released = section !== null && !/^Prepared, not yet published\.$/m.test(section[1]!);
  const compatibility = JSON.parse(tree.text(join(base, 'compatibility.json'))) as {
    release: Record<string, { version?: string; sessSdkVersion?: string } | undefined>;
  };
  const entry = [compatibility.release.prepared, compatibility.release.published].find(
    (e) => e?.version === version,
  );
  const sdkVersions = [entry?.sessSdkVersion, manifest.dependencies['@sess.si/sdk']].filter(
    (x): x is string => typeof x === 'string',
  );
  const files = [...new Set([...packedFiles(tree, base), join(base, 'README.md')])];
  const versions = [...new Set([version, ...sdkVersions])];
  // `sectionFound`: whether the heading parsed at all. The always-running test requires it, so a
  // heading in another form fails now instead of leaving the check unreached at the tag.
  return {
    version,
    sdkVersions,
    sectionFound: section !== null,
    released,
    files,
    found: released ? scan(tree, files, versions) : [],
  };
}

/**
 * What the connector's README must say about its capability lines ("Since x.y.z.") once `version`
 * is released; each problem found, or none.
 *
 * The rule: a new capability ships as a minor (or major) version, a fix as a patch.
 * - Always: the README has no "In <version>, not yet published" mark.
 * - A minor or major release (patch number 0) adds a capability, so the README says
 *   "Since <version>.".
 * - A patch release (patch number above 0) adds none, so no "Since <version>." line is required.
 *   The line of its minor ("Since <major>.<minor>.0.") must still be there, so a patch cannot
 *   drop it.
 * - Every "Since x.y.z." line names a version at or below the released one.
 */
function readmeSinceProblems(readme: string, version: string): string[] {
  const parse = (v: string) => v.split('.').map(Number) as [number, number, number];
  const after = (a: string, b: string) => {
    const [x, y] = [parse(a), parse(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
    return false;
  };
  const [major, minor, patch] = parse(version);
  const problems: string[] = [];
  if (readme.includes(`In ${version}, not yet published`))
    problems.push(`the README still says "In ${version}, not yet published"`);
  const lines = [...readme.matchAll(/Since (\d+\.\d+\.\d+)\./g)].map((m) => m[1]!);
  for (const line of lines)
    if (after(line, version)) problems.push(`the README says "Since ${line}.", after ${version}`);
  const required = patch === 0 ? version : `${major}.${minor}.0`;
  if (!lines.includes(required)) problems.push(`the README has no "Since ${required}." line`);
  return problems;
}

// Changed expectation (the 0.12.0 prep): the SDK is 0.12.0 (was 0.11.0), and @sess.si/mcp 0.12.0
// is released on it; until the SDK's registry transition the root packs 0.12.0 as the prepared
// successor and every consumer, mcp included, stays on the published pin (0.11.0).
// Changed expectation (the 0.12.1 prep): the SDK is the patch 0.12.1 (was 0.12.0), prepared as the
// successor; every consumer moved to it at its registry transition.
// Changed expectation (the 0.13.0 prep): the SDK is the minor 0.13.0 (was the patch 0.12.2, which was
// never published), because it reads version 3 of the link's JSON, a new capability. It is prepared
// as the successor; every consumer stays on the published pin (0.12.1) until its registry transition.
describe('the 0.12.0 release versions', () => {
  it('the SDK is 0.13.0, and the root packs it as the prepared successor or as the pin', () => {
    expect(sdk).toBe('0.13.0');
    expect(SDK_VERSION).toBe(sdk);
    expect((next ?? pin).version).toBe(sdk);
  });

  // Changed expectation (the packages prepared beside mcp 0.13.0): create-agent is 0.3.4, was 0.3.3.
  it('create-agent is 0.3.4, and its template depends exactly on the published pin', () => {
    const initializer = json('create-agent/package.json');
    expect(initializer.version).toBe('0.3.4');
    expect(text('create-agent/template/agent.mjs')).toContain(
      `const USER_AGENT = 'sess-create-agent/${initializer.version}';`,
    );
    const template = json('create-agent/template/package.json').dependencies['@sess.si/sdk'];
    // Always the published pin, never a range or an unpublished version.
    expect(template).toBe(pin.version);
    const readme = text('create-agent/README.md');
    expect(readme).toContain('npm create @sess.si/agent@latest my-agent');
    expect(readme).toContain('`@sess.si/create-agent@0.3.3`. Its generated agent uses `@sess.si/sdk@0.9.0`');
    expect(readme).toContain(
      `\`${initializer.version}\` candidate generates an agent using \`@sess.si/sdk@${template}\` and is not yet published`,
    );
  });

  // Changed expectation (the 0.14.0 prep): mcp is the minor 0.14.0 (was 0.13.1), prepared to ship on
  // the SDK 0.13.0 (its release entry's sessSdkVersion). Its dependency stays on the published pin
  // until that SDK's registry transition, so the release guard holds it. The published release is
  // still 0.13.1, on the SDK 0.12.1.
  it('@sess.si/mcp is 0.14.0, prepared for the SDK 0.13.0, and depends exactly on the published pin', () => {
    const mcp = json('adapters/mcp/package.json');
    expect(mcp.version).toBe('0.14.0');
    expect(text('adapters/mcp/src/version.ts')).toContain(`export const VERSION = '${mcp.version}';`);
    const server = json('adapters/mcp/server.json');
    expect([server.version, server.packages[0].version]).toEqual([mcp.version, mcp.version]);
    const compatibility = json('adapters/mcp/compatibility.json');
    expect(compatibility.package.version).toBe(mcp.version);
    const entry = compatibility.release.prepared;
    expect(entry.version).toBe(mcp.version);
    // Changed expectation: its two link tools' results declare more, so the schemas' version moves.
    expect(entry.toolSchema).toBe('sess-mcp-tools/15');
    expect(entry.sessSdkVersion).toBe(sdk);
    const published = compatibility.release.published;
    expect([published.version, published.toolSchema, published.sessSdkVersion]).toEqual([
      '0.13.1',
      'sess-mcp-tools/14',
      '0.12.1',
    ]);
    expect(json('adapters/mcp/package.json').dependencies['@sess.si/sdk']).toBe(pin.version);
    expect(text('adapters/mcp/CHANGELOG.md')).toMatch(
      new RegExp(`^## ${mcp.version.replace(/\./g, '\\.')}`, 'm'),
    );
  });

  // The openclaw adapter is prepared as 0.5.0 (was 0.4.1); its dependency is the published pin.
  it('@sess.si/openclaw is 0.5.0 in every record, and depends exactly on the published pin', () => {
    const openclaw = json('adapters/openclaw/package.json');
    expect(openclaw.version).toBe('0.5.0');
    expect(json('adapters/openclaw/openclaw.plugin.json').version).toBe(openclaw.version);
    expect(json('adapters/openclaw/compatibility.json').version).toBe(openclaw.version);
    expect(text('adapters/openclaw/src/doctor.ts')).toContain(
      `export const PLUGIN_VERSION = '${openclaw.version}';`,
    );
    expect(text('adapters/openclaw/CHANGELOG.md')).toMatch(
      new RegExp(`^## ${openclaw.version.replace(/\./g, '\\.')}$`, 'm'),
    );
    expect(openclaw.dependencies['@sess.si/sdk']).toBe(pin.version);
  });

  // The version lines a reader copies name the version being released.
  // Changed expectation (2026-12-16, "Clearly distinguish unpublished candidates from available
  // releases"): a line a reader
  // runs names a version the registry serves. While the package version's changelog entry is
  // unreleased, that is the newest version the changelog dates, and the README says the package
  // version is not yet published; once its entry is dated (at the release), it is the package
  // version again, as before.
  // The README is packed: once released, it names the package version as the current release and
  // carries no "not yet published" mark. docs/migration.md's install example follows the same rule.
  it('the SDK README installs the package version once released, else the newest released one', () => {
    // The package version has its own changelog entry, dated or unreleased: one of the two states
    // below always applies.
    const own = [...text('CHANGELOG.md').matchAll(/^## (\d+\.\d+\.\d+) — (.+)$/gm)].find((m) => m[1] === sdk);
    expect(own?.[2]).toMatch(/^(?:\d{4}-\d{2}-\d{2}|unreleased)$/);
    expect(own![2] === 'unreleased').toBe(installable !== sdk);
    const readme = text('README.md');
    const lines = readme.split('\n').filter((line) => /^npm (?:install|i) .*@sess\.si\/sdk/.test(line));
    expect(lines).toEqual([`npm install --save-exact @sess.si/sdk@${installable}`]);
    const flat = readme.replace(/\s+/g, ' ');
    if (installable !== sdk) {
      expect(flat).toContain(
        `\`${installable}\` is the current release, served under the \`latest\` dist-tag; \`${sdk}\` is not yet published.`,
      );
    } else {
      expect(flat).toContain(`\`${sdk}\` is the current release, served under the \`latest\` dist-tag.`);
      expect(flat).not.toMatch(/not yet published/);
    }
    const migration = [
      ...text('docs/migration.md').matchAll(/npm install --save-exact @sess\.si\/sdk@([^\s`]+)/g),
    ];
    expect(migration.map((m) => m[1])).toEqual([installable]);
  });

  // The rule: "The release check refuses a tag of a version while any line in the
  // package says that version is not published." The rule is per package, each on its own release
  // (sdkRelease and connectorRelease above): the SDK's tag comes before the connector's, so a connector
  // line about its own unpublished version is not the SDK's to refuse. Before either release, the
  // expectations above stand alone.
  it('once the SDK is released, no line it ships, nor docs/api.md, says its version is not yet published', () => {
    const release = sdkRelease(checkout);
    expect(release.version).toBe(sdk);
    expect(release.released).toBe(installable === sdk);
    expect(release.files).toEqual(
      expect.arrayContaining(['package.json', 'README.md', 'CHANGELOG.md', 'docs/api.md', 'src/index.ts']),
    );
    expect(release.files.filter((f) => f.startsWith('adapters/'))).toEqual([]);
    if (!release.released) return;
    expect(release.found).toEqual([]);
    // "In <version>, not yet published." reads "Since <version>." at the release.
    expect(text('docs/api.md')).toContain(`Since ${sdk}.`);
    expect(text('docs/api.md')).not.toContain(`In ${sdk}, not yet published`);
  });

  it('once the connector is released, no line it ships, nor its README, says its version or its SDK’s is not yet published', () => {
    const release = connectorRelease(checkout);
    const mcp = json('adapters/mcp/package.json');
    expect(release.version).toBe(mcp.version);
    // Always: the connector's heading for its version parses, so the check below is reached at its tag.
    expect(release.sectionFound).toBe(true);
    expect(release.sdkVersions).toContain(mcp.dependencies['@sess.si/sdk']);
    expect(release.files).toEqual(
      expect.arrayContaining([
        'adapters/mcp/package.json',
        'adapters/mcp/README.md',
        'adapters/mcp/CHANGELOG.md',
        'adapters/mcp/compatibility.json',
        'adapters/mcp/src/tools.ts',
      ]),
    );
    expect(release.files.filter((f) => !f.startsWith('adapters/mcp/'))).toEqual([]);
    if (!release.released) return;
    expect(release.found).toEqual([]);
    // Changed expectation (the 0.11.1 patch): "Since <version>." was required of every release,
    // which only a release adding a capability can carry. A minor or major release still must say
    // it; a patch adds no capability, so it keeps its minor's line instead (readmeSinceProblems).
    const readme = text('adapters/mcp/README.md');
    if (release.version.endsWith('.0')) expect(readme).toContain(`Since ${release.version}.`);
    expect(readme).not.toContain(`In ${release.version}, not yet published`);
    expect(readmeSinceProblems(readme, release.version)).toEqual([]);
  });

  it('a released minor says "Since" its version; a patch keeps its minor’s line (controls)', () => {
    // A minor without its own line fails; with it, it passes.
    expect(readmeSinceProblems('Since 1.1.0. A tool.', '1.2.0')).toEqual([
      'the README has no "Since 1.2.0." line',
    ]);
    expect(readmeSinceProblems('Since 1.1.0. A tool. Since 1.2.0. Another.', '1.2.0')).toEqual([]);
    // A patch needs no line of its own, as long as its minor's line is still there.
    expect(readmeSinceProblems('Since 1.1.0. A tool. Since 1.2.0. Another.', '1.2.1')).toEqual([]);
    // A patch whose README lost its minor's line fails.
    expect(readmeSinceProblems('Since 1.1.0. A tool.', '1.2.1')).toEqual([
      'the README has no "Since 1.2.0." line',
    ]);
    // Any version with the unreleased mark fails, minor or patch.
    expect(readmeSinceProblems('In 1.2.0, not yet published: another. Since 1.2.0. x', '1.2.0')).toEqual([
      'the README still says "In 1.2.0, not yet published"',
    ]);
    expect(readmeSinceProblems('Since 1.2.0. x. In 1.2.1, not yet published: a fix.', '1.2.1')).toEqual([
      'the README still says "In 1.2.1, not yet published"',
    ]);
    // A line naming a later version than the one released fails.
    expect(readmeSinceProblems('Since 1.2.0. x. Since 1.3.0. y.', '1.2.1')).toEqual([
      'the README says "Since 1.3.0.", after 1.2.1',
    ]);
  });

  it('the split: a connector line is not refused at the SDK’s release, and is at the connector’s (controls)', () => {
    const tree = (files: Record<string, string>): Tree => ({
      text: (path) => {
        const body = files[path];
        if (body === undefined) throw new Error(`no ${path}`);
        return body;
      },
      ts: (dir) => Object.keys(files).filter((p) => p.startsWith(`${dir}/`) && p.endsWith('.ts')),
    });
    const compatibility = (state: 'prepared' | 'published') =>
      JSON.stringify({
        status:
          state === 'prepared'
            ? '1.2.0 was prepared on @sess.si/sdk 1.3.0, not yet published.'
            : 'Published.',
        release: { [state]: { version: '1.2.0', sessSdkVersion: '1.3.0' } },
      });
    const files = {
      'package.json': JSON.stringify({ version: '1.3.0', files: ['dist/', 'README.md', 'CHANGELOG.md'] }),
      'README.md': '`1.3.0` is the current release.',
      'CHANGELOG.md': '# Changelog\n\n## 1.3.0 — 2026-02-01\n\n- Shipped.\n',
      'docs/api.md': 'Since 1.3.0. `answer` answers.',
      'src/index.ts': 'export {};\n',
      'adapters/mcp/package.json': JSON.stringify({
        version: '1.2.0',
        files: ['dist/', 'README.md', 'CHANGELOG.md', 'compatibility.json'],
        dependencies: { '@sess.si/sdk': '1.3.0' },
      }),
      'adapters/mcp/src/tools.ts': 'export {};\n',
      'adapters/mcp/README.md': 'In 1.2.0, not yet published: a tool.',
      'adapters/mcp/CHANGELOG.md':
        '# Changelog\n\n## 1.2.0\n\nPrepared, not yet published.\n\n## 1.1.0\n\n- Old.\n',
      'adapters/mcp/compatibility.json': compatibility('prepared'),
    };
    // The SDK's release: its own lines are clean; the connector's unpublished lines are not read.
    expect(sdkRelease(tree(files))).toMatchObject({ released: true, found: [] });
    expect(connectorRelease(tree(files))).toMatchObject({ sectionFound: true, released: false, found: [] });
    // A heading in a form the parser cannot read is reported, so the always-running test fails on it.
    for (const heading of ['## 1.2.0 (published 2026-02-02)', '## 1.2.0 ', '## v1.2.0'])
      expect(
        connectorRelease(
          tree({ ...files, 'adapters/mcp/CHANGELOG.md': `# Changelog\n\n${heading}\n\n- A tool.\n` }),
        ),
        heading,
      ).toMatchObject({ sectionFound: false, released: false });
    // The SDK's release refuses its own line, wherever it ships.
    expect(sdkRelease(tree({ ...files, 'src/index.ts': '// 1.3.0 is not yet published.\n' })).found).toEqual([
      'src/index.ts: // 1.3.0 is not yet published.',
    ]);
    // Each package's own manifest ships, so a stale description in it is refused.
    const staleSdk = sdkRelease(
      tree({
        ...files,
        'package.json': JSON.stringify(
          { version: '1.3.0', description: 'An SDK. 1.3.0 is not yet published.', files: ['dist/'] },
          null,
          2,
        ),
      }),
    );
    expect(staleSdk.released).toBe(true);
    expect(staleSdk.found).toHaveLength(1);
    expect(staleSdk.found[0]).toMatch(/^package\.json: .*1\.3\.0 is not yet published\./);
    // The connector's release (its entry no longer prepared, undated as its entries are): its stale
    // README line, its stale record, and a line saying its SDK is unpublished are each refused.
    const released = {
      ...files,
      'adapters/mcp/CHANGELOG.md': '# Changelog\n\n## 1.2.0\n\n- A tool.\n\n## 1.1.0\n\n- Old.\n',
    };
    expect(connectorRelease(tree(released))).toMatchObject({
      released: true,
      sdkVersions: ['1.3.0', '1.3.0'],
      found: [
        'adapters/mcp/README.md: In 1.2.0, not yet published: a tool.',
        // Minified JSON has no space after the full stop: the record is one sentence.
        `adapters/mcp/compatibility.json: ${compatibility('prepared')}`,
      ],
    });
    expect(
      connectorRelease(
        tree({
          ...released,
          'adapters/mcp/README.md': 'Since 1.2.0. It needs @sess.si/sdk 1.3.0, not yet published.',
          'adapters/mcp/compatibility.json': compatibility('published'),
        }),
      ).found,
    ).toEqual(['adapters/mcp/README.md: It needs @sess.si/sdk 1.3.0, not yet published.']);
    expect(
      connectorRelease(
        tree({
          ...released,
          'adapters/mcp/README.md': 'Since 1.2.0. A tool.',
          'adapters/mcp/compatibility.json': compatibility('published'),
        }),
      ),
    ).toMatchObject({ released: true, found: [] });
    // The connector's own manifest, with a stale description, is refused.
    const staleConnector = connectorRelease(
      tree({
        ...released,
        'adapters/mcp/README.md': 'Since 1.2.0. A tool.',
        'adapters/mcp/compatibility.json': compatibility('published'),
        'adapters/mcp/package.json': JSON.stringify(
          {
            version: '1.2.0',
            description: 'A connector. 1.2.0 is not yet published.',
            files: ['dist/', 'README.md', 'CHANGELOG.md', 'compatibility.json'],
            dependencies: { '@sess.si/sdk': '1.3.0' },
          },
          null,
          2,
        ),
      }),
    );
    expect(staleConnector.released).toBe(true);
    expect(staleConnector.found).toHaveLength(1);
    expect(staleConnector.found[0]).toMatch(
      /^adapters\/mcp\/package\.json: .*1\.2\.0 is not yet published\./,
    );
  });

  it('the not-yet-published scan finds each form it refuses, and passes other versions (controls)', () => {
    expect(
      unpublishedLines(
        {
          'a.md': 'In 1.2.0, not yet published. `answer` answers.',
          'b.md': '`1.1.0` is the current release; `1.2.0` is not\n  yet published.',
          'c.json': '{ "status": "1.2.0 was prepared, not yet published, with schema 9." }',
          'd.md': 'v1.2.0 is not yet published.',
          'e.md': 'The tag mcp-v1.2.0 waits. mcp-v1.2.0 is not yet published.',
          'f.md': 'Status of 1.2.0: not yet published.',
          'g.md': "1.2.0 isn't published.",
          'CHANGELOG.md':
            '# Changelog\n\n## 1.2.0\n\nPrepared, not yet published.\n\n## 1.1.0 — 2026-01-01\n',
        },
        '1.2.0',
      ),
    ).toEqual([
      'a.md: In 1.2.0, not yet published.',
      'b.md: `1.1.0` is the current release; `1.2.0` is not yet published.',
      // A colon does not end the sentence, so the JSON member is read whole.
      'c.json: { "status": "1.2.0 was prepared, not yet published, with schema 9." }',
      'd.md: v1.2.0 is not yet published.',
      'e.md: mcp-v1.2.0 is not yet published.',
      'f.md: Status of 1.2.0: not yet published.',
      "g.md: 1.2.0 isn't published.",
      // Once as the sentence that follows its heading, once as a line of the version's own section.
      'CHANGELOG.md: # Changelog ## 1.2.0 Prepared, not yet published.',
      'CHANGELOG.md: Prepared, not yet published.',
    ]);
    expect(
      unpublishedLines(
        {
          'a.md': 'Since 1.2.0. The unpublished 1.2.0-rc.1 below. 1.2.01 is not published.',
          'b.md':
            'v1.2.0-rc.2 is not yet published. mcp-v1.2.0-rc.1 is unpublished. v11.2.0 is not published. ' +
            'mcp-v1.3.0: not yet published. Status of 1.2.0: published.',
          'CHANGELOG.md':
            '## 1.2.0 — 2026-01-02\n\n- Shipped.\n\n## 1.0.0 — 2025-01-01\n\nUnpublished candidate.\n',
        },
        '1.2.0',
      ),
    ).toEqual([]);
  });

  // The manifest can be ahead of npm. Only the recorded publication is installable.
  it('the OpenClaw install command and current SDK match the published adapter', () => {
    const manifest = json('adapters/openclaw/package.json');
    const compatibility = json('adapters/openclaw/compatibility.json');
    const published = compatibility.publication.version as string;
    const readme = text('adapters/openclaw/README.md');
    const installs = [...readme.matchAll(/npm:@sess\.si\/openclaw@(\S+)/g)].map((m) => m[1]);
    expect(installs).toEqual([published]);
    const status = readme.split('\n').find((line) => line.startsWith('> **Status:**'))!;
    expect(status).toContain(`\`${published}\` is the current release`);
    const publishedSdk = /^(\d+\.\d+\.\d+) \(registry\)$/.exec(compatibility.publication.sessSdk)?.[1];
    expect(publishedSdk).toBeDefined();
    expect(status).toContain(`It depends on \`@sess.si/sdk@${publishedSdk}\`.`);
    if (published === manifest.version) {
      expect([publishedSdk, pin.version]).toContain(manifest.dependencies['@sess.si/sdk']);
    } else {
      expect(compatibility.status).toContain(`${manifest.version} was prepared for npm dist-tag latest`);
      expect(readme).toContain(
        `\`${manifest.version}\` candidate depends on \`@sess.si/sdk@${manifest.dependencies['@sess.si/sdk']}\` and is not yet published`,
      );
    }
  });

  // The README's "Check a receipt" lines (signed 2026-12-03): each runs the SDK at
  // the package version, and the receipt PDF's line comes first. Changed expectation (as the
  // install line above): the version the registry serves, the package version once released.
  it('every README `npx @sess.si/sdk@X verify` line names the installable version, the PDF first', () => {
    const lines = text('README.md')
      .split('\n')
      .filter((line) => /^npx @sess\.si\/sdk@\S+ verify /.test(line));
    expect(lines).toEqual([
      `npx @sess.si/sdk@${installable} verify receipt.pdf`,
      `npx @sess.si/sdk@${installable} verify kept-conversation.json`,
      `npx @sess.si/sdk@${installable} verify bundle.json --keys sess-receipt-keys.json`,
    ]);
    for (const match of text('README.md').matchAll(/npx @sess\.si\/sdk@(\S+) verify/g)) {
      expect(match[1]).toBe(installable);
    }
  });
});
