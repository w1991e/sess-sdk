// Starting an agent at its connected address, and reading its run, against a synthetic Sess that
// answers as the server's own tests of a connected address's start show: the address reads as a
// Start card (its revision, one action `start`, no fields) and starts nothing; a start (that
// action, empty data, a fresh commitment) admits one run and returns its ID and private participant credential, never a link;
// the exact same body returns the same reply; a changed body under the same commitment is 409
// IDEMPOTENCY_CONFLICT; after revocation it is 404. The run is read at the API with the credential
// as a Bearer token, and its exchange says pending, ready (a private link and revision), finished,
// failed, cancelled, expired or revoked. The credential and the links are never printed.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { components } from '../../src/generated/openapi.js';
import {
  answer,
  answerLink,
  isStartCard,
  linkRun,
  newLinkGrant,
  readLink,
  readLinkRun,
  repeatLinkAnswer,
  SessError,
  startLink,
  type LinkRunRead,
  type LinkRunState,
} from '../../src/index.js';
import { ANSWERING, json, LINK_HELP, LINK_READ } from '../fixtures/api.js';

const ORIGIN = 'https://sess.example';
const API = 'https://api.sess.example';
const NAME = 'plan-weekend';
const ADDRESS = `${ORIGIN}/a/${NAME}`;
const CARD = {
  ...LINK_READ,
  state: 'active',
  surface_revision: 3,
  interaction: {
    mode: 'interactive',
    title: 'Weekend planner',
    source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Plans a weekend. Synthetic.' }] },
    actions: [{ id: 'start', label: 'Start', intent: 'submit' }],
    response_policy: 'first',
  },
  response_schema: { type: 'object', properties: {}, additionalProperties: false },
  answering: ANSWERING,
  help: { ...LINK_HELP, start: 'Here there is no question yet.' },
  address_kind: 'agent',
};
/** CARD less Sess's statement of an agent's address: an inbox's read, or a Sess that does not say. */
const { address_kind: _kind, ...UNSAID } = CARD;
/**
 * The lookalike inbox: an ordinary inbox whose question is one `start` action with no
 * fields, read at its address with `help.start` (every public link has it) and no `address_kind`.
 */
const LOOKALIKE = {
  ...LINK_READ,
  state: 'active',
  surface_revision: 1,
  interaction: {
    mode: 'interactive',
    title: 'Begin',
    source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Ready?' }] },
    actions: [{ id: 'start', label: 'Start', intent: 'submit' }],
    response_policy: 'first',
  },
  response_schema: { type: 'object', properties: {}, additionalProperties: false },
  answering: ANSWERING,
  help: { ...CARD.help, start: 'This answer also starts your own exchange.' },
};
const ULID = '0123456789ABCDEFGHJKMNPQRS';
const runId = (n: number) => `inv_${ULID.slice(0, 26 - String(n).length)}${n}`;

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}
type Reply = Response | Error;

/**
 * A synthetic Sess with one connected agent's address. Every start is recorded by its commitment;
 * `lose` drops the next replies after the start is applied, `revoke` withdraws every start so far.
 */
