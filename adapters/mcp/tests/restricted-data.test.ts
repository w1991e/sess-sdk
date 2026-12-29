// What a Sess form is not for, as a client receives it: once in the description of each tool that
// writes a form, and nowhere else in what the server sends. The words are written out here, so a
// change to the constant, or to one tool's copy of it, fails.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '../src/http.js';
import { createSessMcpServer } from '../src/server.js';
import { RESTRICTED_DATA, TOOL_CATALOG } from '../src/tools.js';
import { hostedVerifyBounds, ReceiptVerifier } from '../src/verify.js';

const SENTENCE =
  'A Sess form is not for collecting payment card details, government ID numbers, medical information, passwords, API keys, sign-in codes or other authentication secrets. Anyone who holds the link can open the page.';
/** Each tool that writes a form, with the words the sentence follows. */
const FOLLOWS: Readonly<Record<string, string>> = {
  sess_request: 'A second sess_request makes a second exchange and leaves the first open.',
  sess_publish:
    'Show a follow-up to the person or agent who answered, on the same private link. Group replies each finish separately.',
  sess_ask: 'A second sess_ask makes a second exchange and leaves the first open.',
  sess_inbox: 'The question is shaped as in sess_ask and cannot be changed later.',
};
/** Pieces of the sentence, so that a reworded or partial copy is seen too. */
const PIECES = [
  'A Sess form is not for',
  'payment card details',
  'government ID numbers',
  'medical information',
  'authentication secrets',
  'Anyone who holds the link can open the page',
];
const count = (text: string, piece: string) => text.split(piece).length - 1;

it('says what a form is not for once in each tool that writes one, and nowhere else', async () => {
  expect(RESTRICTED_DATA).toBe(SENTENCE);
  // Every permission on: the whole catalog, as a hosted connection lists it.
  const created = createSessMcpServer({
    env: {},
    inboxes: true,
    answering: true,
    agents: true,
    invoking: true,
    receipts: true,
    verifier: new ReceiptVerifier({
      bounds: hostedVerifyBounds(DEFAULT_MAX_BODY_BYTES),
      issuer: () => 'https://issuer.example',
    }),
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  try {
    await created.connect(remote);
    await client.connect(local);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOL_CATALOG.map(({ tool }) => tool.name));
    for (const { description, ...rest } of tools) {
      const follows = FOLLOWS[rest.name];
      const times = follows === undefined ? 0 : 1;
      expect(count(description!, SENTENCE), rest.name).toBe(times);
      if (follows !== undefined) expect(description, rest.name).toContain(`${follows} ${SENTENCE} `);
      for (const piece of PIECES) {
        expect(count(description!, piece), `${rest.name}: ${piece}`).toBe(times);
        // Titles, inputs, results and hints.
        expect(JSON.stringify(rest), `${rest.name}, outside its description: ${piece}`).not.toContain(piece);
      }
    }
    expect(tools.filter((t) => t.name in FOLLOWS)).toHaveLength(4);
    for (const piece of PIECES) expect(client.getInstructions()).not.toContain(piece);
  } finally {
    await client.close();
    await created.server.close();
  }
});
