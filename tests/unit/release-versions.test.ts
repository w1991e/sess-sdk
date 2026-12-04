// The 0.9.0 release's versions (Sess Decision 0019 rule 6, the agent's result; L-444, L-570): the
// SDK 0.9.0; @sess.si/mcp bumped in the same release (0.9.0, which ships only on the SDK 0.9.0);
// @sess.si/create-agent 0.3.3, whose template depends exactly on the SDK 0.9.0; and the openclaw
// adapter 0.4.0, released with it (L-570), whose dependency moves to the SDK 0.9.0. Consumers
// install only published SDK versions, so the template's and the adapters' dependency stays on
// the published pin (release/sdk-candidate.json) while 0.9.0 is a prepared successor
// (release/sdk-next-candidate.json), and moves to 0.9.0 at the registry transition
// (`npm run pin:update`, docs/releasing.md). These tests hold both states. They name this
// release's numbers on purpose: the next release's version bump updates them (was 0.8.0, 0.8.0,
// 0.3.2, and openclaw 0.3.0 not bumped).
import { existsSync, readFileSync } from 'node:fs';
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

describe('the 0.9.0 release versions', () => {
  it('the SDK is 0.9.0, and the root packs it as the prepared successor or as the pin', () => {
    expect(sdk).toBe('0.9.0');
    expect(SDK_VERSION).toBe(sdk);
    expect((next ?? pin).version).toBe(sdk);
  });

  it('create-agent is 0.3.3, and its template depends exactly on the SDK 0.9.0 once 0.9.0 is the pin', () => {
    const initializer = json('create-agent/package.json');
    expect(initializer.version).toBe('0.3.3');
    expect(text('create-agent/template/agent.mjs')).toContain(
      `const USER_AGENT = 'sess-create-agent/${initializer.version}';`,
    );
    const template = json('create-agent/template/package.json').dependencies['@sess.si/sdk'];
    // Always the published pin, never a range or an unpublished version.
    expect(template).toBe(pin.version);
    // After the registry transition (no prepared successor), the template is 0.9.0.
    if (!next) expect(template).toBe(sdk);
    else expect(next.version).toBe(sdk);
  });

  it('@sess.si/mcp is 0.9.0 in every record, and ships only on the SDK 0.9.0', () => {
    const mcp = json('adapters/mcp/package.json');
    expect(mcp.version).toBe('0.9.0');
    expect(text('adapters/mcp/src/version.ts')).toContain(`export const VERSION = '${mcp.version}';`);
    const server = json('adapters/mcp/server.json');
    expect([server.version, server.packages[0].version]).toEqual([mcp.version, mcp.version]);
    const compatibility = json('adapters/mcp/compatibility.json');
    expect(compatibility.package.version).toBe(mcp.version);
    const entry = [compatibility.release.prepared, compatibility.release.published].find(
      (e) => e?.version === mcp.version,
    );
    expect(entry.sessSdkVersion).toBe(sdk);
    expect(text('adapters/mcp/CHANGELOG.md')).toMatch(
      new RegExp(`^## ${mcp.version.replace(/\./g, '\\.')}`, 'm'),
    );
  });

  // L-570: the openclaw adapter is released with this SDK; its dependency is the published pin
  // until the registry transition moves it to 0.9.0.
  it('@sess.si/openclaw is 0.4.0 in every record, and depends exactly on the SDK 0.9.0 once 0.9.0 is the pin', () => {
    const openclaw = json('adapters/openclaw/package.json');
    expect(openclaw.version).toBe('0.4.0');
    expect(json('adapters/openclaw/openclaw.plugin.json').version).toBe(openclaw.version);
    expect(json('adapters/openclaw/compatibility.json').version).toBe(openclaw.version);
    expect(text('adapters/openclaw/src/doctor.ts')).toContain(
      `export const PLUGIN_VERSION = '${openclaw.version}';`,
    );
    expect(text('adapters/openclaw/CHANGELOG.md')).toMatch(
      new RegExp(`^## ${openclaw.version.replace(/\./g, '\\.')}$`, 'm'),
    );
    const dependency = openclaw.dependencies['@sess.si/sdk'];
    expect(dependency).toBe(pin.version);
    if (!next) expect(dependency).toBe(sdk);
    else expect(next.version).toBe(sdk);
  });

  // L-384: the version lines a reader copies name the version being released.
  it('the SDK README installs the package version, exactly', () => {
    const lines = text('README.md')
      .split('\n')
      .filter((line) => /^npm (?:install|i) .*@sess\.si\/sdk/.test(line));
    expect(lines).toEqual([`npm install --save-exact @sess.si/sdk@${sdk}`]);
  });

  it('the openclaw README installs and names its package version, on the SDK being released', () => {
    const openclaw = json('adapters/openclaw/package.json').version as string;
    const readme = text('adapters/openclaw/README.md');
    const installs = [...readme.matchAll(/npm:@sess\.si\/openclaw@(\S+)/g)].map((m) => m[1]);
    expect(installs.length).toBeGreaterThan(0);
    for (const version of installs) expect(version).toBe(openclaw);
    const status = readme.split('\n').find((line) => line.startsWith('> **Status:**'))!;
    expect(status).toContain(`\`${openclaw}\` is the current release`);
    expect(status).toContain(`It depends on \`@sess.si/sdk@${sdk}\`.`);
  });

  // The README's "Check a receipt" lines (founder 2026-12-03 02:52Z item 6): each runs the SDK at
  // the package version, and the receipt PDF's line comes first.
  it('every README `npx @sess.si/sdk@X verify` line names the package version, the PDF first', () => {
    const lines = text('README.md')
      .split('\n')
      .filter((line) => /^npx @sess\.si\/sdk@\S+ verify /.test(line));
    expect(lines).toEqual([
      `npx @sess.si/sdk@${sdk} verify receipt.pdf`,
      `npx @sess.si/sdk@${sdk} verify kept-conversation.json`,
      `npx @sess.si/sdk@${sdk} verify bundle.json --keys sess-receipt-keys.json`,
    ]);
    for (const match of text('README.md').matchAll(/npx @sess\.si\/sdk@(\S+) verify/g)) {
      expect(match[1]).toBe(sdk);
    }
  });
});
