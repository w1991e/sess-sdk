// Real, validating MCP clients, the stdio row: the connector's stdio entry in a spawned
// process (tests/fixtures/stdio-answer-server.mjs: the root SDK's `readLink` decoding a synthetic
// response), driven by the official MCP client 1.32.1, which lists the tools first and so validates
// each read's structuredContent against sess_answer's listed output schema. Three reads: a private
// link, an active public Ask and an active inbox. Synthetic links, a temporary state directory and
// no network: the child's fetch never leaves it.
//
// The child runs plain JavaScript on every Node the adapter supports (22.14.0 up): before spawning,
// the connector's stdio entry, src/server.ts, is bundled with the root SDK's source into the
// temporary directory by rolldown, the bundler vitest's vite already installs. Node's own type
// stripping and `registerHooks` are not on 22.14.0, the adapter's floor.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'rolldown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_LINK_NOTE } from '../src/answer-words.js';
import { TOOL_NAMES } from '../src/tools.js';
import { env, tempDir } from './helpers.js';

const code = () => randomBytes(16).toString('base64url');
const LINKS = {
  private: `/n/${code()}`,
  ask: `/n/${code()}`,
  address: `/a/chem-${randomBytes(3).toString('hex')}`,
} as const;
const href = (path: string) => `https://sess.test${path}`;

const adapter = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
// The connector's stdio entry over the repository root's SDK source, whose own dependencies
// resolve to this package's copies, as vitest.config.ts aliases them; node: built-ins stay external.
async function bundleEntry(outDir: string): Promise<string> {
  const file = join(outDir, 'stdio-entry.mjs');
  await build({
    input: adapter('src/server.ts'),
    platform: 'node',
    logLevel: 'silent',
    resolve: {
      alias: {
        '@sess.si/sdk': fileURLToPath(new URL('../../../src/index.ts', import.meta.url)),
        jose: adapter('node_modules/jose'),
        canonicalize: adapter('node_modules/canonicalize'),
        standardwebhooks: adapter('node_modules/standardwebhooks'),
      },
      extensionAlias: { '.js': ['.ts', '.js'] },
    },
    output: { file, format: 'esm' },
    write: true,
  });
  return file;
}

let dir: ReturnType<typeof tempDir>;
let client: Client;
let stderr = '';
beforeAll(async () => {
  dir = tempDir();
  const entry = await bundleEntry(dir.path);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/stdio-answer-server.mjs', import.meta.url)), entry],
    // Exactly this environment: nothing inherited.
    env: {
      ...(env(dir.path) as Record<string, string>),
      SESS_TEST_LINKS: JSON.stringify(
        Object.fromEntries(Object.entries(LINKS).map(([kind, path]) => [path, kind])),
      ),
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  client = new Client({ name: 'stdio-l1038', version: '0.0.0' });
  await client.connect(transport);
  // Listed first: from here the client validates every sess_answer result.
  const { tools } = await client.listTools();
  // Changed expectation (sess_verify_record): the child runs the repository's SDK source, which from
  // 0.12.1 has checkReceiptFile's archivalRecord option, so both checks are listed after sess_answer.
  expect(tools.map((t) => t.name)).toEqual([
    ...TOOL_NAMES,
    'sess_read_link',
    'sess_answer',
    'sess_verify',
    'sess_verify_record',
  ]);
}, 60_000);
afterAll(async () => {
  await client?.close();
  dir?.cleanup();
});

const read = async (path: string) => {
  const result = await client.callTool({ name: 'sess_read_link', arguments: { link: href(path) } });
  expect(result.isError).toBeFalsy();
  return (result.structuredContent as { link: Record<string, unknown> }).link;
};

describe('stdio, SDK 1.32.1: the spawned connector’s reads validate in the client', () => {
  it('1. a private link reads active, with no start note', async () => {
    const link = await read(LINKS.private);
    expect(link).toMatchObject({ state: 'active', revision: 1 });
    expect(link).not.toHaveProperty('start');
    // As signed: of the link's help, the tool relays `what` alone; the fixture
    // serves five more members, the guide's address among them.
    expect(link.help).toEqual({ what: 'A question for you.' });
    expect(JSON.stringify(link)).not.toContain('/guide');
  });

  it('2. an active public Ask reads with the connector’s start note', async () => {
    expect(await read(LINKS.ask)).toMatchObject({ state: 'active', revision: 1, start: PUBLIC_LINK_NOTE });
  });

  it('3. an active inbox reads with the connector’s start note', async () => {
    expect(await read(LINKS.address)).toMatchObject({
      state: 'active',
      revision: 1,
      start: PUBLIC_LINK_NOTE,
    });
    // No diagnostic line names a link.
    for (const path of Object.values(LINKS)) expect(stderr).not.toContain(path);
  });
});
