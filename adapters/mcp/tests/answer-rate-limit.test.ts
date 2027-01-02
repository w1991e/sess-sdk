// A real HTTP 429 on an answer or a start, end to end: the hosted tools, the installed SDK and its own
// transport, and a local HTTP server as Sess. The package's fake links are not used, because they throw
// a refusal ready made, which the SDK does not do for a link's 429; a case that replaces anything else
// on the way (the answer lock, the SDK's request events) says so itself.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import * as sdk from '@sess.si/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ANSWER_MESSAGES, ANSWER_SCOPE, CONNECTED_MESSAGES } from '../src/answer-words.js';
import { sdkLinkOperations } from '../src/answer-sdk.js';
import { ProfileAnswerStore, answerKey, linkDigest, type AnswerIntentRecord } from '../src/answer-store.js';
import { LinkAnswering } from '../src/answer.js';
import type { AdapterConfig } from '../src/config.js';
import { MemoryAnswerBackend } from './answer-fakes.js';
import { tempDir } from './helpers.js';
import { PRINCIPALS, SCOPE, legacyV1Client, startHttp } from './http-helpers.js';

const TOKEN = 'mcp-token-alice';
const CHILD = 'c'.repeat(22);
const RUN = `inv_${'0'.repeat(26)}`;

type Door = 'private' | 'ask' | 'inbox' | 'agent';
const DOORS: Record<Door, { path: string; action: string; revision: number }> = {
  private: { path: `/n/${'p'.repeat(22)}`, action: 'approve', revision: 1 },
  ask: { path: `/n/${'k'.repeat(22)}`, action: 'approve', revision: 1 },
  inbox: { path: '/a/chem-4b', action: 'approve', revision: 1 },
  agent: { path: '/a/planner', action: 'start', revision: 3 },
};

/** One answer of the local Sess to a POST; without one it accepts. */
type Reply = (response: ServerResponse) => void;
const refuse =
  (status: number, error: Record<string, unknown> | undefined, retryAfter?: number): Reply =>
  (response) => {
    response.writeHead(status, {
      'content-type': error ? 'application/json' : 'text/html',
      ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }),
    });
    response.end(error ? JSON.stringify({ error }) : '<h1>Too many requests</h1>');
  };
/** Sess's 429, with its reason; `null`: a body that names none. */
const limited = (retryAfter?: number, reason: string | null = 'network') =>
  refuse(
    429,
    { code: 'RATE_LIMITED', ...(reason === null ? {} : { reason }), message: 'x', request_id: 'req_x' },
    retryAfter,
  );
const failed = refuse(503, { code: 'SERVICE_UNAVAILABLE', message: 'x' });
const lost: Reply = (response) => void response.socket?.destroy();
const eventId = (post: string) => (JSON.parse(post) as { client_event_id: string }).client_event_id;

let server: Server;
let origin: string;
/** The next POSTs' answers, in order. */
let replies: Reply[] = [];
/** The next read's answer, instead of the card. */
let nextRead: Reply | undefined;
/** Every answer body that reached the server. */
let posts: string[] = [];
const closers: (() => Promise<unknown>)[] = [];

