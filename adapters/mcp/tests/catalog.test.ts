// The complete sess-mcp-tools/10 catalog on a hosted connection: eleven tools where the grant holds
// every scope and the deployment turns every option on, and exactly the subsets a missing scope or
// a feature turned off leaves. No tool is listed that its connection is not allowed, and a call to
// an unlisted tool is refused before anything is sent. Listing only: nothing here reaches Sess.
import { afterEach, describe, expect, it } from 'vitest';
import { AGENTS_SCOPE, INVOKE_SCOPE } from '../src/agent-words.js';
import { ANSWER_SCOPE } from '../src/answer-words.js';
import { RECEIPTS_SCOPE } from '../src/receipt-words.js';
import { hostedTools } from '../src/http.js';
import { INBOX_PERMISSION_LINE } from '../src/operations.js';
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
  // Changed expectation (sess-mcp-tools/14): the record check and the export, each its own tool.
  'sess_verify_record',
  'sess_receipts',
  'sess_export_receipts',
];
const RECEIPT_TOOLS = ['sess_receipts', 'sess_export_receipts'];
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
async function listed(
  scopes: string[],
  off: { receipts?: boolean; verify?: boolean; recordOption?: boolean } = {},
) {
  const sent: string[] = [];
  const touched = new Proxy({} as Record<string, unknown>, {
    get: (_t, key) => {
      if (typeof key === 'string' && key !== 'then') sent.push(key);
      return undefined;
    },
  });
  // The inbox operations: any touch is recorded (a call that reaches them would read or send).
  const inboxes: string[] = [];
  const inboxTouched = new Proxy({} as Record<string, unknown>, {
    get: (_t, key) => {
      if (typeof key === 'string' && key !== 'then') inboxes.push(key);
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
        ({
          sessions: {},
          receipts: {},
          agents: touched,
          runs: touched,
          evidence: touched,
          inboxes: inboxTouched,
        }) as never,
      startOrigin: START_ORIGIN,
      ...(off.receipts ? {} : { receipts: true }),
      // An SDK with checkReceiptFile and its archivalRecord option (0.12.1, its two exports), one
      // without the option (0.12.0), or one without checkReceiptFile (0.11.0).
      createVerifier: (bounds) =>
        new ReceiptVerifier({
          issuer: () => 'https://api.sess.test',
          sdk: off.verify
            ? {}
            : {
                checkReceiptFile: () => Promise.reject(new Error('not called')),
                ...(off.recordOption
                  ? {}
                  : { ARCHIVAL_RECORD_REFUSED: 'refused', ARCHIVAL_RECORD_REQUIRED: 'required' }),
              },
          bounds,
        }),
    },
  });
  const client = await modernClient(h.url, 'mcp-token-alice');
  const names = (await client.listTools()).tools.map((t) => t.name);
  return { client, names, sent, link, inboxes };
}

