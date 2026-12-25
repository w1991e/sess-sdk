// Every tool description and the server instructions stay within 4,096 characters, as a client
// receives them: Claude Code cuts an upfront description or instructions longer than that. Each is
// counted both ways a client may count it (UTF-16 code units and characters); both stay within it.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '../src/http.js';
import { createSessMcpServer, INSTRUCTIONS } from '../src/server.js';
import { TOOL_CATALOG, verifyTool } from '../src/tools.js';
import { hostedVerifyBounds } from '../src/verify.js';
import { FakeSess, clientFor, env, tempDir } from './helpers.js';

const BUDGET = 4096;

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());

const within = (label: string, text: string) => {
  expect(text.length, `${label}: ${text.length} UTF-16 units`).toBeLessThanOrEqual(BUDGET);
  expect([...text].length, `${label}: ${[...text].length} characters`).toBeLessThanOrEqual(BUDGET);
};

describe('the upfront budget (4,096 characters)', () => {
  it('holds the server instructions and every tool description as a client receives them', async () => {
    const created = createSessMcpServer({ env: env(dir.path), createClient: clientFor(new FakeSess()) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await created.connect(serverSide);
    const client = new Client({ name: 'budget-test', version: '0.0.0' });
    await client.connect(clientSide);
    try {
      const instructions = client.getInstructions()!;
      expect(instructions).toBe(INSTRUCTIONS);
      within('instructions', instructions);
      // The tools a local server lists, as received.
      const { tools } = await client.listTools();
      for (const tool of tools) within(tool.name, tool.description!);
      // Every tool the full catalog has (what a hosted connection lists with every scope and option
      // on), and sess_verify in its hosted form, as their JSON reaches a client.
      const received = (text: string) => JSON.parse(JSON.stringify(text)) as string;
      for (const { tool } of TOOL_CATALOG) within(tool.name, received(tool.description));
      within(
        'sess_verify (hosted)',
        received(verifyTool(hostedVerifyBounds(DEFAULT_MAX_BODY_BYTES)!).description),
      );
    } finally {
      await client.close();
    }
  });
});