const json = (response: ServerResponse, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(200, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

function serve(request: IncomingMessage, response: ServerResponse, body: string): void {
  const path = String(request.url);
  if (path === `/v1/invocations/${RUN}`)
    return json(response, { id: RUN, status: 'admitted', result: null, exchange: { state: 'pending' } });
  const door = (Object.keys(DOORS) as Door[]).find((d) => DOORS[d].path === path);
  if (door === undefined) return refuse(404, { code: 'NOT_FOUND', message: 'x' })(response); // Keep
  const { action, revision } = DOORS[door];
  if (request.method === 'GET' && nextRead) return nextRead(response);
  // The version of the link's JSON the installed SDK asks for: 3, or 2 before it.
  const three = request.headers['sess-link-version'] === '3';
  const help = { what: 'w', answer: 'a', wait: 'x', keep: 'k', tools: 't', guide: 'g' };
  if (request.method === 'GET')
    return json(
      response,
      {
        version: three ? 3 : 2,
        ...(three
          ? { served_at: '2026-12-24T08:00:00.000Z', answering: { accepting: true, shown_to: 'nobody' } }
          : {}),
        state: 'active',
        surface_revision: revision,
        interaction: {
          title: 'Synthetic',
          source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Synthetic.' }] },
          actions: [{ id: action, label: 'Go', intent: 'submit' }],
        },
        response_schema: { type: 'object', properties: {}, additionalProperties: false },
        help: door === 'private' ? help : { ...help, start: 's' },
        ...(door === 'agent' ? { address_kind: 'agent' } : {}),
      },
      path.startsWith('/a/') ? { 'content-location': path } : {},
    );
  posts.push(body);
  const reply = replies.shift();
  if (reply) return reply(response);
  json(response, {
    status: 'accepted',
    surface_revision: revision,
    ...(door === 'ask' || door === 'inbox' ? { link: `${origin}/n/${CHILD}` } : {}),
    ...(door === 'agent' ? { invocation_id: RUN, participant_credential: `sess_pc_${'k'.repeat(43)}` } : {}),
  });
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => serve(request, response, body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing local address');
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  replies = [];
  nextRead = undefined;
  posts = [];
});

/**
 * A hosted connection that may answer links, over the installed SDK (no `createLinks`). `lockLost`:
 * its answer lock holds nobody out, which is what a lock lost with its database connection amounts to.
 */
async function connection(door: Door, lockLost = false) {
  const backend = new MemoryAnswerBackend();
  const h = await startHttp({
    overrides: {
      apiOrigin: origin,
      allowInsecureLocalhost: true,
      authenticate: () => {
        const { sessCredential, ...rest } = PRINCIPALS[TOKEN]!;
        return { ...rest, scopes: [SCOPE, ANSWER_SCOPE], credential: () => sessCredential };
      },
      answerStore: (binding) => ({
        ...backend.view(binding),
        ...(lockLost ? { withAnswerLock: (_key, _waitMs, fn) => fn() } : {}),
      }),
    },
  });
  closers.push(() => h.close());
  const { client } = await legacyV1Client(h.url, TOKEN);
  closers.push(() => client.close());
  const { path, action, revision } = DOORS[door];
  const link = `${origin}${path}`;
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]!.text) as Record<string, any>;
  };
  return {
    read: () => call('sess_read_link', { link }),
    answer: () => call('sess_answer', { link, revision, action, data: {} }),
    /** The one intent stored at the link. */
    stored: () => {
      const intents = [...backend.intents.values()].map((t) => JSON.parse(t) as AnswerIntentRecord);
      expect(intents).toHaveLength(1);
      return intents[0]!;
    },
    /** Removes it, as a purge does. */
    remove: () => backend.intents.clear(),
  };
}

const pause = (seconds?: number) => ({
  code: 'RATE_LIMITED',
  retryable: true,
  message: ANSWER_MESSAGES.rateLimited(seconds),
});
const unknown = (door: Door) => ({
  code: 'OUTCOME_UNKNOWN',
  retryable: true,
  message: door === 'agent' ? CONNECTED_MESSAGES.startUnknown : ANSWER_MESSAGES.unknown,
});

describe('the wait in words', () => {
  const words = (seconds?: number) =>
    /^Sess asked for a pause\. Wait (.+), then read the link again before answering\.$/.exec(
      ANSWER_MESSAGES.rateLimited(seconds),
    )?.[1];

  it.each([
    [undefined, 'a little'],
    [Number.NaN, 'a little'],
    [Number.POSITIVE_INFINITY, 'a little'],
    [-5, 'a little'],
    [0, 'a little'],
    [0.4, 'a little'],
    [1.5, '2 seconds'],
    [119.5, '2 minutes'],
    [1, '1 second'],
    [5, '5 seconds'],
    [60, '60 seconds'],
    [119, '119 seconds'],
    [120, '2 minutes'],
    [121, '3 minutes'],
    [3600, '60 minutes'],
    [7140, '119 minutes'],
    [7141, '2 hours'],
    [7260, '2 hours 1 minute'],
    [86_399, '24 hours'],
    [86_400, '24 hours'],
  ] as [number | undefined, string][])('%s seconds reads "Wait %s"', (seconds, expected) => {
    expect(words(seconds)).toBe(expected);
  });

  it('is never shorter than the wait Sess gave, nor a minute longer', () => {
    const size: Record<string, number> = { second: 1, minute: 60, hour: 3600 };
    const wrong: string[] = [];
    for (let seconds = 1; seconds <= 90_000; seconds++) {
      let said = 0;
      for (const [, n, unit] of words(seconds)!.matchAll(/(\d+) (second|minute|hour)/g))
        said += Number(n) * size[unit!]!;
      if (said < seconds || said - seconds >= 60) wrong.push(`${seconds}: ${words(seconds)}`);
    }
    expect(wrong).toEqual([]);
  });

  it('is what a read and an answer say at a day’s 429', async () => {
    const message = 'Sess asked for a pause. Wait 24 hours, then read the link again before answering.';
    const c = await connection('inbox');
    nextRead = limited(86_399);
    expect((await c.read()).error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, message });
    nextRead = undefined;
    await c.read();
    replies = [limited(86_399)];
    expect((await c.answer()).error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, message });
  });
});

