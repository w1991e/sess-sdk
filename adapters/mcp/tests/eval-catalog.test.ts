import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '../src/http.js';
import { createSessMcpServer } from '../src/server.js';
import { TOOL_CATALOG } from '../src/tools.js';
import { hostedVerifyBounds, ReceiptVerifier } from '../src/verify.js';

it('the saved mock catalog matches tools/list with every hosted permission and HTTP receipt limits', async () => {
  const saved = JSON.parse(readFileSync('listings/plugin-evals/mocks/sess/_tools.json', 'utf8'));
  const bounds = hostedVerifyBounds(DEFAULT_MAX_BODY_BYTES);
  expect(bounds).toBeDefined();
  const created = createSessMcpServer({
    env: {},
    inboxes: true,
    answering: true,
    agents: true,
    invoking: true,
    receipts: true,
    verifier: new ReceiptVerifier({ bounds, issuer: () => 'https://issuer.example' }),
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  try {
    await created.connect(remote);
    await client.connect(local);
    const result = await client.listTools();
    expect(result.tools.map((tool) => tool.name)).toEqual(TOOL_CATALOG.map(({ tool }) => tool.name));
    expect(saved).toEqual(result);
  } finally {
    await client.close();
    await created.server.close();
  }
});
