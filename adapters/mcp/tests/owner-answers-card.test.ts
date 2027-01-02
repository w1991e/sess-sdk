// The owner's tools on a page that shows accepted answers, over the repository root's SDK source: what
// that SDK reads of Sess's replies is what a tool reports. Every page Sess returns here is held to the
// contract, and is not the page sent: Sess fills the card. A tool's own arguments cannot carry a card,
// so a page with one is given to the adapter directly, or published by another client of the owner.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterConfig } from '../src/config.js';
import { AdapterError } from '../src/errors.js';
import { SessMcpAdapter, type SessClient } from '../src/operations.js';
import { createSessMcpServer } from '../src/server.js';
import type { JsonObject } from '../src/validate.js';
import { ANSWER_1, API_KEY, FakeSess, ORIGIN, ROUND_1, env, tempDir } from './helpers.js';

// The whole connector on that source, its errors included, in place of the SDK version installed here.
vi.mock('@sess.si/sdk', async () => {
  const source = fileURLToPath(new URL('../../../src/index.ts', import.meta.url));
  return (await import(/* @vite-ignore */ source)) as object;
});

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
// Computed paths: these modules are outside this package and are not part of its type check.
const at = (path: string) => join(root, path);
interface Fixtures {
  CARDS: readonly { name: string; sent: JsonObject; filled: JsonObject }[];
  TIMING: JsonObject;
  REFUSED: readonly [status: number, code: string, reason: string][];
  conforms<T>(schema: string, body: T): T;
  cardPage(card: JsonObject, more?: JsonObject): JsonObject;
  refusal(code: string, reason: string): JsonObject;
}
type Sdk = {
  Sess: new (options: object) => SessClient & {
    sessions: {
      publish(id: string, body: object, identity: object): Promise<{ data: { revision: number } }>;
    };
  };
};
const fixtures = (await import(/* @vite-ignore */ at('tests/fixtures/owner-answers-card.ts'))) as Fixtures;
const { Sess } = (await import(/* @vite-ignore */ at('src/index.ts'))) as Sdk;
const { CARDS, TIMING, REFUSED, conforms, cardPage, refusal } = fixtures;

/** The fake Sess, filling every card as Sess does, its Sessions whole as the contract has them. */
class CardSess extends FakeSess {
  /** Answers the next publish with this, applying nothing. */
  refuse: { status: number; body: JsonObject } | undefined;
  /** Adds this to the next Session a write returns: what a later Sess may say there. */
  later: JsonObject | undefined;

  serve = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (this.refuse && init.method === 'PATCH') {
      const { status, body } = this.refuse;
      this.refuse = undefined;
      this.calls.push({ method: 'PATCH', path: '' });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }
    let sent = init;
    if (typeof init.body === 'string') {
      const body = JSON.parse(init.body) as { interaction?: { source: { components: JsonObject[] } } };
      const source = body.interaction?.source;
      if (source)
        source.components = source.components.map(
          (c) => CARDS.find((card) => JSON.stringify(card.sent) === JSON.stringify(c))?.filled ?? c,
        );
      sent = { ...init, body: JSON.stringify(body) };
    }
    const reply = await this.fetch(input, sent);
    if (!reply.ok) return reply;
    const body = (await reply.json()) as JsonObject;
    if (body.interaction === undefined || body.responses === undefined) return Response.json(body, reply);
    const whole = conforms('InteractiveSessionResponse', { ...body, ...TIMING });
    const more = init.method === 'PATCH' || init.method === 'POST' ? this.later : undefined;
    if (more) this.later = undefined;
    return Response.json({ ...whole, ...more }, reply);
  };
}

const sdk = (sess: CardSess, config: Pick<AdapterConfig, 'apiKey' | 'origin'>) =>
  new Sess({ apiKey: config.apiKey, baseUrl: config.origin, fetch: sess.serve, maxRetries: 0 });

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());
const adapterOver = (sess: CardSess) =>
  new SessMcpAdapter({
    env: env(dir.path),
    diagnostics: () => {},
    createClient: (config) => sdk(sess, config),
  });
const record = (handle: string) =>
  JSON.parse(
    readFileSync(join(dir.path, 'profiles', 'default', 'handles', `${handle}.json`), 'utf8'),
  ) as JsonObject;
const sentTo = (sess: CardSess, method: string, end = '') =>
  sess.calls.filter((c) => c.method === method && c.path.endsWith(end)).length;
const failure = async (work: Promise<unknown>): Promise<AdapterError> => {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof AdapterError)) throw new Error('expected an AdapterError');
  return error;
};
const page = (card: JsonObject) => ({
  ...cardPage(card),
  source: {
    kind: 'sess_surface',
    components: [card, ...(ROUND_1.source as { components: JsonObject[] }).components],
  },
  actions: ROUND_1.actions as JsonObject[],
});

