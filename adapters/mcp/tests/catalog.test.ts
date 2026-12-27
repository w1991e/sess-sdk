// The complete sess-mcp-tools/10 catalog on a hosted connection: eleven tools where the grant holds
// every scope and the deployment turns every option on, and exactly the subsets a missing scope or
// a feature turned off leaves. No tool is listed that its connection is not allowed, and a call to
// an unlisted tool is refused before anything is sent. Listing only: nothing here reaches Sess.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENTS_SCOPE, INVOKE_SCOPE } from '../src/agent-words.js';
import { ANSWER_SCOPE } from '../src/answer-words.js';
import { RECEIPTS_SCOPE } from '../src/receipt-words.js';
import { hostedTools } from '../src/http.js';
import { INBOX_PERMISSION_LINE } from '../src/operations.js';
import { createSessMcpServer } from '../src/server.js';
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

  // The default permissions against all six. Which permissions Sess grants when an app asks for none
  // (sess:interact, sess:inboxes, sess:answer) is decided by the Sess server and defined only there,
  // so DEFAULT_SCOPES is written out here and proven by the server's own tests. This proves the
  // connector's side: the tools each grant lists. Ten holds with every capability enabled. The
  // default grant lists fewer without the answer store (sess_read_link and sess_answer), without
  // receipt checking (sess_verify and sess_verify_record), or on an SDK without the archivalRecord
  // option (sess_verify_record).
  it('a grant of the default permissions lists ten tools, and one of all six lists sixteen: the six of managing agents, invoking agents and receipts differ', async () => {
    const DEFAULT_SCOPES = [SCOPE, INBOX_SCOPE, ANSWER_SCOPE];
    const byDefault = await listed(DEFAULT_SCOPES);
    await h!.close();
    h = undefined;
    const all = await listed(ALL_SCOPES);
    expect(byDefault.names).toHaveLength(10);
    expect(all.names).toHaveLength(16);
    const differ = all.names.filter((n) => !byDefault.names.includes(n));
    expect(differ).toEqual([
      'sess_read_agent',
      'sess_agent',
      'sess_read_run',
      'sess_invoke',
      'sess_receipts',
      'sess_export_receipts',
    ]);
    expect(byDefault.names).toEqual(all.names.filter((n) => !differ.includes(n)));
    // They are exactly the catalog's tools listed with one of the three permissions.
    const named: string[] = [AGENTS_SCOPE, INVOKE_SCOPE, RECEIPTS_SCOPE];
    expect(differ).toEqual(
      TOOL_CATALOG.filter((e) => e.listedWith !== undefined && named.includes(e.listedWith)).map(
        (e) => e.tool.name,
      ),
    );
  });

  // The read/write split (sess-mcp-tools/13): every combination of the three family scopes, across
  // all fourteen tools. A reader is listed and allowed exactly where its writer is; an unlisted one
  // is refused NOT_ALLOWED before its arguments are read (garbage arguments still say NOT_ALLOWED)
  // and before anything is read or sent.
  // Changed expectation (sess-mcp-tools/14): 32 combinations, the eight of the three families
  // times verification offered (an SDK with checkReceiptFile and its archivalRecord option) or
  // unavailable, times sess:receipts held or not; the earlier eight are the subset with both on.
  // Where verification is unavailable neither sess_verify nor sess_verify_record is listed, and a
  // call to either is refused NOT_CONFIGURED before its arguments are read; without sess:receipts
  // neither receipt tool is listed, and a call is refused NOT_ALLOWED; nothing is read or sent.
  const COMBINATIONS = Array.from({ length: 32 }, (_v, bits) => ({
    families: FAMILIES.filter((_f, i) => bits & (1 << i)),
    verification: (bits & 8) !== 0,
    receipts: (bits & 16) !== 0,
  }));
  const VERIFY_TOOLS = ['sess_verify', 'sess_verify_record'];
  it('the 32 hold the eight reader combinations, with verification offered and receipts held, as a subset', () => {
    const eight = COMBINATIONS.filter((c) => c.verification && c.receipts);
    expect(eight).toHaveLength(8);
    expect(new Set(eight.map((c) => c.families.map(([scope]) => scope).join('+'))).size).toBe(8);
  });
  it.each(
    COMBINATIONS.map((c) => [
      `${c.families.map(([scope]) => scope).join(' + ') || 'none of the three'}; verification ${c.verification ? 'offered' : 'unavailable'}; ${c.receipts ? 'with' : 'without'} sess:receipts`,
      c,
    ]),
  )(
    'with %s, lists each reader exactly with its writer and refuses the rest before reading arguments',
    async (_label, combination) => {
      const { families, verification, receipts } = combination as (typeof COMBINATIONS)[number];
      const heldScopes = families.map(([scope]) => scope as string);
      const others = ALL_SCOPES.filter(
        (s) => !FAMILIES.some(([scope]) => scope === s) && (receipts || s !== RECEIPTS_SCOPE),
      );
      const { client, names, sent, link } = await listed([...others, ...heldScopes], {
        verify: !verification,
      });
      const allowed = new Set<string>(families.flatMap(([, tools]) => [...tools]));
      const absent: string[] = [
        ...FAMILIES.flatMap(([, tools]) => [...tools]).filter((t) => !allowed.has(t)),
        ...(receipts ? [] : RECEIPT_TOOLS),
      ];
      const unavailable = verification ? [] : VERIFY_TOOLS;
      expect(names).toEqual(ELEVEN.filter((n) => !absent.includes(n) && !unavailable.includes(n)));
      for (const [scope, [reader, writer]] of FAMILIES)
        expect(names.includes(reader)).toBe(heldScopes.includes(scope) && names.includes(writer));
      for (const tool of absent) {
        const result = await client.callTool({ name: tool, arguments: { not_an_argument: true } });
        expect(result.isError).toBe(true);
        expect(toolPayload(result).error).toMatchObject({ code: 'NOT_ALLOWED' });
      }
      for (const tool of unavailable) {
        const result = await client.callTool({ name: tool, arguments: { not_an_argument: true } });
        expect(result.isError).toBe(true);
        expect(toolPayload(result).error).toMatchObject({ code: 'NOT_CONFIGURED' });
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
  it('names only available tools in descriptions across all 128 grant and verification combinations', () => {
    for (let mask = 0; mask < 128; mask++) {
      const scopes = [SCOPE, ...OPTIONAL.filter((_, bit) => mask & (1 << bit)).map(([scope]) => scope)];
      const verifying = Boolean(mask & 32);
      const checkingRecords = Boolean(mask & 64);
      const tools = hostedTools(scopes, { receipts: true, verifying, checkingRecords });
      const names = new Set(tools.map((tool) => tool.name));
      for (const tool of tools) {
        const description = tool.description;
        const references = description.match(/\bsess_[a-z_]+\b/g) ?? [];
        for (const name of references) expect(names, tool.name + ' at ' + mask).toContain(name);
        expect(description.length).toBeLessThanOrEqual(4096);
        if (tool.name === 'sess_receipts') {
          expect(description.includes('Whether a PDF covers every round is a separate check.')).toBe(
            !verifying,
          );
          expect(description.includes('This connection cannot verify a bundle or PDF.')).toBe(!verifying);
          expect(description).toContain('https://sess.si/verify');
          expect(description).toContain('npx @sess.si/sdk verify');
        }
        if (tool.name === 'sess_export_receipts')
          expect(description.includes('An export cannot be verified as a receipt.')).toBe(!verifying);
      }
    }
  });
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
      // Check every combination, including agents without private starts and without inboxes.
      if (scopes.includes(AGENTS_SCOPE)) {
        for (const name of ['sess_read_agent', 'sess_agent']) {
          const description = advertised.find((tool) => tool.name === name)!.description!;
          expect(description.includes('sess_invoke'), name).toBe(scopes.includes(INVOKE_SCOPE));
          expect(description.includes('sess_inbox'), name).toBe(name === 'sess_agent' && withInbox);
          expect(description, name).not.toContain('\n\n\n');
          expect(description, name).toContain('Never ask for an API key');
        }
      }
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

  // openWorldHint, tool by tool, written out: false only where a tool stays within one bounded,
  // private set (the connected workspace's own records, this connection's own runs, or the bytes it
  // is given, checked against one configured issuer). That a call reaches Sess does not decide it.
  // A tool added, removed or marked otherwise fails here until this table says so.
  const OPEN_WORLD: Readonly<Record<string, boolean>> = {
    sess_request: true,
    sess_response: true,
    sess_publish: true,
    sess_complete: true,
    sess_ask: true,
    sess_inbox: true,
    sess_read_link: true,
    sess_answer: true,
    sess_read_agent: false,
    sess_agent: true,
    sess_read_run: false,
    sess_invoke: true,
    sess_verify: false,
    sess_verify_record: true,
    sess_receipts: false,
    sess_export_receipts: false,
  };
  it('marks exactly five tools not open-world and eleven open-world, the same from the catalog, a hosted server and the stdio server', async () => {
    type Marked = { name: string; annotations?: { openWorldHint?: boolean } | undefined };
    const marks = (tools: readonly Marked[]) =>
      Object.fromEntries(tools.map((t) => [t.name, t.annotations?.openWorldHint]));
    expect(Object.values(OPEN_WORLD).filter((open) => !open)).toHaveLength(5);
    expect(Object.values(OPEN_WORLD).filter((open) => open)).toHaveLength(11);
    expect(marks(TOOL_CATALOG.map((e) => e.tool))).toEqual(OPEN_WORLD);

    const hosted = (await (await listed(ALL_SCOPES)).client.listTools()).tools;
    expect(marks(hosted)).toEqual(OPEN_WORLD);

    // The server stdio serves, with every family on; the installed program lists fewer of the same.
    const created = createSessMcpServer({
      env: {},
      answering: true,
      agents: true,
      invoking: true,
      receipts: true,
      verifier: new ReceiptVerifier({
        issuer: () => 'https://api.sess.test',
        sdk: {
          checkReceiptFile: () => Promise.reject(new Error('not called')),
          ARCHIVAL_RECORD_REFUSED: 'refused',
          ARCHIVAL_RECORD_REQUIRED: 'required',
        },
      }),
    });
    const [near, far] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    try {
      await created.connect(far);
      await client.connect(near);
      const local = (await client.listTools()).tools;
      expect(marks(local)).toEqual(OPEN_WORLD);
      // Every mark, not only this one, is the same on both.
      const hints = (tools: readonly Marked[]) => tools.map((t) => [t.name, t.annotations]);
      expect(hints(local)).toEqual(hints(hosted));
    } finally {
      await client.close();
      await created.server.close();
    }
  });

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
  // sess_agent distinguishes a shared agent address from an inbox and explains the plan's
  // shared count of addresses. Neither sentence offers an inbox operation.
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