describe('a real 429 on an answer or a start', () => {
  // Each door's own limit, as Sess sends it. A private link has none.
  it.each([
    ['ask', 60, 'burst'],
    ['inbox', 86_399, 'network'],
    ['agent', 86_399, 'target_daily'],
  ] as [Door, number, string][])(
    'Sess’s RATE_LIMITED at the %s door is a refusal with its wait, stored as one; after a new read it is accepted',
    async (door, seconds, reason) => {
      const c = await connection(door);
      await c.read();
      replies = [limited(seconds, reason)];
      expect((await c.answer()).error).toMatchObject(pause(seconds));
      expect(posts).toHaveLength(1);
      expect(c.stored()).toMatchObject({ state: 'refused', refusal: 'RATE_LIMITED' });
      expect(c.stored()).not.toHaveProperty('secret');
      // The identical call without a new read sends nothing.
      expect((await c.answer()).error).toMatchObject(pause());
      expect(posts).toHaveLength(1);
      await c.read();
      const accepted = await c.answer();
      expect((accepted.answer ?? accepted.start).outcome).toBe('accepted');
      expect(posts).toHaveLength(2);
      expect(c.stored().state).toBe('accepted');
      // A new decision, with its own event ID, accepted once: its repeat sends no answer.
      expect(eventId(posts[1]!)).not.toBe(eventId(posts[0]!));
      expect((accepted.answer ?? accepted.start).client_event_id).toBe(eventId(posts[1]!));
      const again = await c.answer();
      expect((again.answer ?? again.start).client_event_id).toBe(eventId(posts[1]!));
      expect(posts).toHaveLength(2);
    },
  );

  it.each([
    ['inbox', ['network', 'burst', 'daily', 'active', 'public_sessions']],
    ['ask', ['network', 'burst']],
    ['agent', ['target_daily', 'target_concurrency', 'workspace_concurrency', 'global_concurrency']],
  ] as [Door, string[]][])('every limit of the %s door that refuses is a refusal', async (door, reasons) => {
    for (const reason of reasons) {
      const c = await connection(door);
      await c.read();
      replies = [limited(60, reason)];
      expect((await c.answer()).error, reason).toMatchObject(pause(60));
      expect(c.stored(), reason).toMatchObject({ state: 'refused', refusal: 'RATE_LIMITED' });
    }
  });

  it.each([
    'server_busy',
    'address_requests',
    'client_daily',
    'global',
    'grant_active',
    'a_later_reason',
    null,
  ])('a 429 RATE_LIMITED whose reason is %s stays unknown', async (reason) => {
    for (const door of ['private', 'inbox', 'agent'] as const) {
      const c = await connection(door);
      await c.read();
      replies = [limited(60, reason)];
      expect((await c.answer()).error).toMatchObject(unknown(door));
      expect(c.stored().state).toBe('unknown');
    }
  });

  it('server_busy on every attempt stays unknown, and the identical call settles it', async () => {
    const c = await connection('inbox');
    await c.read();
    replies = [limited(1, 'server_busy'), limited(1, 'server_busy'), limited(1, 'server_busy')];
    expect((await c.answer()).error).toMatchObject(unknown('inbox'));
    expect(posts).toHaveLength(3);
    expect(c.stored().state).toBe('unknown');
    expect((await c.answer()).answer.outcome).toBe('accepted');
    expect(new Set(posts).size).toBe(1);
  });

  it('the last attempt’s reason decides: a limit after server_busy refuses, server_busy after a limit does not', async () => {
    const refused = await connection('inbox');
    await refused.read();
    // The limit is decided after Sess looked for an accepted copy of this same answer.
    replies = [limited(1, 'server_busy'), limited(86_399)];
    expect((await refused.answer()).error).toMatchObject(pause(86_399));
    const open = await connection('inbox');
    await open.read();
    replies = [limited(), limited(60, 'server_busy')];
    expect((await open.answer()).error).toMatchObject(unknown('inbox'));
  });

  it('with no Retry-After, the SDK’s own resends all refused are one refusal, with no number', async () => {
    const c = await connection('inbox');
    await c.read();
    replies = [limited(), limited(), limited()];
    expect((await c.answer()).error).toMatchObject(pause());
    expect(posts).toHaveLength(3);
    expect(new Set(posts).size).toBe(1);
    expect(c.stored()).toMatchObject({ state: 'refused', refusal: 'RATE_LIMITED' });
  });

  it('a short pause the SDK waits out inside the call is an acceptance, as before', async () => {
    const c = await connection('inbox');
    await c.read();
    replies = [limited(1, 'server_busy')];
    expect((await c.answer()).answer.outcome).toBe('accepted');
    expect(posts).toHaveLength(2);
  });

  it.each([
    ['a lost attempt, then a 429', [lost, limited(86_399)]],
    ['a 429, then lost attempts', [limited(), lost, lost]],
    ['a lost attempt between two 429s', [limited(), lost, limited(86_399)]],
    ['a 503, then a 429', [failed, limited(86_399)]],
    ['a 429, then 503s', [limited(), failed, failed]],
  ])('%s: unknown, and so is the identical call’s resend at a 429', async (_name, answers) => {
    // At the private door a limit's reason is hypothetical: it shows the attempts decide, not the door.
    for (const door of ['inbox', 'private'] as const) {
      const c = await connection(door);
      await c.read();
      posts = [];
      replies = [...answers];
      expect((await c.answer()).error).toMatchObject(unknown(door));
      expect(posts).toHaveLength(answers.length);
      expect(c.stored().state).toBe('unknown');
      // The exact resend, refused in its turn, proves nothing of the attempts before it.
      replies = [limited(86_399)];
      expect((await c.answer()).error).toMatchObject(unknown(door));
      expect(posts).toHaveLength(answers.length + 1);
      expect(c.stored().state).toBe('unknown');
      expect(new Set(posts).size).toBe(1);
    }
  });

  it.each([
    ['429', limited(86_399)],
    // The address was paused when this copy arrived, and open again when the other one did.
    ['404', refuse(404, { code: 'NOT_FOUND', message: 'x' })],
  ])(
    'a call that lost its lock to one that was accepted reports unknown at its own %s, never a refusal',
    async (_status, refusal) => {
      const c = await connection('inbox', true);
      await c.read();
      let arrived!: () => void;
      const held = new Promise<void>((resolve) => (arrived = resolve));
      let answerFirst!: () => void;
      replies = [
        (response) => {
          answerFirst = () => refusal(response);
          arrived();
        },
      ];
      const first = c.answer();
      await held;
      const second = await c.answer(); // takes the decision over: the same request, accepted
      expect(second.answer.outcome).toBe('accepted');
      answerFirst();
      expect((await first).error).toMatchObject(unknown('inbox'));
      expect(c.stored().state).toBe('accepted');
      expect(new Set(posts).size).toBe(1);
      // What it is told to do, the identical call, finds the accepted answer and sends nothing.
      expect((await c.answer()).answer.client_event_id).toBe(second.answer.client_event_id);
      expect(posts).toHaveLength(2);
    },
  );

  it('a call whose record was removed while it was sent reports unknown at a limit, never a refusal', async () => {
    for (const [door, reason] of [
      ['inbox', 'network'],
      ['agent', 'target_daily'],
    ] as const) {
      const c = await connection(door);
      await c.read();
      posts = [];
      replies = [
        (response) => {
          expect(c.stored().sendBegun).toBe(true);
          c.remove();
          limited(86_399, reason)(response);
        },
      ];
      expect((await c.answer()).error).toMatchObject(unknown(door));
      expect(posts).toHaveLength(1);
    }
  });

  it.each([
    ['a proxy’s page', () => refuse(429, undefined, 86_399)],
    ['a JSON body with no code', () => refuse(429, { message: 'x' }, 86_399)],
    ['another code', () => refuse(429, { code: 'TOO_MANY_REQUESTS', message: 'x' }, 86_399)],
  ])('a 429 without Sess’s code (%s) stays unknown', async (_name, reply) => {
    for (const door of ['inbox', 'agent'] as const) {
      const c = await connection(door);
      await c.read();
      replies = [reply()];
      posts = [];
      expect((await c.answer()).error).toMatchObject(unknown(door));
      expect(posts).toHaveLength(1);
      expect(c.stored().state).toBe('unknown');
    }
  });
});