describe('the hosted catalog: eleven tools, each listed only under its own condition', () => {
  it('lists all eleven, in catalog order, for a grant holding every scope with every option on', async () => {
    expect(TOOL_CATALOG.map((e) => e.tool.name)).toEqual(ELEVEN);
    const { names, sent } = await listed(ALL_SCOPES);
    expect(names).toEqual(ELEVEN);
    expect(sent).toEqual([]);
  });

  it.each([
    ['sess:receipts absent', ALL_SCOPES.filter((s) => s !== RECEIPTS_SCOPE), {}, RECEIPT_TOOLS],
    ['reading receipts turned off', ALL_SCOPES, { receipts: true }, RECEIPT_TOOLS],
    // Changed expectation (sess-mcp-tools/14): without checkReceiptFile, neither check is listed.
    ['an SDK without checkReceiptFile', ALL_SCOPES, { verify: true }, ['sess_verify', 'sess_verify_record']],
    // The rule: sess_verify_record only where the SDK has the archivalRecord option.
    ['an SDK without the archivalRecord option', ALL_SCOPES, { recordOption: true }, ['sess_verify_record']],
    [
      'only sess:interact',
      [SCOPE],
      {},
      // Changed expectation (inbox visibility): sess_inbox is listed only with sess:inboxes.
      [
        'sess_inbox',
        'sess_read_link',
        'sess_answer',
        'sess_read_agent',
        'sess_agent',
        'sess_read_run',
        'sess_invoke',
        ...RECEIPT_TOOLS,
      ],
    ],
  ] as const)('with %s, lists exactly the rest', async (_label, scopes, off, absent) => {
    const { client, names, sent } = await listed([...scopes], off);
    expect(names).toEqual(ELEVEN.filter((n) => !(absent as readonly string[]).includes(n)));
    if ((absent as readonly string[]).includes('sess_receipts')) {
      // Unlisted is also uncallable: refused before anything is read or sent.
      for (const [name, args] of [
        ['sess_receipts', { operation: 'list' }],
        ['sess_export_receipts', { from_sequence: 1, to_sequence: 2 }],
      ] as const) {
        const result = await client.callTool({ name, arguments: { ...args } });
        expect(result.isError).toBe(true);
        expect(toolPayload(result).error).toMatchObject({ code: 'NOT_ALLOWED' });
      }
    }
    if ((absent as readonly string[]).includes('sess_verify_record')) {
      // Unlisted is also uncallable: refused before its arguments are read, nothing sent.
      const result = await client.callTool({ name: 'sess_verify_record', arguments: { content: '{}' } });
      expect(result.isError).toBe(true);
      expect(toolPayload(result).error).toMatchObject({ code: 'NOT_CONFIGURED' });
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

  // Visibility by permission: every one of the 32 combinations of the five optional scopes beside
  // sess:interact. The exact tool list, sess_response's exact fields, and every hidden tool or field
  // refused NOT_ALLOWED before dispatch, with nothing read or sent.
  const OPTIONAL: readonly (readonly [string, readonly string[]])[] = [
    [INBOX_SCOPE, ['sess_inbox']],
    [ANSWER_SCOPE, ['sess_read_link', 'sess_answer']],
    [AGENTS_SCOPE, ['sess_read_agent', 'sess_agent']],
    [INVOKE_SCOPE, ['sess_read_run', 'sess_invoke']],
    [RECEIPTS_SCOPE, RECEIPT_TOOLS],
  ];
  const RESPONSE_FIELDS = ['handle', 'revision', 'wait_ms', 'cursor', 'recent'];
  const INBOX_FIELDS = ['inbox', 'list_inboxes', 'view', 'check_names'];
  const DENIED_INBOX_CALLS: Record<string, unknown>[] = [
    { inbox: 'weekly-report' },
    { list_inboxes: true },
    { check_names: ['weekly-report'] },
    { handle: 'not-a-handle', revision: 1, view: 'all' },
  ];
  it.each(
    Array.from({ length: 32 }, (_v, bits) => OPTIONAL.filter((_o, i) => bits & (1 << i))).map((held) => [
      held.map(([scope]) => scope).join(' + ') || 'only sess:interact',
      held,
    ]),
  )(
    'with %s, lists exactly its tools and fields, and refuses the rest before dispatch',
    async (_label, held) => {
      const families = held as typeof OPTIONAL;
      const scopes = [SCOPE, ...families.map(([scope]) => scope)];
      const { client, names, sent, link, inboxes } = await listed(scopes);
      const allowed = new Set(families.flatMap(([, tools]) => tools));
      const hidden = OPTIONAL.flatMap(([, tools]) => tools).filter((t) => !allowed.has(t));
      expect(names).toEqual(ELEVEN.filter((n) => !hidden.includes(n)));
      const advertised = (await client.listTools()).tools;
      // The exported read-only view answers exactly what the server lists, tool for tool.
      expect(JSON.parse(JSON.stringify(advertised))).toEqual(
        JSON.parse(JSON.stringify(hostedTools(scopes, { receipts: true, checkingRecords: true }))),
      );
      const response = advertised.find((t) => t.name === 'sess_response')!;
      const fields = Object.keys(response.inputSchema.properties ?? {}).sort();
      const withInbox = scopes.includes(INBOX_SCOPE);
      expect(fields).toEqual([...RESPONSE_FIELDS, ...(withInbox ? INBOX_FIELDS : [])].sort());
      expect(response.description?.includes('list_inboxes')).toBe(withInbox);
      for (const tool of hidden) {
        const result = await client.callTool({ name: tool, arguments: { not_an_argument: true } });
        expect(result.isError, tool).toBe(true);
        expect(toolPayload(result).error, tool).toMatchObject({ code: 'NOT_ALLOWED' });
      }
      if (!withInbox)
        for (const args of DENIED_INBOX_CALLS) {
          const result = await client.callTool({ name: 'sess_response', arguments: args });
          expect(result.isError).toBe(true);
          expect(toolPayload(result).error).toMatchObject({
            code: 'NOT_ALLOWED',
            message: INBOX_PERMISSION_LINE,
          });
        }
      expect(sent).toEqual([]);
      expect(inboxes).toEqual([]);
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
      'sess_verify_record',
      ...RECEIPT_TOOLS,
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

// The whole advertised tool, not only its input fields: without sess:inboxes no title, description,
// field help, output schema key or enum names an inbox operation (sess_inbox, reading or listing
// inboxes, checking names, marking read). Answering someone else's inbox address with
// sess_read_link and sess_answer is an answer, not an inbox operation, and stays.
describe('without sess:inboxes, nothing advertised names an inbox operation', () => {
  // sess_agent's description keeps its signed contrast ("unlike an inbox, which collects requests to
  // read later") and the plan's shared count of addresses: neither offers an inbox operation.
  const INBOX_OPERATION =
    /sess_inbox|list_inboxes|check_names|mark_read|answers and inboxes|read an inbox|inbox's name|with inbox\b/i;
  const findings = (tools: readonly unknown[]): string[] => {
    const out: string[] = [];
    const walk = (v: unknown, path: string) => {
      if (typeof v === 'string') {
        if (INBOX_OPERATION.test(v)) out.push(`${path}: ${v}`);
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === 'object')
        for (const [k, x] of Object.entries(v)) {
          // sess_response's inbox results (sess_verify's `answers` is a receipt's, not an inbox's).
          if (
            path.startsWith('sess_response') &&
            /^(inbox|inboxes|list_inboxes|check_names|names|view|answers)$/.test(k)
          )
            out.push(`${path}.${k} (key)`);
          walk(x, `${path}.${k}`);
        }
    };
    for (const tool of tools) walk(tool, (tool as { name: string }).name);
    return out;
  };
  const OPTIONAL_SCOPES = [ANSWER_SCOPE, AGENTS_SCOPE, INVOKE_SCOPE, RECEIPTS_SCOPE];
  it.each(
    Array.from({ length: 16 }, (_v, bits) => OPTIONAL_SCOPES.filter((_s, i) => bits & (1 << i))).map(
      (held) => [held.join(' + ') || 'only sess:interact', held],
    ),
  )('with %s', (_label, held) => {
    expect(findings(hostedTools([SCOPE, ...(held as string[])], { receipts: true }))).toEqual([]);
  });
  it('and with it, the inbox operations are advertised', () => {
    expect(findings(hostedTools([SCOPE, INBOX_SCOPE], { receipts: true })).length).toBeGreaterThan(0);
  });
});
