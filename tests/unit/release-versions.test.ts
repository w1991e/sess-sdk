// The 0.11.0 release's versions (Sess L-853, cars d and e: answering a Sess link): the SDK 0.11.0
// and @sess.si/mcp 0.11.0, released on it (sess_answer). @sess.si/create-agent (0.3.3) and the
// openclaw adapter (0.4.1) are not bumped in this release; each consumer, mcp included, depends
// exactly on the published pin until the registry transition. Consumers install only
// published SDK versions, so the template's and the adapters' dependency stays on the published pin
// (release/sdk-candidate.json) while 0.11.0 is a prepared successor (release/sdk-next-candidate.json),
// and moves to 0.11.0 only at the registry transition (`npm run pin:update`, docs/releasing.md).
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
 * published, and each line of `version`'s own section of a CHANGELOG.md that says so (Fable message
 * 836 item 2b).
 */
function unpublishedLines(files: Record<string, string>, version: string): string[] {
  const v = version.replace(/\./g, '\\.');
  const named = new RegExp(`(?<![\\w.-])${v}(?![\\w-]|\\.\\d)`);
  const unpublished = /not yet published|not published|unpublished/i;
  const found: string[] = [];
  for (const [file, body] of Object.entries(files)) {
    for (const sentence of body.replace(/\s+/g, ' ').split(/(?<=[.!?:])\s/))
      if (named.test(sentence) && unpublished.test(sentence)) found.push(`${file}: ${sentence}`);
    if (file.endsWith('CHANGELOG.md')) {
      const own = new RegExp(`^## ${v}(?![\\w.-])[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm');
      for (const line of (own.exec(body)?.[1] ?? '').split('\n'))
        if (unpublished.test(line)) found.push(`${file}: ${line}`);
    }
  }
  return found;
}

describe('the 0.11.0 release versions', () => {
  it('the SDK is 0.11.0, and the root packs it as the prepared successor or as the pin', () => {
    expect(sdk).toBe('0.11.0');
    expect(SDK_VERSION).toBe(sdk);
    expect((next ?? pin).version).toBe(sdk);
  });

  it('create-agent is not bumped in this release (0.3.3), and its template depends exactly on the published pin', () => {
    const initializer = json('create-agent/package.json');
    expect(initializer.version).toBe('0.3.3');
    expect(text('create-agent/template/agent.mjs')).toContain(
      `const USER_AGENT = 'sess-create-agent/${initializer.version}';`,
    );
    const template = json('create-agent/template/package.json').dependencies['@sess.si/sdk'];
    // Always the published pin, never a range or an unpublished version.
    expect(template).toBe(pin.version);
  });

  // Changed expectation (the 0.11.0 connector prep, release-prep/0.11.0): mcp is bumped to 0.11.0,
  // released on the SDK 0.11.0 (its release entry's sessSdkVersion); its dependency stays the
  // published pin until the registry transition, so the release guard holds it until then.
  it('@sess.si/mcp is 0.11.0, released on the SDK 0.11.0, and depends exactly on the published pin', () => {
    const mcp = json('adapters/mcp/package.json');
    expect(mcp.version).toBe('0.11.0');
    expect(text('adapters/mcp/src/version.ts')).toContain(`export const VERSION = '${mcp.version}';`);
    const server = json('adapters/mcp/server.json');
    expect([server.version, server.packages[0].version]).toEqual([mcp.version, mcp.version]);
    const compatibility = json('adapters/mcp/compatibility.json');
    expect(compatibility.package.version).toBe(mcp.version);
    const entry = [compatibility.release.prepared, compatibility.release.published].find(
      (e) => e?.version === mcp.version,
    );
    // mcp 0.11.0 ships only on the SDK 0.11.0; its dependency is whatever the published pin is.
    expect(entry.sessSdkVersion).toBe('0.11.0');
    expect(json('adapters/mcp/package.json').dependencies['@sess.si/sdk']).toBe(pin.version);
    expect(text('adapters/mcp/CHANGELOG.md')).toMatch(
      new RegExp(`^## ${mcp.version.replace(/\./g, '\\.')}`, 'm'),
    );
  });

  // The openclaw adapter is prepared as 0.4.1 (Sess L-892); its dependency is the published pin.
  it('@sess.si/openclaw is 0.4.1 in every record, and depends exactly on the published pin', () => {
    const openclaw = json('adapters/openclaw/package.json');
    expect(openclaw.version).toBe('0.4.1');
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

  // L-384: the version lines a reader copies name the version being released.
  // Changed expectation (Sess founder 2026-12-16 about 22:40Z item 1, "Clearly distinguish
  // unpublished candidates from available releases"; ASTRA, Sess research #1975): a line a reader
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

  // Fable message 836 item 2b: "The release check refuses a tag of a version while any line in the
  // package says that version is not published." Once the package version's changelog entry is dated
  // (the state above), no file either package packs says that version is not yet published, nor do
  // docs/api.md and the connector's README, packed or not. Each package's `files` names what it
  // packs; `dist/` is built from `src/**/*.ts`, so its source is read. Before the release, the
  // expectations above stand alone.
  it('once released, no shipped line says the package version is not yet published', () => {
    if (installable !== sdk) return;
    const walk = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
      );
    const packed = (base: string) =>
      (json(join(base, 'package.json')).files as string[]).flatMap((entry) =>
        entry === 'dist/' ? walk(join(base, 'src')) : [join(base, entry)],
      );
    const files = [
      ...new Set([...packed('.'), ...packed('adapters/mcp'), 'docs/api.md', 'adapters/mcp/README.md']),
    ];
    expect(files).toEqual(
      expect.arrayContaining([
        'README.md',
        'CHANGELOG.md',
        'adapters/mcp/CHANGELOG.md',
        'adapters/mcp/compatibility.json',
        'src/index.ts',
        'adapters/mcp/src/tools.ts',
      ]),
    );
    expect(unpublishedLines(Object.fromEntries(files.map((f) => [f, text(f)])), sdk)).toEqual([]);
    // The two "In <version>, not yet published." lines read "Since <version>." at the release.
    for (const file of ['docs/api.md', 'adapters/mcp/README.md']) {
      expect(text(file), file).toContain(`Since ${sdk}.`);
      expect(text(file), file).not.toContain(`In ${sdk}, not yet published`);
    }
  });

  it('the not-yet-published scan finds each form it refuses, and passes other versions (controls)', () => {
    expect(
      unpublishedLines(
        {
          'a.md': 'In 1.2.0, not yet published. `answer` answers.',
          'b.md': '`1.1.0` is the current release; `1.2.0` is not\n  yet published.',
          'c.json': '{ "status": "1.2.0 was prepared, not yet published, with schema 9." }',
          'CHANGELOG.md':
            '# Changelog\n\n## 1.2.0\n\nPrepared, not yet published.\n\n## 1.1.0 — 2026-01-01\n',
        },
        '1.2.0',
      ),
    ).toEqual([
      'a.md: In 1.2.0, not yet published.',
      'b.md: `1.1.0` is the current release; `1.2.0` is not yet published.',
      'c.json: "1.2.0 was prepared, not yet published, with schema 9." }',
      // Once as the sentence that follows its heading, once as a line of the version's own section.
      'CHANGELOG.md: # Changelog ## 1.2.0 Prepared, not yet published.',
      'CHANGELOG.md: Prepared, not yet published.',
    ]);
    expect(
      unpublishedLines(
        {
          'a.md': 'Since 1.2.0. The unpublished 1.2.0-rc.1 below. 1.2.01 is not published.',
          'CHANGELOG.md':
            '## 1.2.0 — 2026-01-02\n\n- Shipped.\n\n## 1.0.0 — 2025-01-01\n\nUnpublished candidate.\n',
        },
        '1.2.0',
      ),
    ).toEqual([]);
  });

  // ASTRA-SDK-105-1: the README installs and names the published release (the record's
  // `publication`), never a version that is only prepared; at publication the record and the
  // README move together to the package version.
  // Changed expectation (the SDK 0.10.0 registry transition): while the package version is ahead of
  // the published release, the README's SDK is the published release's own (`publication.sessSdk`:
  // 0.4.0 is on 0.9.0), not the prepared package's dependency, which this transition moved to 0.10.0.
  it('the openclaw README installs and names its published release, on the SDK it depends on', () => {
    const manifest = json('adapters/openclaw/package.json');
    const compatibility = json('adapters/openclaw/compatibility.json');
    const published = compatibility.publication.version as string;
    if (published !== manifest.version)
      expect(compatibility.status).toContain(`${manifest.version} was prepared for npm dist-tag latest`);
    const readme = text('adapters/openclaw/README.md');
    const installs = [...readme.matchAll(/npm:@sess\.si\/openclaw@(\S+)/g)].map((m) => m[1]);
    expect(installs.length).toBeGreaterThan(0);
    for (const version of installs) expect(version).toBe(published);
    const status = readme.split('\n').find((line) => line.startsWith('> **Status:**'))!;
    expect(status).toContain(`\`${published}\` is the current release`);
    const publishedSdk = /^(\d+\.\d+\.\d+) \(registry\)$/.exec(compatibility.publication.sessSdk)?.[1];
    expect(publishedSdk).toBeDefined();
    if (published === manifest.version) expect(manifest.dependencies['@sess.si/sdk']).toBe(publishedSdk);
    expect(status).toContain(`It depends on \`@sess.si/sdk@${publishedSdk}\`.`);
  });

  // The README's "Check a receipt" lines (founder 2026-12-03 02:52Z item 6): each runs the SDK at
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