function connectedSess(
  over: { lose?: number; card?: Record<string, unknown>; exchange?: LinkRunState } = {},
) {
  const calls: Call[] = [];
  const runs = new Map<string, { id: string; credential: string; body: string }>();
  const revoked = new Set<string>();
  let lose = over.lose ?? 0;
  let state: LinkRunState = over.exchange ?? 'pending';
  /** The agent's final result as Sess holds it: null until the agent reports one. */
  let result: Record<string, unknown> | null = null;
  const childLink = `${ORIGIN}/n/${'C'.repeat(22)}`;
  const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body =
      typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method: init.method ?? 'GET', url, headers, ...(body ? { body } : {}) });
    const reply = ((): Reply => {
      if (url === ADDRESS && init.method === 'GET')
        return json(over.card ?? CARD, 200, { 'content-location': `/a/${NAME}` });
      if (url === ADDRESS && init.method === 'POST') {
        if (headers.authorization !== undefined || headers.cookie !== undefined)
          return json({ error: { code: 'ACTION_NOT_ALLOWED', message: 'Refused.' } }, 403);
        const commitment = String(body?.client_event_id);
        const exact = JSON.stringify(body);
        const earlier = runs.get(commitment);
        if (earlier) {
          if (revoked.has(commitment))
            return json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404);
          if (earlier.body !== exact)
            return json({ error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Conflict.' } }, 409);
        } else {
          if (body?.surface_revision !== CARD.surface_revision)
            return json({ error: { code: 'SESSION_REVISION_CONFLICT', message: 'Stale.' } }, 409);
          if (body?.action_id !== 'start')
            return json({ error: { code: 'ACTION_NOT_FOUND', message: 'No such action.' } }, 400);
          if (Object.keys((body?.data ?? {}) as object).length > 0)
            return json({ error: { code: 'INVALID_SCHEMA', message: 'Invalid.' } }, 400);
          runs.set(commitment, {
            id: runId(runs.size + 1),
            credential: `sess_pc_${randomBytes(32).toString('base64url')}`,
            body: exact,
          });
        }
        if (lose > 0) {
          lose -= 1;
          return new TypeError('fetch failed');
        }
        const run = runs.get(commitment)!;
        return json({
          status: 'accepted',
          surface_revision: CARD.surface_revision,
          invocation_id: run.id,
          participant_credential: run.credential,
        });
      }
      const m = /^https:\/\/api\.sess\.example\/v1\/invocations\/([^/]+)$/.exec(url);
      if (m && init.method === 'GET') {
        const run = [...runs.values()].find((r) => r.id === m[1]);
        if (!run || headers.authorization !== `Bearer ${run.credential}`)
          return json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404);
        return json({
          id: run.id,
          status: state === 'finished' ? 'completed' : state === 'pending' ? 'admitted' : 'dispatched',
          reason: null,
          request_id: 'r'.repeat(32),
          target_version: 3,
          capability: { name: 'test.l861', version: '1' },
          created_at: '2026-12-18T00:00:00.000Z',
          expires_at: '2026-12-18T01:00:00.000Z',
          finished_at: null,
          result,
          exchange: state === 'ready' ? { state, link: childLink, surface_revision: 1 } : { state },
        });
      }
      return json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404);
    })();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    runs,
    childLink,
    starts: () => calls.filter((c) => c.method === 'POST').length,
    revokeAll: () => runs.forEach((_, k) => revoked.add(k)),
    set: (next: LinkRunState) => (state = next),
    /** The agent reports its final result (as `POST /v1/invocations/{id}/result` records it). */
    report: (value: Record<string, unknown>) => (result = value),
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sess-start-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const grantFiles = async () => readdir(join(dir, 'grants')).catch(() => [] as string[]);

/** Nothing the caller can see carries a credential or a private link. */
function hidden(value: unknown, ...secrets: string[]) {
  const text = `${JSON.stringify(value)} ${inspect(value, { depth: 8 })} ${value instanceof Error ? value.message : ''}`;
  for (const s of secrets) expect(text).not.toContain(s);
}

