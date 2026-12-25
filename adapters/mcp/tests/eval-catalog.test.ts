import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '../src/http.js';
import { createSessMcpServer } from '../src/server.js';
import { TOOL_CATALOG } from '../src/tools.js';
import { VERIFY_RECORD_POINTER } from '../src/verify-words.js';
import { hostedVerifyBounds, ReceiptVerifier } from '../src/verify.js';

// Exercise the installed dependency independently of both synthetic capability controls.
// The controls only list tools. They never verify a file.
const unavailable = {
  checkReceiptFile: () => {
    throw Error('unexpected verification');
  },
};
const available = {
  ...unavailable,
  ARCHIVAL_RECORD_REFUSED: 'refused',
  ARCHIVAL_RECORD_REQUIRED: 'required',
};
const installed = JSON.parse(readFileSync('node_modules/@sess.si/sdk/package.json', 'utf8')).version;
it.each([
  ['installed SDK', undefined, installed !== '0.12.0'],
  ['without the record option', unavailable, false],
  ['with the record option', available, true],
] as const)('matches the saved hosted catalog and limits on %s', async (_name, sdk, records) => {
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
    verifier: new ReceiptVerifier({ bounds, sdk, issuer: () => 'https://issuer.example' }),
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  try {
    await created.connect(remote);
    await client.connect(local);
    const result = await client.listTools();
    const names = TOOL_CATALOG.map(({ tool }) => tool.name);
    expect(names).toHaveLength(16);
    expect(saved.tools.map((tool: { name: string }) => tool.name)).toEqual(names);
    if (!records) {
      saved.tools = saved.tools.filter((t: { name: string }) => t.name !== 'sess_verify_record');
      const verify = saved.tools.find((t: { name: string }) => t.name === 'sess_verify');
      verify.description = verify.description.replace(`${VERIFY_RECORD_POINTER} `, '');
    }
    const description = result.tools.find((t) => t.name === 'sess_verify')?.description;
    expect(description?.includes('sess_verify_record')).toBe(records);
    expect(result).toEqual(saved);
  } finally {
    await client.close();
    await created.server.close();
  }
});
