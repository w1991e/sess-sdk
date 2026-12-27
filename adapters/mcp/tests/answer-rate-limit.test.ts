// A real HTTP 429 on an answer or a start, end to end: the hosted tools, the installed SDK and its own
// transport, and a local HTTP server as Sess. Nothing on the way is faked, because the package's fake
// links throw a refusal ready made, which the SDK does not do for a link's 429.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ANSWER_MESSAGES, ANSWER_SCOPE, CONNECTED_MESSAGES } from '../src/answer-words.js';
import type { AnswerIntentRecord } from '../src/answer-store.js';
import { MemoryAnswerBackend } from './answer-fakes.js';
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
const limited = (retryAfter?: number, reason = 'network') =>
  refuse(429, { code: 'RATE_LIMITED', reason, message: 'x', request_id: 'req_x' }, retryAfter);
const lost: Reply = (response) => void response.socket?.destroy();

let server: Server;
let origin: string;
/** The next POSTs' answers, in order. */
let replies: Reply[] = [];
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
  if (request.method === 'GET')
    return json(
      response,
      {
        version: 1,
        state: 'active',
        surface_revision: revision,
        interaction: {
          title: 'Synthetic',
          source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Synthetic.' }] },
          actions: [{ id: action, label: 'Go', intent: 'submit' }],
        },
        response_schema: { type: 'object', properties: {}, additionalProperties: false },
        ...(door === 'private' ? {} : { help: { what: 'w', start: 's' } }),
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
  posts = [];
});

/** A hosted connection that may answer links, over the installed SDK (no `createLinks`). */
async function connection(door: Door) {
  const backend = new MemoryAnswerBackend();
  const h = await startHttp({
    overrides: {
      apiOrigin: origin,
      allowInsecureLocalhost: true,
      authenticate: () => {
        const { sessCredential, ...rest } = PRINCIPALS[TOKEN]!;
        return { ...rest, scopes: [SCOPE, ANSWER_SCOPE], credential: () => sessCredential };
      },
      answerStore: (binding) => backend.view(binding),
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

describe('a real 429 on an answer or a start', () => {
  it.each(Object.keys(DOORS) as Door[])(
    'Sess’s RATE_LIMITED at the %s door is a refusal with its wait, stored as one; after a new read it is accepted',
    async (door) => {
      const c = await connection(door);
      await c.read();
      replies = [limited(86_399)];
      expect((await c.answer()).error).toMatchObject(pause(86_399));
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
    },
  );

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

  it('a lost first attempt then a 429 stays unknown: the lost one may have been accepted', async () => {
    const c = await connection('inbox');
    await c.read();
    replies = [lost, limited(86_399)];
    expect((await c.answer()).error).toMatchObject(unknown('inbox'));
    expect(posts).toHaveLength(2);
    expect(c.stored().state).toBe('unknown');
    // So does the identical call's exact resend, refused in its turn: it proves nothing of the first.
    replies = [limited(86_399)];
    expect((await c.answer()).error).toMatchObject(unknown('inbox'));
    expect(c.stored().state).toBe('unknown');
    expect(new Set(posts).size).toBe(1);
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