describe('AL-21 a connected agent’s address: the Start card', () => {
  it('reads as a Start card and starts nothing; an inbox’s or a private link’s read is never one', async () => {
    const s = connectedSess();
    const { data } = await readLink(ADDRESS, { fetch: s.fetch, maxRetries: 0 });
    expect(isStartCard(data)).toBe(true);
    expect(s.starts()).toBe(0);
    const inbox = {
      ...CARD,
      interaction: { ...CARD.interaction, actions: [{ id: 'submit', label: 'Send', intent: 'submit' }] },
      response_schema: { type: 'object', properties: { note: { type: 'string' } } },
    };
    expect(isStartCard(inbox as never)).toBe(false);
    const withField = {
      ...CARD,
      response_schema: { type: 'object', properties: { note: { type: 'string' } } },
    };
    expect(isStartCard(withField as never)).toBe(false);
    // Help is no authority either way: without it Sess's statement still decides.
    const { help: _h, ...noHelp } = CARD;
    expect(isStartCard(noHelp as never)).toBe(true);
    expect(isStartCard(UNSAID as never)).toBe(false);
    expect(isStartCard(LOOKALIKE as never)).toBe(false);
  });

  it('an inbox that looks like a Start card, help.start included, is no Start card and starts nothing', async () => {
    const s = connectedSess({ card: LOOKALIKE });
    const { data } = await readLink(ADDRESS, { fetch: s.fetch, maxRetries: 0 });
    expect(data.address_kind).toBeUndefined();
    expect(data.help.start).toBeDefined();
    expect(isStartCard(data)).toBe(false);
    await expect(
      startLink(ADDRESS, { surface_revision: 1 }, { fetch: s.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject({
      code: 'START_CARD_EXPECTED',
      outcome: 'not_sent',
      // Said after the read, so it speaks of the answer alone.
      message: 'This link is not an agent’s Start card. Answer it with answer. No answer was sent.',
    });
    expect(s.starts()).toBe(0);
    expect(await grantFiles()).toEqual([]);
  });

  it('startLink at an address that takes no answer now is refused, and starts nothing', async () => {
    const s = connectedSess({
      card: { ...LINK_READ, state: 'waiting', surface_revision: 1, help: LINK_HELP },
    });
    await expect(
      startLink(ADDRESS, { surface_revision: 1 }, { fetch: s.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject({
      code: 'LINK_NOT_ACTIVE',
      outcome: 'not_sent',
      message: 'The link takes no answer now.',
    });
    expect(s.starts()).toBe(0);
    expect(await grantFiles()).toEqual([]);
  });

  it('answer() answers the lookalike inbox as an inbox (its answer is sent, never refused as a Start card)', async () => {
    const posts: Record<string, unknown>[] = [];
    const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      if (url === ADDRESS && (init.method ?? 'GET') === 'GET')
        return json(LOOKALIKE, 200, { 'content-location': `/a/${NAME}` });
      if (url === ADDRESS && init.method === 'POST') {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        // The inbox's acknowledgment: its started exchange's private link, never a run.
        return json({ status: 'accepted', surface_revision: 1, link: `${ORIGIN}/n/${'E'.repeat(22)}` });
      }
      return json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404);
    }) as typeof globalThis.fetch;
    const e = await answer(
      ADDRESS,
      { surface_revision: 1, action_id: 'start', data: {} },
      { fetch, dir, maxRetries: 0 },
    ).catch((x: unknown) => x as SessError);
    // The answer was sent as an inbox answer (what follows, Keep at the exchange, is not this test's).
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ surface_revision: 1, action_id: 'start', data: {} });
    expect((e as SessError | undefined)?.code).not.toBe('START_CARD');
  });

  it('version skew: an agent’s address read without address_kind is never a Start card, and nothing is started or answered as one', async () => {
    const s = connectedSess({ card: UNSAID });
    const { data } = await readLink(ADDRESS, { fetch: s.fetch, maxRetries: 0 });
    expect(isStartCard(data)).toBe(false);
    await expect(
      startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject({ code: 'START_CARD_EXPECTED', outcome: 'not_sent' });
    expect(s.starts()).toBe(0);
    expect(await grantFiles()).toEqual([]);
  });

  it('a kind of address it does not know is read, never guessed at, and neither started nor answered', async () => {
    const options = { dir, maxRetries: 0 };
    for (const kind of ['inbox', 'Agent', 1, null, true]) {
      const s = connectedSess({ card: { ...CARD, address_kind: kind } });
      const { data } = await readLink(ADDRESS, { fetch: s.fetch, maxRetries: 0 });
      expect(data).not.toHaveProperty('address_kind');
      expect(data.answering).toMatchObject({
        accepting: false,
        reason: 'sdk_out_of_date',
        unclear: ['address_kind'],
      });
      const refused = { code: 'SDK_OUT_OF_DATE', outcome: 'not_sent' };
      await expect(
        startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, ...options }),
      ).rejects.toMatchObject(refused);
      await expect(
        answer(
          ADDRESS,
          { surface_revision: 3, action_id: 'start', data: {} },
          { fetch: s.fetch, ...options },
        ),
      ).rejects.toMatchObject(refused);
      expect(s.starts()).toBe(0);
    }
    expect(await grantFiles()).toEqual([]);
  });

  it('an address_kind on a link that is no address disagrees with it: read, and not answered', async () => {
    const PRIVATE = `${ORIGIN}/n/${'P'.repeat(22)}`;
    let posts = 0;
    const fetch = (async (_url: string, init: RequestInit) => {
      if (init.method !== 'GET') posts++;
      return json({ ...UNSAID, surface_revision: 1, address_kind: 'agent' });
    }) as unknown as typeof globalThis.fetch;
    const { data } = await readLink(PRIVATE, { fetch, maxRetries: 0 });
    expect(data).not.toHaveProperty('address_kind');
    expect(isStartCard(data)).toBe(false);
    expect(data.answering).toMatchObject({ accepting: false, reason: 'read_inconsistent' });
    const input = { surface_revision: 1, action_id: 'start', data: {} };
    await expect(answer(PRIVATE, input, { fetch, dir, maxRetries: 0 })).rejects.toMatchObject({
      kind: 'protocol',
      code: 'READ_INCONSISTENT',
      outcome: 'not_sent',
    });
    expect(posts).toBe(0);
    expect(await grantFiles()).toEqual([]);
  });

  it('an agent’s address whose read is no Start card is neither answered nor started', async () => {
    const s = connectedSess({
      card: { ...CARD, response_schema: { type: 'object', properties: { note: { type: 'string' } } } },
    });
    const unclear = {
      kind: 'protocol',
      outcome: 'not_sent',
      message: 'This agent’s address did not read as a Start card. No answer or start was sent.',
    };
    await expect(
      answer(
        ADDRESS,
        { surface_revision: 3, action_id: 'start', data: {} },
        { fetch: s.fetch, dir, maxRetries: 0 },
      ),
    ).rejects.toMatchObject(unclear);
    await expect(
      startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject(unclear);
    expect(s.starts()).toBe(0);
    expect(await grantFiles()).toEqual([]);
  });

  it('answer() at a Start card refuses after the read, sends no answer or start, and points to startLink', async () => {
    const s = connectedSess();
    await expect(
      answer(
        ADDRESS,
        { surface_revision: 3, action_id: 'start', data: {} },
        { fetch: s.fetch, dir, maxRetries: 0 },
      ),
    ).rejects.toMatchObject({
      kind: 'configuration',
      code: 'START_CARD',
      outcome: 'not_sent',
      message:
        'This address starts an agent and holds no question. Start it with startLink. This call sent no answer or start.',
    });
    expect(s.starts()).toBe(0);
    expect(await grantFiles()).toEqual([]);
  });
});

describe('AL-21 startLink', () => {
  it('stores the start’s grant before sending, sends exactly the four members, and returns the run with its credential hidden', async () => {
    const s = connectedSess();
    let fileAtSend: string | undefined;
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') fileAtSend = (await grantFiles())[0];
      return s.fetch(input, init);
    }) as typeof globalThis.fetch;
    const result = await startLink(ADDRESS, { surface_revision: 3 }, { fetch, dir, maxRetries: 0 });
    expect(fileAtSend, 'the grant was durable before the start left').toBeDefined();
    const post = s.calls.find((c) => c.method === 'POST')!;
    expect(Object.keys(post.body!).sort()).toEqual([
      'action_id',
      'client_event_id',
      'data',
      'surface_revision',
    ]);
    expect(post.body).toMatchObject({ surface_revision: 3, action_id: 'start', data: {} });
    expect(post.headers.authorization).toBeUndefined();
    expect(post.headers.cookie).toBeUndefined();
    // The commitment is the Keep commitment of the stored secret.
    const stored = JSON.parse(await readFile(result.grantFile, 'utf8')) as Record<string, unknown>;
    const commitment = `kg-${createHash('sha256')
      .update(`sess.keep-grant/v1\u0000${String(stored.secret)}`)
      .digest('base64url')}`;
    expect(post.body!.client_event_id).toBe(commitment);
    expect(stored).toMatchObject({
      connected_start: true,
      public_link: true,
      accepted: { by: 'acknowledgment' },
    });
    const [run] = [...s.runs.values()];
    expect(result.run.invocationId).toBe(run!.id);
    expect(result.run.credential).toBe(run!.credential);
    expect(result.acknowledgment).toMatchObject({ status: 'accepted', surface_revision: 3 });
    // Never in a printed result, nor in the grant file.
    hidden(result, run!.credential);
    expect(JSON.stringify(stored)).not.toContain(run!.credential);
    expect(JSON.stringify(stored)).not.toContain(run!.id);
  });

  it('an uncertain start is resolved by the identical body under the same commitment: one run, never a new commitment', async () => {
    const s = connectedSess({ lose: 1 });
    const e = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 }).catch(
      (x: unknown) => x as SessError,
    );
    expect(e).toBeInstanceOf(SessError);
    expect((e as SessError).kind).toBe('unknown_outcome');
    expect(s.runs.size, 'the lost start was applied').toBe(1);
    expect(await grantFiles()).toHaveLength(1);
    const again = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    expect(s.runs.size, 'one run').toBe(1);
    const posts = s.calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(JSON.stringify(posts[1]!.body)).toBe(JSON.stringify(posts[0]!.body));
    expect(again.run.invocationId).toBe([...s.runs.values()][0]!.id);
    // The second call made no read: its grant may have been accepted, and only the resend shows it.
    expect(s.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('a later call after acceptance gets the same run back by the exact resend; after revocation it says the run was not recovered and starts nothing', async () => {
    const s = connectedSess();
    const first = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    const second = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    expect(second.run.invocationId).toBe(first.run.invocationId);
    expect(second.run.credential).toBe(first.run.credential);
    expect(s.runs.size).toBe(1);
    s.revokeAll();
    await expect(
      startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject({ code: 'RUN_NOT_RECOVERED', status: 404 });
    expect(s.runs.size, 'never a second start').toBe(1);
    expect(await grantFiles(), 'the grant is kept').toHaveLength(1);
  });

  it('refuses before anything is sent: a stale revision, a card that is no Start card, a private link', async () => {
    const s = connectedSess();
    await expect(
      startLink(ADDRESS, { surface_revision: 2 }, { fetch: s.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject({ code: 'SESSION_REVISION_CONFLICT', revision: 3, outcome: 'not_sent' });
    const inbox = connectedSess({
      card: {
        ...UNSAID,
        interaction: { ...CARD.interaction, actions: [{ id: 'submit', label: 'Send', intent: 'submit' }] },
      },
    });
    await expect(
      startLink(ADDRESS, { surface_revision: 3 }, { fetch: inbox.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject({ code: 'START_CARD_EXPECTED', outcome: 'not_sent' });
    await expect(
      startLink(`${ORIGIN}/n/${'A'.repeat(22)}`, { surface_revision: 1 }, { fetch: s.fetch, dir }),
    ).rejects.toMatchObject({ code: 'START_CARD_EXPECTED' });
    expect(s.starts() + inbox.starts()).toBe(0);
    expect(await grantFiles()).toEqual([]);
  });

  it('a definite refusal of a fresh start removes its grant; a changed body under one commitment is the API’s 409', async () => {
    const s = connectedSess();
    // The card moved on between the read and the start: Sess refuses 409, nothing was started.
    const moved = connectedSess({ card: { ...CARD, surface_revision: 4 } });
    await expect(
      startLink(ADDRESS, { surface_revision: 4 }, { fetch: moved.fetch, dir, maxRetries: 0 }),
    ).rejects.toMatchObject({ kind: 'api', code: 'SESSION_REVISION_CONFLICT', status: 409 });
    expect(await grantFiles()).toEqual([]);
    // answerLink with one grant and two bodies: the second is the API's conflict.
    const grant = newLinkGrant();
    await answerLink(
      ADDRESS,
      { surface_revision: 3, action_id: 'start', data: {}, grant },
      { fetch: s.fetch, maxRetries: 0 },
    );
    await expect(
      answerLink(
        ADDRESS,
        { surface_revision: 3, action_id: 'start', data: { x: 1 }, grant },
        { fetch: s.fetch, maxRetries: 0 },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
    expect(s.runs.size).toBe(1);
  });

  it('a grant file of another answer is refused, and answer() refuses a start’s grant file', async () => {
    const s = connectedSess();
    const result = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    await expect(
      answer(
        ADDRESS,
        { surface_revision: 3, action_id: 'start', data: {} },
        { fetch: s.fetch, dir, grantFile: result.grantFile },
      ),
    ).rejects.toMatchObject({
      code: 'START_CARD',
      outcome: 'not_sent',
      // The start was sent and accepted by the earlier call: the message speaks of this one.
      message: expect.stringMatching(/ This call sent no answer or start\.$/),
    });
    expect(s.starts()).toBe(1);
  });
});

describe('AL-21 the start’s acknowledgment', () => {
  const grant = () => newLinkGrant();
  const start = (reply: Record<string, unknown>, link = ADDRESS) =>
    repeatLinkAnswer(
      link,
      { surface_revision: 3, action_id: 'start', data: {}, grant: grant() },
      {
        fetch: (async () =>
          json({ status: 'accepted', surface_revision: 3, ...reply })) as typeof globalThis.fetch,
        maxRetries: 0,
      },
    );
  const credential = `sess_pc_${'c'.repeat(43)}`;

  it('carries the run at an address only, never beside a link, and in its exact forms', async () => {
    const { data } = await start({ invocation_id: runId(1), participant_credential: credential });
    expect(data.run?.invocationId).toBe(runId(1));
    expect(data.link).toBeUndefined();
    hidden(data, credential);
    for (const reply of [
      { invocation_id: runId(1) },
      { participant_credential: credential },
      { invocation_id: 'inv_bad', participant_credential: credential },
      { invocation_id: runId(1), participant_credential: 'sess_pc_short' },
      { invocation_id: runId(1), participant_credential: credential, link: `${ORIGIN}/n/${'B'.repeat(22)}` },
    ])
      await expect(start(reply)).rejects.toMatchObject({ outcome: 'unknown' });
    // A private link's answer never carries a run.
    await expect(
      start({ invocation_id: runId(1), participant_credential: credential }, `${ORIGIN}/s/${'S'.repeat(43)}`),
    ).rejects.toMatchObject({ outcome: 'unknown' });
  });
});

describe('AL-21 readLinkRun', () => {
  it('reads the run at the API with the credential as a Bearer token, and each state of its exchange', async () => {
    const s = connectedSess();
    const { run } = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    for (const state of ['pending', 'finished', 'failed', 'cancelled', 'expired', 'revoked'] as const) {
      s.set(state);
      const { data } = await readLinkRun(ADDRESS, run, { fetch: s.fetch, maxRetries: 0 });
      expect(data.exchange).toEqual({ state });
    }
    s.set('ready');
    const { data } = await readLinkRun(ADDRESS, run, { fetch: s.fetch, maxRetries: 0 });
    expect(data.exchange).toEqual({ state: 'ready', link: s.childLink, surface_revision: 1 });
    const read = s.calls.filter((c) => c.url.startsWith(API));
    expect(
      read.every((c) => c.method === 'GET' && c.url === `${API}/v1/invocations/${run.invocationId}`),
    ).toBe(true);
    expect(read.every((c) => c.headers.authorization === `Bearer ${run.credential}`)).toBe(true);
    // Only the run read carries the credential.
    expect(s.calls.filter((c) => c.headers.authorization !== undefined)).toHaveLength(read.length);
  });

  it('a run rebuilt from stored values reads the same; a wrong credential is the API’s 404, with nothing secret in the error', async () => {
    const s = connectedSess();
    const { run } = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    const again = linkRun(run.invocationId, run.credential);
    expect((await readLinkRun(ADDRESS, again, { fetch: s.fetch, maxRetries: 0 })).data.exchange.state).toBe(
      'pending',
    );
    const other = `sess_pc_${'x'.repeat(43)}`;
    const e = await readLinkRun(ADDRESS, linkRun(run.invocationId, other), {
      fetch: s.fetch,
      maxRetries: 0,
    }).catch((x: unknown) => x as SessError);
    expect(e).toMatchObject({ kind: 'api', status: 404, code: 'NOT_FOUND' });
    hidden(e, other, run.credential);
    expect(() => linkRun('inv_x', run.credential)).toThrow(SessError);
    expect(() => linkRun(run.invocationId, 'secret')).toThrow(SessError);
    await expect(
      readLinkRun(
        ADDRESS,
        { invocationId: run.invocationId, credential: run.credential },
        { fetch: s.fetch },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_RUN' });
  });

  it('refuses a ready link off the address’s origin, a link outside ready, another run’s body, and an unusable apiOrigin', async () => {
    const run = linkRun(runId(7), `sess_pc_${'r'.repeat(43)}`);
    const body = (exchange: unknown, id = runId(7)) => ({
      fetch: (async () =>
        json({ id, status: 'dispatched', result: null, exchange })) as typeof globalThis.fetch,
      maxRetries: 0,
    });
    for (const [exchange, id] of [
      [
        { state: 'ready', link: `https://elsewhere.example/n/${'C'.repeat(22)}`, surface_revision: 1 },
        runId(7),
      ],
      [{ state: 'ready', link: ADDRESS, surface_revision: 1 }, runId(7)],
      [{ state: 'ready', link: `${ORIGIN}/n/${'C'.repeat(22)}` }, runId(7)],
      [{ state: 'pending', link: `${ORIGIN}/n/${'C'.repeat(22)}` }, runId(7)],
      [{ state: 'started' }, runId(7)],
      [{ state: 'pending' }, runId(8)],
    ] as const)
      await expect(readLinkRun(ADDRESS, run, body(exchange, id))).rejects.toMatchObject({ kind: 'protocol' });
    await expect(
      readLinkRun(ADDRESS, run, { ...body({ state: 'pending' }), apiOrigin: 'http://api.sess.example' }),
    ).rejects.toMatchObject({ code: 'INVALID_API_ORIGIN' });
    const local = vi.fn(async () =>
      json({ id: runId(7), status: 'admitted', result: null, exchange: { state: 'pending' } }),
    );
    await readLinkRun(ADDRESS, run, {
      fetch: local as unknown as typeof globalThis.fetch,
      apiOrigin: 'https://api.other.example',
      maxRetries: 0,
    });
    expect(String((local.mock.calls[0] as unknown[])[0])).toBe(
      `https://api.other.example/v1/invocations/${runId(7)}`,
    );
  });
});

describe('AL-22 readLinkRun: the agent’s final result', () => {
  const RESULT = { title: 'Your weekend', rows: [{ label: 'Saturday', value: 'Lakes' }] };

  it('is null until the agent reports one, then that object, in every state of the exchange, ready included', async () => {
    const s = connectedSess();
    const { run } = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    const before = await readLinkRun(ADDRESS, run, { fetch: s.fetch, maxRetries: 0 });
    expect(before.data.result).toBeNull();
    expect(before.data.exchange).toEqual({ state: 'pending' });
    s.report(RESULT);
    for (const state of ['finished', 'failed', 'ready'] as const) {
      s.set(state);
      const { data } = await readLinkRun(ADDRESS, run, { fetch: s.fetch, maxRetries: 0 });
      expect(data.result).toEqual(RESULT);
      expect(data.exchange.state).toBe(state);
    }
    // Only reads: the one start, nothing else sent.
    expect(s.starts()).toBe(1);
    hidden(before, run.credential);
  });

  it('never invents one: a body without result, or with a result that is not an object, is a protocol error', async () => {
    const run = linkRun(runId(7), `sess_pc_${'r'.repeat(43)}`);
    const read = (body: Record<string, unknown>) =>
      readLinkRun(ADDRESS, run, {
        fetch: (async () =>
          json({
            id: runId(7),
            status: 'completed',
            exchange: { state: 'finished' },
            ...body,
          })) as typeof globalThis.fetch,
        maxRetries: 0,
      });
    for (const body of [{}, { result: [] }, { result: 'done' }, { result: 1 }, { result: true }])
      await expect(read(body)).rejects.toMatchObject({ kind: 'protocol' });
    await expect(read({ result: null })).resolves.toMatchObject({ data: { result: null } });
  });

  it('after a lost start reply: the identical start returns the same run, and its read carries the result; no second start beyond the identical one', async () => {
    const s = connectedSess({ lose: 1 });
    const lost = await startLink(
      ADDRESS,
      { surface_revision: 3 },
      { fetch: s.fetch, dir, maxRetries: 0 },
    ).catch((x: unknown) => x as SessError);
    expect(lost).toMatchObject({ kind: 'unknown_outcome' });
    // Meanwhile the agent ran and reported its result.
    s.report(RESULT);
    s.set('finished');
    const again = await startLink(ADDRESS, { surface_revision: 3 }, { fetch: s.fetch, dir, maxRetries: 0 });
    const { data } = await readLinkRun(ADDRESS, again.run, { fetch: s.fetch, maxRetries: 0 });
    expect(data.result).toEqual(RESULT);
    expect(data.exchange).toEqual({ state: 'finished' });
    expect(s.runs.size, 'one run').toBe(1);
    const posts = s.calls.filter((c) => c.method === 'POST');
    expect(posts, 'the start and its identical resend only').toHaveLength(2);
    expect(JSON.stringify(posts[1]!.body)).toBe(JSON.stringify(posts[0]!.body));
    hidden(data, again.run.credential);
  });

  it('is typed as the published contract’s InvocationResponse.result', () => {
    expectTypeOf<LinkRunRead['result']>().toEqualTypeOf<
      components['schemas']['InvocationResponse']['result']
    >();
  });
});
