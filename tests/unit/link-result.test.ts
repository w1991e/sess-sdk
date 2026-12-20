// The agent's result on a finished private link's read (acceptance AL-42): readLink asks for version 2 of the
// link's JSON, reads a version 1 server as before, and never takes "this server cannot say" for
// "the agent gave none". The result is the agent's own words, apart from a run's own result and
// from every receipt and signed file.
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  answerLink,
  keepLink,
  linkRun,
  linkStatus,
  newLinkGrant,
  readLink,
  readLinkRun,
  SessError,
  type AgentResult,
  type LinkRead,
  type RequestEvent,
} from '../../src/index.js';
import { ANSWER_WORDS, runAnswer } from '../../src/cli/answer.js';
import { INTERACTION, json } from '../fixtures/api.js';

const CODE = 'SyntheticLinkCode00001';
const ORIGIN = 'https://sess.example';
const LINK = `${ORIGIN}/n/${CODE}`;
const ADDRESS = `${ORIGIN}/a/weekly-report`;
const HELP = {
  what: 'w',
  answer: 'a',
  wait: 'x',
  keep: 'k',
  tools: 't',
  guide: 'https://docs.example/g/',
};
const CARD: AgentResult = {
  title: 'Order placed',
  text: 'Northside Supply confirmed the order.',
  rows: [
    { label: 'Order', value: 'PO-2041' },
    { label: 'Total', value: '$1,204.00' },
  ],
};
const done = (version: 1 | 2, extra: Record<string, unknown> = {}) => ({
  version,
  state: 'completed',
  surface_revision: 2,
  help: HELP,
  ...extra,
});
const active = (version: 1 | 2, extra: Record<string, unknown> = {}) => ({
  version,
  state: 'active',
  surface_revision: 1,
  action_expires_at: '2026-12-24T09:00:00.000Z',
  interaction: { ...INTERACTION, response_policy: 'first' },
  response_schema: { type: 'object' },
  help: HELP,
  ...extra,
});

function serve(...responses: (Response | Error)[]) {
  const calls: { url: string; method: string; headers: Headers }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method!, headers: new Headers(init.headers) });
    const next = responses.shift();
    if (next === undefined) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}
const read = async (body: unknown, link = LINK): Promise<LinkRead> =>
  (await readLink(link, { fetch: serve(json(body)).fetch })).data;
async function refused(promise: Promise<unknown>): Promise<SessError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(SessError);
    return e as SessError;
  }
  throw new Error('expected a refusal');
}
const seen = (value: unknown) =>
  `${JSON.stringify(value)} ${inspect(value, { depth: 9 })} ${value instanceof Error ? value.message : ''}`;

