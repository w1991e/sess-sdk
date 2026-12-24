// The complete sess-mcp-tools/10 catalog on a hosted connection: eleven tools where the grant holds
// every scope and the deployment turns every option on, and exactly the subsets a missing scope or
// a feature turned off leaves. No tool is listed that its connection is not allowed, and a call to
// an unlisted tool is refused before anything is sent. Listing only: nothing here reaches Sess.
import { afterEach, describe, expect, it } from 'vitest';
import { AGENTS_SCOPE, INVOKE_SCOPE } from '../src/agent-words.js';
import { ANSWER_SCOPE } from '../src/answer-words.js';
import { RECEIPTS_SCOPE } from '../src/receipt-words.js';
import { INBOX_SCOPE, TOOL_CATALOG } from '../src/tools.js';
import { ReceiptVerifier } from '../src/verify.js';
import { FakeLink, MemoryAnswerBackend } from './answer-fakes.js';
import { SCOPE, modernClient, startHttp, toolPayload, type Harness } from './http-helpers.js';

const START_ORIGIN = 'https://mcp.sess.test';
const ALL_SCOPES = [SCOPE, INBOX_SCOPE, ANSWER_SCOPE, AGENTS_SCOPE, INVOKE_SCOPE, RECEIPTS_SCOPE];
// Changed expectation (sess-mcp-tools/13, the read/write split): fourteen, each reader just
// before its writer and listed with its writer's scope. The name ELEVEN stays for the diff's sake.
const ELEVEN = [
  'sess_request',
  'sess_response',
  'sess_publish',
  'sess_complete',
  'sess_ask',
  'sess_inbox',
  'sess_read_link',
  'sess_answer',
  'sess_read_agent',
  'sess_agent',
  'sess_read_run',
  'sess_invoke',
  'sess_verify',
  'sess_receipts',
];
/** Each scoped family: its scope, and its reader and writer. */
const FAMILIES = [
  [ANSWER_SCOPE, ['sess_read_link', 'sess_answer']],
  [AGENTS_SCOPE, ['sess_read_agent', 'sess_agent']],
  [INVOKE_SCOPE, ['sess_read_run', 'sess_invoke']],
] as const;

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** A hosted connection whose grant holds `scopes`, on a deployment with every option on unless turned off. */
async function listed(scopes: string[], off: { receipts?: boolean; verify?: boolean } = {}) {
  const sent: string[] = [];
  const touched = new Proxy({} as Record<string, unknown>, {
    get: (_t, key) => {
      if (typeof key === 'string' && key !== 'then') sent.push(key);
      return undefined;
    },
  });
  const backend = new MemoryAnswerBackend();
  const link = new FakeLink();
  h = await startHttp({
    overrides: {
      authenticate: (request) =>
        request.headers.get('authorization') === 'Bearer mcp-token-alice'
          ? {
              workspaceId: 'wks_synthetic',
              principalId: 'usr_alice',
              clientId: 'https://host-one.test/client.json',
              grantId: 'grt_alice_one',
              grantGeneration: 'gen_1',
              scopes,
              credential: () => 'sess-cred-alice',
            }
          : undefined,
      answerStore: (binding) => backend.view(binding),
      createLinks: () => link.operations(),
      // Every operation the tools are listed by is present; none is ever called by a listing.
      createClient: () =>
        ({ sessions: {}, receipts: {}, agents: touched, runs: touched, evidence: touched }) as never,
      startOrigin: START_ORIGIN,
      ...(off.receipts ? {} : { receipts: true }),
      // An SDK with checkReceiptFile (0.12.0), or without it (0.11.0).
      createVerifier: (bounds) =>
        new ReceiptVerifier({
          issuer: () => 'https://api.sess.test',
          sdk: off.verify ? {} : { checkReceiptFile: () => Promise.reject(new Error('not called')) },
          bounds,
        }),
    },
  });
  const client = await modernClient(h.url, 'mcp-token-alice');
  const names = (await client.listTools()).tools.map((t) => t.name);
  return { client, names, sent, link };
}

