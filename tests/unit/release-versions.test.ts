// The 0.7.0 release's versions (founder 2026-11-29 18:26Z item 5): the SDK 0.7.0; @sess.si/mcp
// bumped in the same release (0.7.0, which ships only on the SDK 0.7.0); @sess.si/create-agent
// 0.3.1, whose template depends exactly on the SDK 0.7.0. The openclaw adapter is not released
// with it. Consumers install only published SDK versions, so the template's and the adapters'
// dependency stays on the published pin (release/sdk-candidate.json) while 0.7.0 is a prepared
// successor (release/sdk-next-candidate.json), and moves to 0.7.0 at the registry transition
// (`npm run pin:update`, docs/releasing.md). These tests hold both states. They name this
// release's numbers on purpose: the next release's version bump updates them.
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

describe('the 0.7.0 release versions', () => {
  it('the SDK is 0.7.0, and the root packs it as the prepared successor or as the pin', () => {
    expect(sdk).toBe('0.7.0');
    expect(SDK_VERSION).toBe(sdk);
    expect((next ?? pin).version).toBe(sdk);
  });

  it('create-agent is 0.3.1, and its template depends exactly on the SDK 0.7.0 once 0.7.0 is the pin', () => {
    const initializer = json('create-agent/package.json');
    expect(initializer.version).toBe('0.3.1');
    expect(text('create-agent/template/agent.mjs')).toContain(
      `const USER_AGENT = 'sess-create-agent/${initializer.version}';`,
    );
    const template = json('create-agent/template/package.json').dependencies['@sess.si/sdk'];
    // Always the published pin, never a range or an unpublished version.
    expect(template).toBe(pin.version);
    // Item 5's pin: after the registry transition (no prepared successor), the template is 0.7.0.
    if (!next) expect(template).toBe(sdk);
    else expect(next.version).toBe(sdk);
  });

  it('@sess.si/mcp is 0.7.0 in every record, and ships only on the SDK 0.7.0', () => {
    const mcp = json('adapters/mcp/package.json');
    expect(mcp.version).toBe('0.7.0');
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

  it('the openclaw adapter is not bumped in this release', () => {
    expect(json('adapters/openclaw/package.json').version).toBe('0.3.0');
  });
});