describe.each(CARDS)('the owner’s tools on a page that shows $name', ({ sent, filled }) => {
  /** One exchange, its first page with the card, answered with a genuinely signed receipt and read. */
  async function answered(sess: CardSess) {
    const adapter = adapterOver(sess);
    const { interaction } = await adapter.request({ interaction: page(sent) } as never);
    expect(interaction.state).toBe('waiting');
    const eventId = sess.answerSigned(ANSWER_1.data);
    const read = await adapter.response({ handle: interaction.handle, revision: 1, waitMs: 0 });
    // The receipt binds the page as Sess filled it, so the check passes on the filled page only.
    expect(read.interaction).toMatchObject({ state: 'answered', response: { eventId, verified: true } });
    return { adapter, handle: interaction.handle, eventId };
  }

  it('create, read, publish and complete each succeed on their first return, each sent once', async () => {
    const sess = new CardSess();
    const { adapter, handle, eventId } = await answered(sess);
    const published = await adapter.publish({
      handle,
      expectedRevision: 1,
      responseEventId: eventId,
      interaction: page(sent),
    });
    expect(published.interaction).toMatchObject({ state: 'waiting', revision: 2 });
    expect(sess.surfaces.get(2)).toMatchObject({ source: { components: { 0: filled } } });
    const second = sess.answerSigned(ANSWER_1.data);
    const read = await adapter.response({ handle, revision: 2, waitMs: 0 });
    expect(read.interaction).toMatchObject({ state: 'answered', response: { eventId: second } });
    const done = await adapter.complete({ handle, expectedRevision: 2, responseEventId: second });
    expect(done.interaction).toMatchObject({ state: 'completed', response: { eventId: second } });
    expect(done.interaction).toHaveProperty('question.revision', 2);
    expect([
      sentTo(sess, 'POST', '/v1/sessions'),
      sentTo(sess, 'PATCH'),
      sentTo(sess, 'POST', '/complete'),
    ]).toEqual([1, 1, 1]);
    // Read again once completed.
    const again = await adapter.response({ handle, revision: 2, waitMs: 0 });
    expect(again.interaction).toMatchObject({ state: 'completed', response: { eventId: second } });
  });

  it('a publish Sess took is a success though the page in its reply cannot be read', async () => {
    const sess = new CardSess();
    const { adapter, handle, eventId } = await answered(sess);
    sess.later = { interaction: { mode: 'interactive', source: { kind: 'later' } } };
    const { interaction } = await adapter.publish({
      handle,
      expectedRevision: 1,
      responseEventId: eventId,
      interaction: page(sent),
    });
    expect(interaction).toMatchObject({ state: 'waiting', revision: 2 });
    expect([sentTo(sess, 'PATCH'), record(handle).state, record(handle).etag]).toEqual([
      1,
      'waiting',
      sess.etag(),
    ]);
  });

  it.each(REFUSED)(
    'a publish refused with %i %s, %s, is a failure and leaves the page as it was',
    async (...no) => {
      const [status, code, reason] = no;
      const sess = new CardSess();
      const { adapter, handle, eventId } = await answered(sess);
      sess.refuse = { status, body: refusal(code, reason) };
      const error = await failure(
        adapter.publish({ handle, expectedRevision: 1, responseEventId: eventId, interaction: page(sent) }),
      );
      expect(error).toMatchObject({ code: 'MUTATION_REJECTED', retryable: false });
      expect(error.message).toContain(code);
      expect([sess.session!.revision, sentTo(sess, 'PATCH'), record(handle).state]).toEqual([
        1,
        1,
        'blocked',
      ]);
    },
  );

  it('a publish Sess could not check is not a success; the same call then settles it once', async () => {
    const sess = new CardSess();
    const { adapter, handle, eventId } = await answered(sess);
    sess.refuse = { status: 503, body: refusal('SERVICE_UNAVAILABLE', 'not_checked') };
    const args = { handle, expectedRevision: 1, responseEventId: eventId, interaction: page(sent) };
    expect(await failure(adapter.publish(args))).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: true });
    expect(record(handle).state).toBe('publish_pending');
    expect((await adapter.publish(args)).interaction).toMatchObject({ state: 'waiting', revision: 2 });
    expect(sess.session!.revision).toBe(2);
  });

  it('through the tools: neither writes a card, and one another client published is read as a newer page', async () => {
    const sess = new CardSess();
    const created = createSessMcpServer({ env: env(dir.path), createClient: (config) => sdk(sess, config) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await created.connect(serverSide);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientSide);
    const call = async (name: string, args: object) => {
      const result = await client.callTool({ name, arguments: { ...args } });
      return { failed: result.isError === true, said: JSON.stringify(result) };
    };

    const refused = await call('sess_request', { interaction: page(sent) });
    expect([refused.failed, sess.calls]).toEqual([true, []]);
    expect(refused.said).toContain('INVALID_ARGUMENTS');

    const asked = await client.callTool({ name: 'sess_request', arguments: { interaction: ROUND_1 } });
    const { handle } = (asked.structuredContent as { interaction: { handle: string } }).interaction;
    const eventId = sess.answerSigned(ANSWER_1.data);
    expect((await call('sess_response', { handle, revision: 1 })).said).toContain('"state":"answered"');
    const publish = { handle, expected_revision: 1, response_event_id: eventId, interaction: page(sent) };
    expect((await call('sess_publish', publish)).said).toContain('INVALID_ARGUMENTS');
    expect(sentTo(sess, 'PATCH')).toBe(0);

    // The same owner, from another client: the page now has a card, and no answer to it yet.
    const other = await sdk(sess, { apiKey: API_KEY, origin: ORIGIN }).sessions.publish(
      sess.session!.id as string,
      { interaction: page(sent) },
      { ifMatch: sess.etag() },
    );
    expect(other.data.revision).toBe(2);
    const read = await call('sess_response', { handle, revision: 1 });
    // Said as it is, never as Sess being unreachable, and the earlier answer is not released as current.
    expect(read.said).not.toContain('SESS_UNAVAILABLE');
    expect(read.said).not.toContain(eventId);
    expect(record(handle).blockedReason).toBe('UNEXPECTED_PROGRESS');
    await client.close();
  });
});