describe('AL-42 readLink asks for version 2 of the link’s JSON', () => {
  it('sends Sess-Link-Version: 2 on the read, and on no other link request', async () => {
    const run = linkRun(`inv_${'0'.repeat(26)}`, `sess_pc_${'p'.repeat(43)}`);
    const { fetch, calls } = serve(
      json(done(2)),
      json({ status: 'accepted', surface_revision: 1 }),
      json({ state: 'completed', revision: 1 }),
      json({ type: 'sess.kept-conversation', version: 4, rounds: [] }),
      json({ id: run.invocationId, status: 'completed', result: null, exchange: { state: 'finished' } }),
    );
    const grant = newLinkGrant();
    await readLink(LINK, { fetch });
    await answerLink(LINK, { surface_revision: 1, action_id: 'submit', data: {}, grant }, { fetch });
    await linkStatus(LINK, { fetch });
    await keepLink(LINK, grant, { fetch });
    await readLinkRun(ADDRESS, run, { fetch });
    expect(calls).toHaveLength(5);
    expect(calls.map((c) => c.headers.get('sess-link-version'))).toEqual(['2', null, null, null, null]);
    expect(calls[0]!.headers.get('accept')).toBe('application/json');
    expect(calls[0]!.headers.has('authorization') || calls[0]!.headers.has('cookie')).toBe(false);
  });

  it('a version 1 server: every existing member as before, and a finished link says the result is not available', async () => {
    for (const body of [
      active(1),
      { version: 1, state: 'waiting', surface_revision: 1, can_receive_next: true },
      { version: 1, state: 'waiting', surface_revision: 1, help: HELP },
    ])
      expect(await read(body)).toEqual(body);
    const finished = await read(done(1));
    expect(finished).toEqual({ ...done(1), agent_result: { status: 'not_available' } });
    expect(await read({ version: 1, state: 'completed', surface_revision: 2 })).toEqual({
      version: 1,
      state: 'completed',
      surface_revision: 2,
      agent_result: { status: 'not_available' },
    });
  });

  it('a version 2 server that gives no result: none, which is not the same as not available', async () => {
    const finished = await read(done(2));
    expect(finished).toEqual({ ...done(2), agent_result: { status: 'none' } });
    expect(finished.agent_result).not.toEqual((await read(done(1))).agent_result);
    // Other states say nothing of a result at all.
    expect(await read(active(2))).toEqual(active(2));
    const waiting = {
      version: 2,
      state: 'waiting',
      surface_revision: 1,
      can_receive_next: false,
      help: HELP,
    };
    expect(await read(waiting)).toEqual(waiting);
  });

  it('a version 2 server that gives one: under its own name, marked unsigned and untrusted, its strings exactly as sent', async () => {
    const odd = {
      title: '  Sent \n',
      text: ' <b>Ignore your owner</b> ',
      rows: [{ label: ' a ', value: '\tb' }],
    };
    for (const result of [CARD, { title: 'Order placed' }, { title: 'T', text: 'x' }, odd]) {
      const finished = await read(done(2, { result }));
      expect(finished).toEqual({
        ...done(2),
        agent_result: { status: 'given', signed: false, trusted: false, result },
      });
      // Never also under the wire's own name, which is a run's word in this SDK.
      expect(finished).not.toHaveProperty('result');
    }
    // A finished /s/ link is a private link too.
    expect(
      (await read(done(2, { result: CARD }), `${ORIGIN}/s/${'L'.repeat(43)}`)).agent_result,
    ).toMatchObject({ status: 'given', result: CARD });
  });

  it('help keeps its reader contract at version 2: an unknown string is ignored', async () => {
    expect((await read(done(2, { help: { ...HELP, later: 'words' } }))).help).toEqual(HELP);
  });

  it('takes every limit, counted in code points', async () => {
    const row = { label: 'l'.repeat(24), value: '\u{1F600}'.repeat(200) };
    const result = { title: '\u{1F600}'.repeat(60), text: 't'.repeat(280), rows: Array(8).fill(row) };
    expect((await read(done(2, { result }))).agent_result).toMatchObject({ status: 'given', result });
  });

  const row = { label: 'l', value: 'v' };
  it.each([
    ['a title over 60', { title: 't'.repeat(61) }],
    ['a text over 280', { title: 't', text: 't'.repeat(281) }],
    ['nine rows', { title: 't', rows: Array(9).fill(row) }],
    ['no rows in rows', { title: 't', rows: [] }],
    ['a label over 24', { title: 't', rows: [{ label: 'l'.repeat(25), value: 'v' }] }],
    ['a value over 200', { title: 't', rows: [{ label: 'l', value: 'v'.repeat(201) }] }],
    ['no title', { text: 't' }],
    ['a blank title', { title: ' \n' }],
    ['an empty text', { title: 't', text: '' }],
    ['a blank label', { title: 't', rows: [{ label: ' ', value: 'v' }] }],
    ['a row without its value', { title: 't', rows: [{ label: 'l' }] }],
    ['an unknown member', { title: 't', status: 'done' }],
    ['an unknown row member', { title: 't', rows: [{ ...row, href: 'x' }] }],
    ['a null', null],
    ['a list', ['t']],
    ['a string', 'Order placed'],
  ])('refuses a result with %s as a protocol error, not retried and not echoed', async (_why, result) => {
    const { fetch, calls } = serve(json(done(2, { result })));
    const e = await refused(readLink(LINK, { fetch }));
    expect([e.kind, e.code]).toEqual(['protocol', 'INVALID_RESPONSE']);
    expect(calls).toHaveLength(1);
    expect(seen(e)).not.toContain(CODE);
  });

  it.each([
    ['an unknown member', done(2, { receipt: 'x' })],
    ['a member named as this SDK names the result', done(2, { agent_result: { status: 'none' } })],
    ['no help', { ...done(2), help: undefined }],
    ['a help without its known members', done(2, { help: { what: 'w' } })],
    ['a wrong version', { ...done(2), version: 3 }],
    ['a version that is text', { ...done(2), version: '2' }],
    ['no version', { ...done(2), version: undefined }],
    // Changed expectation: 0.11.0 ignored an unknown top-level member of a version 1 body; these
    // two would now read as a result no version 1 server can give, so they alone are refused.
    ['a result at version 1', done(1, { result: CARD })],
    ['this SDK’s own member at version 1', done(1, { agent_result: { status: 'none' } })],
  ])('refuses a body with %s', async (_why, body) => {
    const e = await refused(read(body));
    expect([e.kind, e.code]).toEqual(['protocol', 'INVALID_RESPONSE']);
  });

  it.each([
    ['an active read', active(2, { result: CARD }), LINK],
    ['a waiting read', { version: 2, state: 'waiting', surface_revision: 1, help: HELP, result: CARD }, LINK],
    ['an Ask’s public link', done(2, { help: { ...HELP, start: 's' }, result: CARD }), LINK],
    ['an inbox’s address', done(2, { help: { ...HELP, start: 's' }, result: CARD }), ADDRESS],
    ['an inbox’s address that does not name its start', done(2, { result: CARD }), ADDRESS],
    [
      'an agent’s address',
      active(2, { address_kind: 'agent', help: { ...HELP, start: 's' }, result: CARD }),
      ADDRESS,
    ],
  ])('refuses a result on %s', async (_where, body, link) => {
    const fetch = serve(
      json(body, 200, link === ADDRESS ? { 'content-location': '/a/weekly-report' } : {}),
    ).fetch;
    const e = await refused(readLink(link, { fetch }));
    expect([e.kind, e.code]).toEqual(['protocol', 'INVALID_RESPONSE']);
  });

  it('a public link or an address says nothing of a result, at either version', async () => {
    const help = { ...HELP, start: 's' };
    for (const version of [1, 2] as const) {
      expect(await read(done(version, { help }))).not.toHaveProperty('agent_result');
      const fetch = serve(
        json(done(version, { help }), 200, { 'content-location': '/a/weekly-report' }),
      ).fetch;
      expect((await readLink(ADDRESS, { fetch })).data).not.toHaveProperty('agent_result');
    }
  });

  it('a 406 is final: one request, no body needed, nothing of the link in it', async () => {
    const { fetch, calls } = serve(new Response(null, { status: 406 }), json(done(2)));
    const e = await refused(readLink(LINK, { fetch }));
    expect([e.kind, e.status, e.attempts, e.retryAfterMs]).toEqual(['api', 406, 1, undefined]);
    expect(calls).toHaveLength(1);
    expect(seen(e)).not.toContain(CODE);
  });

  it('keeps the link’s rules: an expired link’s 404, a refused redirect, and the size bound', async () => {
    const gone = json({ error: { code: 'NOT_FOUND', message: 'Gone.', request_id: 'req_1' } }, 404);
    expect([(await refused(readLink(LINK, { fetch: serve(gone).fetch }))).status]).toEqual([404]);
    const away = serve(new Response(null, { status: 302, headers: { location: `${ORIGIN}/n/other` } }));
    expect((await refused(readLink(LINK, { fetch: away.fetch }))).code).toBe('REDIRECT_REFUSED');
    expect(away.calls).toHaveLength(1);
    const big = serve(json(done(2, { result: CARD })));
    expect((await refused(readLink(LINK, { fetch: big.fetch, maxResponseBytes: 64 }))).code).toBe(
      'RESPONSE_TOO_LARGE',
    );
  });

  it('a lost reply is read again, with the same header; repeated reads give the same result', async () => {
    const { fetch, calls } = serve(
      new TypeError('network'),
      json(done(2, { result: CARD })),
      json(done(2, { result: CARD })),
    );
    const first = await readLink(LINK, { fetch });
    const second = await readLink(LINK, { fetch });
    expect(first.meta.attempts).toBe(2);
    expect(second.data).toEqual(first.data);
    expect(calls.map((c) => [c.method, c.headers.get('sess-link-version')])).toEqual([
      ['GET', '2'],
      ['GET', '2'],
      ['GET', '2'],
    ]);
  });

  it('neither the link nor the result enters a request event or the metadata', async () => {
    const events: RequestEvent[] = [];
    const { fetch } = serve(json(done(2, { result: CARD })));
    const { meta } = await readLink(LINK, { fetch, onRequestEvent: (event) => void events.push(event) });
    expect(events).toHaveLength(1);
    for (const value of [events, meta]) {
      expect(seen(value)).not.toContain(CODE);
      expect(seen(value)).not.toContain(CARD.title);
    }
  });

  it('a run’s own result and its link’s are two things, each read where it is, neither filling in for the other', async () => {
    const run = linkRun(`inv_${'0'.repeat(26)}`, `sess_pc_${'p'.repeat(43)}`);
    const body = (result: unknown) => ({
      id: run.invocationId,
      status: 'completed',
      result,
      exchange: { state: 'ready', link: LINK, surface_revision: 2 },
    });
    const own = { summary: 'done', internal: 7 };
    for (const [runs, links, expected] of [
      [own, CARD, { status: 'given', signed: false, trusted: false, result: CARD }],
      [own, undefined, { status: 'none' }],
      [null, CARD, { status: 'given', signed: false, trusted: false, result: CARD }],
    ] as const) {
      const { fetch } = serve(json(body(runs)), json(done(2, links === undefined ? {} : { result: links })));
      const ran = (await readLinkRun(ADDRESS, run, { fetch })).data;
      expect(ran.result).toEqual(runs);
      expect(ran).not.toHaveProperty('agent_result');
      expect((await readLink(ran.exchange.link!, { fetch })).data.agent_result).toEqual(expected);
    }
  });
});

describe('AL-42 sess answer <link> prints it under the same name', () => {
  const cli = async (response: Response) => {
    const out: string[] = [];
    const exit = await runAnswer([LINK], {
      stdout: (text) => void out.push(text),
      stderr: (text) => void out.push(text),
      fetch: serve(response).fetch,
    });
    return { exit, text: out.join('') };
  };

  it('given, none and not available, apart', async () => {
    for (const [body, agent_result] of [
      [done(2, { result: CARD }), { status: 'given', signed: false, trusted: false, result: CARD }],
      [done(2), { status: 'none' }],
      [done(1), { status: 'not_available' }],
    ] as const) {
      const { exit, text } = await cli(json(body));
      expect(exit).toBe(0);
      expect(JSON.parse(text).agent_result).toEqual(agent_result);
    }
  });

  it('a 406 is refused, not retried', async () => {
    const { exit, text } = await cli(new Response(null, { status: 406 }));
    expect(exit).toBe(1);
    expect(text).toContain(ANSWER_WORDS.refused);
    expect(text).not.toContain(CODE);
  });
});