describe('the hosted catalog: eleven tools, each listed only under its own condition', () => {
  it('lists all eleven, in catalog order, for a grant holding every scope with every option on', async () => {
    expect(TOOL_CATALOG.map((e) => e.tool.name)).toEqual(ELEVEN);
    const { names, sent } = await listed(ALL_SCOPES);
    expect(names).toEqual(ELEVEN);
    expect(sent).toEqual([]);
  });

  it.each([
    ['sess:receipts absent', ALL_SCOPES.filter((s) => s !== RECEIPTS_SCOPE), {}, ['sess_receipts']],
    ['reading receipts turned off', ALL_SCOPES, { receipts: true }, ['sess_receipts']],
    ['an SDK without checkReceiptFile', ALL_SCOPES, { verify: true }, ['sess_verify']],
    [
      'only sess:interact',
      [SCOPE],
      {},
      [
        'sess_read_link',
        'sess_answer',
        'sess_read_agent',
        'sess_agent',
        'sess_read_run',
        'sess_invoke',
        'sess_receipts',
      ],
    ],
  ] as const)('with %s, lists exactly the rest', async (_label, scopes, off, absent) => {
    const { client, names, sent } = await listed([...scopes], off);
    expect(names).toEqual(ELEVEN.filter((n) => !(absent as readonly string[]).includes(n)));
    if ((absent as readonly string[]).includes('sess_receipts')) {
      // Unlisted is also uncallable: refused before anything is read or sent.
      const result = await client.callTool({ name: 'sess_receipts', arguments: { operation: 'list' } });
      expect(result.isError).toBe(true);
      expect(toolPayload(result).error).toMatchObject({ code: 'NOT_ALLOWED' });
    }
    expect(sent).toEqual([]);
  });

  // The read/write split (sess-mcp-tools/13): every combination of the three family scopes, across
  // all fourteen tools. A reader is listed and allowed exactly where its writer is; an unlisted one
  // is refused NOT_ALLOWED before its arguments are read (garbage arguments still say NOT_ALLOWED)
  // and before anything is read or sent.
  const COMBINATIONS = [0, 1, 2, 3, 4, 5, 6, 7].map((bits) => FAMILIES.filter((_f, i) => bits & (1 << i)));
  it.each(
    COMBINATIONS.map((held) => [held.map(([scope]) => scope).join(' + ') || 'none of the three', held]),
  )(
    'with %s, lists each reader exactly with its writer and refuses the rest before reading arguments',
    async (_label, held) => {
      const families = held as (typeof COMBINATIONS)[number];
      const heldScopes = families.map(([scope]) => scope as string);
      const others = ALL_SCOPES.filter((s) => !FAMILIES.some(([scope]) => scope === s));
      const { client, names, sent, link } = await listed([...others, ...heldScopes]);
      const allowed = new Set<string>(families.flatMap(([, tools]) => [...tools]));
      const absent: string[] = FAMILIES.flatMap(([, tools]) => [...tools]).filter((t) => !allowed.has(t));
      expect(names).toEqual(ELEVEN.filter((n) => !absent.includes(n)));
      for (const [scope, [reader, writer]] of FAMILIES)
        expect(names.includes(reader)).toBe(heldScopes.includes(scope) && names.includes(writer));
      for (const tool of absent) {
        const result = await client.callTool({ name: tool, arguments: { not_an_argument: true } });
        expect(result.isError).toBe(true);
        expect(toolPayload(result).error).toMatchObject({ code: 'NOT_ALLOWED' });
      }
      expect(sent).toEqual([]);
      expect(link.reads + link.sends + link.keeps).toBe(0);
    },
  );

  it('every tool is a reader or a writer, and its hints say which', () => {
    const readers = [
      'sess_response',
      'sess_read_link',
      'sess_read_agent',
      'sess_read_run',
      'sess_verify',
      'sess_receipts',
    ];
    for (const { tool } of TOOL_CATALOG)
      expect([tool.name, tool.annotations.readOnlyHint]).toEqual([tool.name, readers.includes(tool.name)]);
    for (const name of ['sess_read_link', 'sess_read_agent', 'sess_read_run']) {
      const { tool } = TOOL_CATALOG.find((e) => e.tool.name === name)!;
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
    }
  });
});
