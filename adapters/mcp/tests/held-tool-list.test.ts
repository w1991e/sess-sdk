// A release gate: a client that still holds an earlier release's tool list, and this release's results.
// The official client library checks each result against the schema in the list it holds, and refuses
// one the schema does not admit ("Structured content does not match the tool's output schema").
//
// adapters/CONTRACT.md promises that a result never fails a client that holds the list of an earlier
// release, back to 0.13.0's. So every release published from 0.13.0 on has its list recorded here, one
// file each, and that library holds each of them in front of what this release's server returns. The
// list this release would publish is held to the same checks, before it is published. 0.12.1's list is
// from before the promise: it is kept with its exact exception. In memory only, synthetic data only.
//
// To record a published release: from the published npm package (compatibility.json has its integrity),
// its dist/tools.js TOOL_CATALOG as one JSON object on one line in fixtures/results-<version>.json, each
// tool's name with { inputSchema, outputSchema }. Omit string-valued `description` annotations only.
// Keep schemas for fields named `description` (e.g. properties.description). Put its digest in
// RECORDED below. (0.12.1's, from before the promise, has each tool's outputSchema alone.)
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessClient } from '../src/operations.js';
import { createSessMcpServer } from '../src/server.js';
import { EXACT_RESULT_SCHEMAS, TOOL_CATALOG } from '../src/tools.js';
import { VERSION } from '../src/version.js';
import { expectExactResult, officialCallTool } from './exact-results.js';
import {
  ANSWER_1,
  API_KEY,
  FakeSess,
  ORIGIN,
  ROUND_1,
  ROUND_2,
  SESSION_ID,
  acceptingVerifier,
  clientFor,
  env,
  tempDir,
} from './helpers.js';

type Schema = Record<string, any>;
type Listed = { name: string; outputSchema: Schema; inputSchema?: Schema };
type Json = Record<string, any>;

const FIXTURES = join(import.meta.dirname, 'fixtures');
/** Every recorded list, by version: the SHA-256 of its JSON. */
const RECORDED: Readonly<Record<string, string>> = {
  '0.13.1': 'e8b678d605b78b85eaa2bd9426cfad6f74f5c3744c9f8e4d6ceebf898260c4d7',
  '0.13.0': 'e8b678d605b78b85eaa2bd9426cfad6f74f5c3744c9f8e4d6ceebf898260c4d7',
  '0.12.1': 'c13cddcf4b2c61f319172fabf3556b7605ccee600e08e638eac68d14c9c73ed7',
};
const recordOf = (version: string) =>
  JSON.parse(readFileSync(join(FIXTURES, `results-${version}.json`), 'utf8')) as Record<string, Schema>;
/** Whether the promise binds a version: 0.13.0 and every later one, a candidate of a later one included. */
const PROMISED_FROM = '0.13.0';
const promised = (version: string) => {
  const [release, candidate] = version.split('-') as [string, string?];
  const order = release.localeCompare(PROMISED_FROM, 'en', { numeric: true });
  return order > 0 || (order === 0 && candidate === undefined);
};
/** The promised versions that these records say were published, or that this version has moved past. */
const toRecord = (published: readonly string[], changelog: readonly string[], version: string) =>
  [...new Set([...published, ...changelog.filter((v) => v !== version)])].filter(promised);
const listOf = (schemas: Record<string, object>): Listed[] =>
  Object.entries(schemas).map(([name, outputSchema]) => ({ name, outputSchema }));
/** The list of a promised version, from its record: each tool's arguments and result. */
const promisedList = (record: Record<string, Schema>): Listed[] =>
  Object.entries(record).map(([name, { inputSchema, outputSchema }]) => ({
    name,
    inputSchema,
    outputSchema,
  }));

const ownList: Listed[] = TOOL_CATALOG.map(({ tool }) => ({
  name: tool.name,
  inputSchema: tool.inputSchema as unknown as Schema,
  outputSchema: tool.outputSchema as unknown as Schema,
}));
/** This release's list as it would be with its results closed: what the opened list is compared with. */
const closedList = listOf(EXACT_RESULT_SCHEMAS);