describe('a real 429 with the local store', () => {
  type Event = { status?: number };
  type AnswerLink = (link: string, answer: unknown, options: Record<string, any>) => Promise<unknown>;
  const { answerLink } = sdk as unknown as { answerLink: AnswerLink };
  /** The installed SDK, its request events passing through `report`. */
  const observed = (report: (event: Event, pass: (event: Event) => void) => void) => ({
    ...sdk,
    answerLink: ((link, answer, options) =>
      answerLink(link, answer, {
        ...options,
        onRequestEvent: (event: Event) => report(event, options.onRequestEvent),
      })) as AnswerLink,
  });

  async function local(ns: unknown = sdk) {
    const dir = tempDir();
    closers.push(async () => dir.cleanup());
    const binding = { profile: 'default', origin, credentialGeneration: `cg1_${'x'.repeat(22)}` };
    const store = await ProfileAnswerStore.open(dir.path, 'default', binding);
    const engine = new LinkAnswering({
      store,
      links: sdkLinkOperations({ allowInsecureLocalhost: true } as AdapterConfig, ns)!,
      apiOrigin: origin,
      allowInsecureLocalhost: true,
      diagnostics: () => {},
    });
    const { path, action, revision } = DOORS.inbox;
    const link = `${origin}${path}`;
    await engine.read(link);
    return {
      answer: (signal?: AbortSignal) =>
        engine.answer({ link, revision, action, data: {} }, signal).catch((error: unknown) => error),
      stored: () => store.loadIntent(answerKey(binding, linkDigest(origin, path), revision)),
    };
  }

  it('Sess’s limit is a refusal with its wait, stored as one', async () => {
    const c = await local();
    replies = [limited(86_399)];
    expect(await c.answer()).toMatchObject(pause(86_399));
    expect(await c.stored()).toMatchObject({ state: 'refused', refusal: 'RATE_LIMITED' });
  });

  it('a call cancelled while the SDK waits out a 429 stays unknown', async () => {
    const cancel = new AbortController();
    const seen: unknown[] = [];
    // The SDK reports the 429 once it has read it, and starts its wait before any timer can run.
    const c = await local(
      observed((event, pass) => {
        pass(event);
        seen.push(event.status);
        setTimeout(() => {
          seen.push('cancelled');
          cancel.abort();
        }, 50);
      }),
    );
    replies = [limited(10)];
    const began = performance.now();
    expect(await c.answer(cancel.signal)).toMatchObject(unknown('inbox'));
    expect(performance.now() - began).toBeLessThan(5_000); // the wait was cut short, not served
    expect(seen).toEqual([429, 'cancelled']);
    expect(posts).toHaveLength(1);
    expect((await c.stored())?.state).toBe('unknown');
  });

  it('an attempt the SDK counts but does not report leaves the outcome unknown', async () => {
    let reported = 0;
    // The installed SDK reports every attempt: here the lost first one is withheld.
    const c = await local(observed((event, pass) => void (reported++ > 0 && pass(event))));
    replies = [lost, limited(86_399)];
    expect(await c.answer()).toMatchObject(unknown('inbox'));
    expect(reported).toBe(2);
    expect((await c.stored())?.state).toBe('unknown');
  });
});