/** The official client holding `list`: what it makes of a result, null when it accepts it. */
async function holding(list: Listed[]) {
  let result: Json = {};
  const server = new Server({ name: 'sess', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: list.map((tool) => ({ ...tool, inputSchema: { type: 'object' } })) as never,
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text', text: 'result' }],
    structuredContent: result,
  }));
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  const client = new Client({ name: 'host', version: '1' });
  await client.connect(near);
  await client.listTools();
  return async (name: string, structured: Json): Promise<string | null> => {
    result = structured;
    try {
      // The library's own check alone: these results are changed on purpose.
      await officialCallTool.call(client, { name, arguments: {} });
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };
}
const REFUSAL = "Structured content does not match the tool's output schema";

// ---- What this release's own server returns --------------------------------------------------------

const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, '0')}`;
const LATER = '2027-12-26T09:00:00.000Z';
const AT = '2026-12-26T09:00:00.000Z';
const QUESTION = {
  question: 'What should we cover?',
  fields: [{ name: 'topic', label: 'Topic', type: 'text' }],
};
const STORED = {
  mode: 'interactive',
  title: QUESTION.question,
  source: {
    kind: 'sess_surface',
    components: [
      { type: 'field', name: 'topic', label: 'Topic', required: true, schema: { type: 'string' } },
    ],
  },
  actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
  response_policy: 'first',
};
const answerOf = (n: number) => ({
  sessionId: id('ses', n),
  response: {
    event_id: id('evt', n),
    sequence: 1,
    revision: 1,
    action_id: 'submit',
    data: { topic: 'Moles' },
    actor: { assurance: 'link_holder' },
    accepted_at: AT,
    receipt: 'aaaa.bbbb.cccc',
  },
});
const GROUP = answerOf(11);
const POSTED = answerOf(21);

/** One fake Sess with a private exchange, a group and an inbox. */
function world() {
  const fake = new FakeSess();
  const now = { groupAnswered: false, inboxAnswered: false, closed: false };
  const base = clientFor(fake)({ apiKey: API_KEY, origin: ORIGIN } as never) as any;
  const one = acceptingVerifier(fake) as any;
  const byId = new Map([GROUP, POSTED].map((a) => [a.sessionId, a]));
  const s = base.sessions;
  const group = () => ({
    id: id('ask', 1),
    status: now.closed ? 'closed' : 'open',
    closed_by: now.closed ? 'owner' : null,
    closed_at: now.closed ? AT : null,
    max: 5,
    action_expires_at: LATER,
    counts: {
      started: 1,
      answered: +now.groupAnswered,
      completed: +now.groupAnswered,
      refused: { full: 0, paused: 0 },
    },
  });
  const inbox =
    (status = 'active') =>
    async () => ({
      id: id('tgt', 1),
      name: 'friday-topics',
      address: 'https://sess.test/a/friday-topics',
      status,
      interaction: structuredClone(STORED),
      started: 1,
      created_at: AT,
      retired_at: status === 'retired' ? AT : null,
    });
  const client = {
    ...base,
    sessions: {
      ...Object.fromEntries(
        ['create', 'waitForResponse', 'publish', 'complete', 'retrieveSurface'].map((k) => [k, s[k].bind(s)]),
      ),
      retrieve: async (sessionId: string, ...rest: unknown[]) => {
        const held = byId.get(sessionId);
        return held
          ? { data: { id: sessionId, revision: 1, responses: [held.response] } }
          : s.retrieve(sessionId, ...rest);
      },
    },
    receipts: {
      verifyResponse: async (args: any, ...rest: unknown[]) =>
        byId.has(args.sessionId)
          ? {
              claims: {},
              response: args.response,
              surface: { id: args.sessionId, revision: 1, interaction: STORED, response_schema: {} },
            }
          : one(args, ...rest),
    },
    respondents: {
      create: async () => ({
        askId: id('ask', 1),
        link: `${ORIGIN}/n/${'g'.repeat(43)}`,
        expiresAt: LATER,
        max: 5,
      }),
      retrieve: async () => ({
        data: {
          ...group(),
          next_cursor: null,
          sessions: [
            {
              id: GROUP.sessionId,
              status: now.groupAnswered ? 'completed' : 'active',
              started_at: AT,
              completed_at: now.groupAnswered ? AT : null,
              responses: now.groupAnswered ? [structuredClone(GROUP.response)] : [],
            },
          ],
        },
      }),
      close: async () => {
        now.closed = true;
        return { data: group() };
      },
    },
    inboxes: {
      create: inbox(),
      retrieve: inbox(),
      share: inbox(),
      pause: inbox('paused'),
      retire: inbox('retired'),
      list: async () => ({ inboxes: [await inbox()()], next_cursor: null }),
      read: async () => ({
        inbox_id: id('tgt', 1),
        next_cursor: null,
        submissions: now.inboxAnswered
          ? [
              {
                session_id: POSTED.sessionId,
                status: 'completed',
                started_at: AT,
                completed_at: AT,
                response: { ...structuredClone(POSTED.response), acknowledged_at: null },
              },
            ]
          : [],
      }),
      ack: async (_id: string, ids: string[]) => ({
        acknowledged: ids.map((event_id) => ({ event_id, acknowledged_at: AT })),
        unavailable: [],
      }),
      checkNames: async (names: string[]) => ({ names: names.map((name) => ({ name, free: true })) }),
    },
  } as SessClient;
  return { fake, now, client };
}

type Returned = { what: string; tool: string; structured: Json };
/** Every kind of result of the six tools a list of any age has: each as this release's server gives it. */
async function everyResult(): Promise<Returned[]> {
  const returned: Returned[] = [];
  const session = async (steps: (w: ReturnType<typeof world>, call: Call) => Promise<void>) => {
    const w = world();
    const dir = tempDir();
    const { connect } = createSessMcpServer({ env: env(dir.path), createClient: () => w.client });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await connect(far);
    const client = new Client({ name: 'relay', version: '1' });
    await client.connect(near);
    try {
      await steps(w, async (what, tool, args) => {
        const result = await client.callTool({ name: tool, arguments: args });
        expect(result.isError, `${what}: ${JSON.stringify(result.content)}`).toBeFalsy();
        const structured = result.structuredContent as Json;
        returned.push({ what, tool, structured: structuredClone(structured) });
        return structured;
      });
    } finally {
      await client.close();
      dir.cleanup();
    }
  };
  type Call = (what: string, tool: string, args: Json) => Promise<Json>;

  await session(async ({ fake }, call) => {
    const { interaction } = await call('a private form', 'sess_request', { interaction: ROUND_1 });
    const read = { handle: interaction.handle, revision: 1 };
    await call('no answer yet', 'sess_response', { ...read, wait_ms: 0 });
    const eventId = fake.answer(ANSWER_1.data, ANSWER_1.action_id);
    await call('an answer', 'sess_response', read);
    const done = { handle: read.handle, expected_revision: 1, response_event_id: eventId };
    await call('a completion', 'sess_complete', done);
    await call('a completed exchange', 'sess_response', read);
    await call('recent exchanges', 'sess_response', { recent: true });
    for (const [status, code] of [
      [409, 'EVIDENCE_RESTRICTED'],
      [410, 'EVIDENCE_DELETED'],
    ] as const) {
      fake.rejectNext = { method: 'GET', pathSuffix: SESSION_ID, status, code } as never;
      await call(`a completed exchange, ${code}`, 'sess_response', read);
    }
    fake.purged = true;
    await call('a completed exchange, removed', 'sess_response', read);
  });
  await session(async ({ fake }, call) => {
    const { interaction } = await call('a form to follow up', 'sess_request', { interaction: ROUND_1 });
    const eventId = fake.answer(ANSWER_1.data, ANSWER_1.action_id);
    await call('its answer', 'sess_response', { handle: interaction.handle, revision: 1 });
    await call('a follow-up', 'sess_publish', {
      handle: interaction.handle,
      expected_revision: 1,
      response_event_id: eventId,
      interaction: ROUND_2,
    });
  });
  await session(async (_w, call) => {
    await call('a question for one person', 'sess_ask', QUESTION);
  });
  await session(async ({ now }, call) => {
    const ask = await call('a group question', 'sess_ask', { ...QUESTION, respondents: { max: 5 } });
    const read = { handle: ask.interaction.handle, revision: 1 };
    await call('a group, no answer', 'sess_response', read);
    now.groupAnswered = true;
    await call('a group, one answer', 'sess_response', read);
    await call('a group closed', 'sess_complete', { handle: read.handle, close_group: true });
    await call('a closed group, one answer', 'sess_response', read);
  });
  await session(async ({ now }, call) => {
    const name = 'friday-topics';
    await call('an inbox made', 'sess_inbox', { action: 'create', name, ...QUESTION });
    for (const action of ['share', 'pause'])
      await call(`an inbox, ${action}`, 'sess_inbox', { action, name });
    await call('the inboxes', 'sess_response', { list_inboxes: true });
    await call('names checked', 'sess_response', { check_names: ['friday-two'] });
    await call('an inbox, no answer', 'sess_response', { inbox: name });
    now.inboxAnswered = true;
    await call('an inbox, one answer', 'sess_response', { inbox: name });
    const event_ids = [POSTED.response.event_id];
    await call('answers marked read', 'sess_inbox', { action: 'mark_read', name, event_ids });
    await call('an inbox, retire', 'sess_inbox', { action: 'retire', name });
  });
  return returned;
}

let returned: Returned[];
beforeAll(async () => {
  returned = await everyResult();
});
afterAll(() => {
  returned = [];
});

/** Every object of a result, less what a person answered, changed by `change`. */
const eachObject = (value: unknown, change: (o: Json) => Json): unknown =>
  Array.isArray(value)
    ? value.map((x) => eachObject(x, change))
    : value !== null && typeof value === 'object'
      ? change(
          Object.fromEntries(
            Object.entries(value).map(([k, x]) => [k, k === 'data' ? x : eachObject(x, change)]),
          ),
        )
      : value;

/** A full result by the exact schema: every field present, one item in every list. */
const STRINGS = ['text', id('ask', 1), id('tgt', 1), `sh_${'a'.repeat(22)}`];
function full(schema: Schema): any {
  if ('const' in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  const type = [schema.type].flat()[0] ?? 'object';
  if (type === 'object')
    return Object.fromEntries(
      Object.entries((schema.properties ?? {}) as Record<string, Schema>).map(([k, s]) => [k, full(s)]),
    );
  if (type === 'array') return [full(schema.items)];
  if (type === 'string') return STRINGS.find((s) => new RegExp(schema.pattern ?? '').test(s));
  return type === 'boolean' ? true : (schema.minimum ?? 1);
}

/** The JSON types a schema admits; null for any. */
const typesOf = (s: Schema): string[] | null => {
  if (s.type) return [s.type].flat();
  const values = s.enum ?? ('const' in s ? [s.const] : null);
  return values && [...new Set<string>(values.map((v: unknown) => (v === null ? 'null' : typeof v)))];
};

/**
 * Every place where a result that `now` admits may be refused by `held`, named: schema against
 * schema, so also where no result above comes. Without a finding, `held` admits all of them.
 */
function refusals(held: Schema, now: Schema, path: string): string[] {
  const found: string[] = [];
  const missing = (required: string[] = []) => required.filter((k) => !(now.required ?? []).includes(k));
  for (const key of missing(held.required)) found.push(`${path}.${key} may be missing`);
  for (const { required } of (now.anyOf ?? (held.anyOf ? [{ required: [] }] : [])) as {
    required: string[];
  }[])
    if (held.anyOf && !held.anyOf.some((h: Schema) => h.required.every((k: string) => required.includes(k))))
      found.push(`${path} may have only ${required.join(', ')}`);
  for (const [key, field] of Object.entries((now.properties ?? {}) as Record<string, Schema>)) {
    const known = held.properties?.[key] as Schema | undefined;
    if (known) found.push(...refusals(known, field, `${path}.${key}`));
    else if (held.additionalProperties === false) found.push(`${path}.${key}`);
  }
  if (held.items && now.items) found.push(...refusals(held.items, now.items, `${path}[]`));
  const [admitted, given] = [typesOf(held), typesOf(now)];
  if (
    admitted &&
    !(given ?? ['any']).every((t) => admitted.includes(t) || (t === 'integer' && admitted.includes('number')))
  )
    found.push(`${path} is another type`);
  if ('const' in held && now.const !== held.const) found.push(`${path} is not ${held.const}`);
  if (held.pattern && now.pattern !== held.pattern) found.push(`${path} has another form`);
  for (const value of (held.enum ? now.enum : undefined) ?? [])
    if (!held.enum.includes(value)) found.push(`${path} = ${value}`);
  for (const least of ['minimum', 'minLength', 'minItems'])
    if (held[least] > (now[least] ?? -Infinity)) found.push(`${path} may be under its ${least}`);
  for (const most of ['maximum', 'maxLength', 'maxItems'])
    if (held[most] < (now[most] ?? Infinity)) found.push(`${path} may be over its ${most}`);
  return found;
}
/** The same for a whole list. A tool that is no longer there returns nothing, and is not compared. */
const refusalsOf = (held: Listed[], now: Readonly<Record<string, Schema>> = EXACT_RESULT_SCHEMAS) =>
  held.flatMap(({ name, outputSchema }) => (now[name] ? refusals(outputSchema, now[name], name) : []));

/**
 * Where a result's identifiers go next: each one's place in a result, and the arguments that take it. A
 * host may check a call against the arguments of the list it holds, so one of another form would pass
 * as a result and then be refused as an argument.
 */
const TAKEN_BY: readonly (readonly [RegExp, readonly string[]])[] = [
  [/(^|\.)handle$/, ['sess_response.handle', 'sess_publish.handle', 'sess_complete.handle']],
  [
    /(^|\.)eventId$/,
    [
      'sess_publish.response_event_id',
      'sess_complete.response_event_id',
      'sess_inbox.event_ids[]',
      'sess_receipts.event_id',
      'sess_verify.expected.event_id',
      'sess_verify_record.expected.event_id',
    ],
  ],
  [
    /(^|\.)session_id$/,
    ['sess_receipts.session_id', 'sess_verify.expected.session_id', 'sess_verify_record.expected.session_id'],
  ],
  [/(^|\.)actionId$/, ['sess_verify.expected.action_id', 'sess_verify_record.expected.action_id']],
  [/^(inbox|inboxes\[\])\.name$/, ['sess_response.inbox', 'sess_inbox.name']],
];
/** The form a list gives one argument: undefined when it has no such argument, or no form for it. */
function formOf(list: Listed[], argument: string): string | undefined {
  const [tool, ...steps] = argument.split('.');
  let at = list.find(({ name }) => name === tool)?.inputSchema;
  for (const step of steps) {
    at = at?.properties?.[step.replace('[]', '')];
    if (step.endsWith('[]')) at = at?.items;
  }
  return at?.pattern;
}
/** Every text of a result with its place, less what a person answered. */
const textsOf = (value: unknown, path = ''): [string, string][] =>
  typeof value === 'string'
    ? [[path, value]]
    : Array.isArray(value)
      ? value.flatMap((x) => textsOf(x, `${path}[]`))
      : value !== null && typeof value === 'object'
        ? Object.entries(value).flatMap(([k, x]) =>
            k === 'data' ? [] : textsOf(x, path ? `${path}.${k}` : k),
          )
        : [];
/** Every identifier of a result that an argument of the list would refuse, named. */
const misfits = (list: Listed[], structured: Json): string[] =>
  textsOf(structured).flatMap(([path, text]) =>
    TAKEN_BY.filter(([place]) => place.test(path)).flatMap(([, taking]) =>
      taking
        .filter((argument) => !new RegExp(formOf(list, argument) ?? '').test(text))
        .map((argument) => `${path} for ${argument}`),
    ),
  );

// ---- The promise: every list published from 0.13.0 on, and the one this release would publish -------

describe('every tool list the promise binds', () => {
  const records = JSON.parse(readFileSync(join(import.meta.dirname, '../compatibility.json'), 'utf8'))
    .release as { published: { version: string }; earlier: { version: string }[] };
  const published = [records.published, ...records.earlier].map((r) => r.version);
  const changelog = [
    ...readFileSync(join(import.meta.dirname, '../CHANGELOG.md'), 'utf8').matchAll(/^## (\d\S+)/gm),
  ].map((m) => m[1]!);

  it('is recorded: each version published from 0.13.0 on, as compatibility.json and the changelog say', () => {
    // It fails when compatibility.json records such a version as published, or when this package moves
    // on to the next version, whichever is first, until that version's list is recorded.
    expect(Object.keys(RECORDED)).toEqual(expect.arrayContaining(toRecord(published, changelog, VERSION)));
    // Every record is here, each as it was recorded, and nothing beside them.
    expect(
      readdirSync(FIXTURES)
        .filter((f) => f.startsWith('results-'))
        .sort(),
    ).toEqual(
      Object.keys(RECORDED)
        .map((v) => `results-${v}.json`)
        .sort(),
    );
    for (const [version, digest] of Object.entries(RECORDED))
      expect(
        createHash('sha256')
          .update(JSON.stringify(recordOf(version)))
          .digest('hex'),
      ).toBe(digest);
  });

  it('is asked for once a promised version is published or passed, and never for one before it', () => {
    expect(toRecord(['0.12.1', '0.12.0'], ['0.13.0', '0.12.1'], '0.13.0')).toEqual([]);
    expect(toRecord(['0.13.0', '0.12.1'], ['0.13.0', '0.12.1'], '0.13.0')).toEqual(['0.13.0']);
    expect(toRecord(['0.12.1'], ['0.13.1', '0.13.0', '0.12.1'], '0.13.1')).toEqual(['0.13.0']);
    expect(toRecord(['0.14.0-rc.1', '0.13.0'], [], '0.14.0')).toEqual(['0.14.0-rc.1', '0.13.0']);
    expect(['0.9.0', '0.13.0-rc.1', '0.13.0', '0.13.1', '1.0.0'].filter(promised)).toEqual([
      '0.13.0',
      '0.13.1',
      '1.0.0',
    ]);
  });

  const bound: [string, Listed[]][] = [
    ...Object.keys(RECORDED)
      .filter(promised)
      .map((version): [string, Listed[]] => [version, promisedList(recordOf(version))]),
    [`${VERSION} as it would be published`, ownList],
  ];
  it.each(bound)('%s: its arguments take every identifier this release returns', (_version, list) => {
    // The record has the arguments: without them nothing below would be held.
    for (const { name, inputSchema } of list) expect(inputSchema?.type, name).toBe('object');
    for (const { what, structured } of returned) expect(misfits(list, structured), what).toEqual([]);
  });

  it('would find an identifier whose form changed, and looks at each kind there is', () => {
    // Every argument named above is there, with a form; and every kind of identifier is in the results.
    for (const argument of TAKEN_BY.flatMap(([, taking]) => taking))
      expect(formOf(ownList, argument), argument).toBeTypeOf('string');
    const paths = returned.flatMap(({ structured }) => textsOf(structured).map(([path]) => path));
    for (const [place] of TAKEN_BY)
      expect(
        paths.some((path) => place.test(path)),
        String(place),
      ).toBe(true);
    const response = { eventId: 'evt.1', session_id: 'ses.1', actionId: 'a.b' };
    const changed = { interaction: { handle: 'sh2_1', response }, inbox: { name: 'a.b' } };
    expect(misfits(ownList, changed)).toEqual([
      ...TAKEN_BY[0]![1].map((argument) => `interaction.handle for ${argument}`),
      ...TAKEN_BY[1]![1].map((argument) => `interaction.response.eventId for ${argument}`),
      ...TAKEN_BY[2]![1].map((argument) => `interaction.response.session_id for ${argument}`),
      ...TAKEN_BY[3]![1].map((argument) => `interaction.response.actionId for ${argument}`),
      ...TAKEN_BY[4]![1].map((argument) => `inbox.name for ${argument}`),
    ]);
  });

  it.each(bound)('%s: its client accepts every result of this release', async (_version, list) => {
    const accepts = await holding(list);
    for (const { what, tool, structured } of returned)
      expect(await accepts(tool, structured), what).toBeNull();
    // A full result of every tool it lists, by what this release may return.
    for (const { name } of list)
      if (EXACT_RESULT_SCHEMAS[name])
        expect(await accepts(name, full(EXACT_RESULT_SCHEMAS[name])), name).toBeNull();
    // And anything else this release may return.
    expect(refusalsOf(list)).toEqual([]);
  });

  it('would refuse a release that broke the promise: each of these is found', () => {
    const interaction = (change: (properties: Json, whole: Json) => void) => {
      const now = structuredClone(EXACT_RESULT_SCHEMAS) as unknown as Record<string, Schema>;
      change(now.sess_response!.properties.interaction.properties, now.sess_response!);
      // One tool: the interaction is one schema, shared by five.
      return refusalsOf(
        ownList.filter(({ name }) => name === 'sess_response'),
        now,
      );
    };
    const at = 'sess_response.interaction';
    // Growth is not a finding.
    expect(
      interaction((p) => {
        p.later = { type: 'string' };
        p.state.enum.push('later');
        p.question.properties.title.maxLength += 1;
      }),
    ).toEqual([]);
    expect(interaction((_p, w) => w.properties.interaction.required.shift())).toEqual([
      `${at}.handle may be missing`,
    ]);
    expect(interaction((p) => (p.revision = { type: 'string' }))).toContain(`${at}.revision is another type`);
    expect(interaction((p) => (p.expiresAt.type = ['string', 'null']))).toEqual([
      `${at}.expiresAt is another type`,
    ]);
    expect(interaction((p) => (p.ask.properties.id.pattern = '^ask_'))).toEqual([
      `${at}.ask.id has another form`,
    ]);
    expect(
      interaction((p) => {
        p.response.properties.actorAssurance = { enum: ['link_holder', 'later'] };
      }),
    ).toEqual([`${at}.response.actorAssurance is not link_holder`]);
    expect(interaction((_p, w) => w.anyOf.push({ required: ['later'] }))).toEqual([
      'sess_response may have only later',
    ]);
  });
});

// ---- 0.12.1's list, from before the promise --------------------------------------------------------

const LAST = '0.12.1';
/**
 * The stated exception, by decision: 0.13.0's answers carry fields 0.12.1's list does not know, and
 * that list is closed, so a client that still holds it refuses them until it fetches the list again.
 * The answers, exactly; and the fields, exactly.
 */
const REFUSED_BY_LAST = [
  'an answer',
  'a completion',
  'a completed exchange',
  'a completed exchange, EVIDENCE_RESTRICTED',
  'a completed exchange, EVIDENCE_DELETED',
  'a completed exchange, removed',
  'its answer',
  'a group, one answer',
  'a closed group, one answer',
  'an inbox, one answer',
];
const NEW_FIELDS = ['session_id', 'question', 'question_unavailable', 'response_unavailable'];

describe(`a client that holds the tool list of ${LAST}, from before the promise`, () => {
  const lastList = listOf(recordOf(LAST));

  it('accepts every result but the answers of the stated exception, and those less exactly its fields', async () => {
    const accepts = await holding(lastList);
    const refused: string[] = [];
    for (const { what, tool, structured } of returned) {
      const said = await accepts(tool, structured);
      if (said === null) continue;
      expect(said, what).toContain(REFUSAL);
      refused.push(what);
      const less = eachObject(structured, (o) =>
        Object.fromEntries(Object.entries(o).filter(([k]) => !NEW_FIELDS.includes(k))),
      );
      expect(await accepts(tool, less as Json), what).toBeNull();
    }
    expect(refused).toEqual(REFUSED_BY_LAST);
  });

  it('would refuse, anywhere in the results of its eleven tools, exactly these fields and values', () => {
    const answered = EXACT_RESULT_SCHEMAS.sess_answer as Schema;
    const startNotes = answered.properties.link.properties.start.enum as string[];
    const question = ['question', 'question_unavailable', 'response_unavailable'];
    expect(refusalsOf(lastList)).toEqual([
      // The answers: their Session ID, the question they answered, and why either is not there.
      'sess_request.interaction.response.session_id',
      'sess_response.interaction.response.session_id',
      'sess_response.interaction.ask.respondents[].response.session_id',
      ...question.map((field) => `sess_response.interaction.${field}`),
      'sess_response.answers[].response.session_id',
      'sess_publish.interaction.response.session_id',
      'sess_complete.interaction.response.session_id',
      'sess_complete.interaction.ask.respondents[].response.session_id',
      ...question.map((field) => `sess_complete.interaction.${field}`),
      'sess_ask.interaction.response.session_id',
      'sess_ask.interaction.ask.respondents[].response.session_id',
      // The two start notes, which name sess_read_link: they come with a read, which was
      // sess_answer's own in 0.12.1 and is sess_read_link's here.
      ...startNotes.map((note) => `sess_answer.link.start = ${note}`),
      // One agent's settings.
      ...['description', 'attribution', 'ask_again', 'default_expires_in'].map(
        (k) => `sess_agent.agent.${k}`,
      ),
    ]);
  });
});

// ---- This release's own list, held past the next one -----------------------------------------------

/** One place a later release may grow, and a full result of the tool with that place grown. */
type Place = { path: string; grown: Json };

/** Every place the exact schema closes, each grown on its own in an otherwise full result. */
function places(schema: Schema, name: string): Place[] {
  const found: Place[] = [];
  const walk = (s: Schema, path: string, put: (value: unknown) => Json): void => {
    const whole = full(s);
    if (s.additionalProperties === false)
      found.push({ path: `${path}.a_later_field`, grown: put({ ...whole, a_later_field: { any: 1 } }) });
    if (s.enum) found.push({ path: `${path} = a_later_value`, grown: put('a_later_value') });
    if (s.maxLength) found.push({ path: `${path} longer`, grown: put('x'.repeat(s.maxLength + 1)) });
    if (s.maxItems)
      found.push({
        path: `${path} more`,
        grown: put(Array.from({ length: s.maxItems + 1 }, () => whole[0])),
      });
    for (const [key, field] of Object.entries((s.properties ?? {}) as Record<string, Schema>))
      walk(field, `${path}.${key}`, (value) => put({ ...whole, [key]: value }));
    if (s.items) walk(s.items, `${path}[]`, (value) => put([value]));
  };
  walk(schema, name, (value) => value as Json);
  return found;
}

describe('a client that holds this release’s own tool list, whatever a later release adds', () => {
  it('is told once, at every list of values, that they are this release’s', () => {
    let lists = 0;
    const walk = (exact: Schema, open: Schema, path: string): void => {
      // A read's `start` is a note, not a list of values: its own line says that its words can change.
      if (exact.enum && !path.endsWith('.link.start')) {
        lists++;
        expect(open.description?.split('in this release').length, path).toBe(2);
      }
      for (const [key, field] of Object.entries((exact.properties ?? {}) as Record<string, Schema>))
        walk(field, open.properties[key], `${path}.${key}`);
      if (exact.items) walk(exact.items, open.items, `${path}[]`);
    };
    for (const { name, outputSchema } of ownList) walk(EXACT_RESULT_SCHEMAS[name]!, outputSchema, name);
    expect(lists).toBe(80);
  });

  it('accepts every result of today, and each with a field it does not know in every object', async () => {
    const accepts = await holding(ownList);
    for (const { what, tool, structured } of returned) {
      expect(await accepts(tool, structured), what).toBeNull();
      // A number, so that it is also a reason a group's refused starts may be counted by.
      const later = eachObject(structured, (o) => ({ ...o, a_later_field: 1 })) as Json;
      expect(await accepts(tool, later), what).toBeNull();
    }
  });

  it.each(Object.entries(EXACT_RESULT_SCHEMAS))(
    '%s: accepts an unknown field, an unknown value, and a longer text or list, in every place there is one',
    async (name, exact) => {
      const accepts = await holding(ownList);
      // The control: the same list with its results closed refuses each of them.
      const closed = await holding(closedList);
      expectExactResult(name, full(exact));
      const all = places(exact, name);
      expect(all.length).toBeGreaterThan(3);
      for (const { path, grown } of all) {
        expect(await accepts(name, grown), path).toBeNull();
        expect(await closed(name, grown), path).toContain(REFUSAL);
      }
    },
  );

  it('still refuses what is not a result of the tool: a missing field, a wrong type, another answer’s standing', async () => {
    const accepts = await holding(ownList);
    const whole = full(EXACT_RESULT_SCHEMAS.sess_response!) as Json;
    const interaction = whole.interaction as Json;
    const { handle: _handle, ...noHandle } = interaction;
    for (const wrong of [
      noHandle,
      { ...interaction, revision: 'one' },
      { ...interaction, state: 7 },
      { ...interaction, response: { ...interaction.response, verified: false } },
    ])
      expect(await accepts('sess_response', { ...whole, interaction: wrong })).toContain(REFUSAL);
  });
});
