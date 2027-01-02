// A page that shows accepted answers comes back from Sess with its `answers` component filled in.
// Every owner call that returns the page reads it, so a write that took effect is a success on its
// first return, never reported as a failure or sent again.
import { describe, expect, it, vi } from 'vitest';
import {
  isInteractiveSession,
  isUnknownComponent,
  Sess,
  SessError,
  type InteractiveInteraction,
} from '../../src/index.js';
import {
  API_KEY,
  creation,
  INTERACTION,
  json,
  RESPONSE,
  session,
  SESSION_ID,
  EVENT_ID,
} from '../fixtures/api.js';

const receipt_digest = `sha256:${'a'.repeat(64)}`;
const FROM_EVENT = { type: 'answers', source_kind: 'event', answers: [{ receipt_digest }] };
const FROM_ASK = {
  type: 'answers',
  source_kind: 'ask',
  respondents: { max: 3, started: 3, answered: 1 },
  answers: [{ receipt_digest }, { gap: 'pending' }, { gap: 'this_exchange' }],
};
const { respondents, ...UNCOUNTED } = FROM_ASK;
const authored = (of: { event_id: string } | { ask_id: string }): InteractiveInteraction => ({
  ...INTERACTION,
  source: {
    kind: 'sess_surface',
    components: [{ type: 'answers', of }, ...INTERACTION.source.components],
  },
  answers_shown_to: 'group',
});
const stored = (card: unknown, extra: Record<string, unknown> = {}) => ({
  ...INTERACTION,
  response_policy: 'first',
  answers_shown_to: 'group',
  source: { kind: 'sess_surface', components: [card, ...INTERACTION.source.components] },
  ...extra,
});
const page = (card: unknown, over: Record<string, unknown> = {}) =>
  session({ interaction: stored(card), ...over } as never);

function owner(...replies: Response[]) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const next = replies.shift();
    if (next === undefined) throw new Error('no more responses');
    return next;
  });
  return { sess: new Sess({ apiKey: API_KEY, fetch: fetch as typeof globalThis.fetch }), fetch };
}
const identity = { ifMatch: '"revision-1"', idempotencyKey: 'synthetic-key-0001' };
const etag = { etag: '"revision-2"' };

describe('a write whose response carries an answers component', () => {
  it('publish succeeds on its first return, with the page as Sess filled it', async () => {
    for (const card of [FROM_EVENT, FROM_ASK]) {
      const { sess, fetch } = owner(json(page(card, { revision: 2 }), 200, etag));
      const interaction = authored({ event_id: EVENT_ID });
      const result = await sess.sessions.publish(SESSION_ID, { interaction }, identity);
      expect(result.data.revision).toBe(2);
      expect(result.data).toHaveProperty('interaction', stored(card));
      expect(result.meta.attempts).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      // Sent as the caller wrote it.
      expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body))).toEqual({ interaction });
    }
  });

  it('create succeeds on its first return, and the Session it made is then read', async () => {
    const { sess, fetch } = owner(creation(), json(page(FROM_ASK), 200, { etag: '"revision-1"' }));
    const interaction = authored({ ask_id: `ask_${'0'.repeat(26)}` });
    const made = await sess.sessions.create({ interaction });
    expect(made.data.id).toBe(SESSION_ID);
    expect(made.meta.attempts).toBe(1);
    expect((await sess.sessions.retrieve(made.data.id)).data.interaction).toEqual(stored(FROM_ASK));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('complete succeeds on its first return', async () => {
    const { sess, fetch } = owner(json(page(FROM_EVENT, { status: 'completed' }), 200, etag));
    const result = await sess.sessions.complete(SESSION_ID, identity);
    expect(result.data.status).toBe('completed');
    expect(result.meta.attempts).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('one with a component of a later type is a whole Session, that component carried as sent', async () => {
    const chart = { type: 'chart', points: [1, 2] };
    const { sess } = owner(json(page(chart, { revision: 2 }), 200, etag));
    const { data } = await sess.sessions.publish(
      SESSION_ID,
      { interaction: authored({ event_id: EVENT_ID }) },
      identity,
    );
    expect(isInteractiveSession(data) && data.interaction).toEqual(stored(chart));
  });

  it.each<[string, Record<string, unknown>]>([
    ['the page', { interaction: { mode: 'interactive', source: { kind: 'later' } } }],
    ['the page, which is missing', { interaction: undefined }],
    ['a card', { interaction: stored({ ...FROM_EVENT, answers: [{ receipt_digest: 'x' }] }) }],
    ['a group card with no count', { interaction: stored(UNCOUNTED) }],
    ['a group card counted as `places`', { interaction: stored({ ...UNCOUNTED, places: respondents }) }],
    ['its answers', { responses: [{ later: 1 }] }],
    ['its response schema', { response_schema: 'later' }],
  ])('where %s cannot be read, the write is acknowledged and never called a Session', async (_what, odd) => {
    const { sess, fetch } = owner(
      json(session({ ...odd, revision: 2 } as never), 200, etag),
      json(session({ ...odd, status: 'completed' } as never), 200, etag),
    );
    const interaction = authored({ event_id: EVENT_ID });
    const published = await sess.sessions.publish(SESSION_ID, { interaction }, identity);
    // What the write left, its ETag for the next one, and nothing that was not understood.
    expect(published.data).toEqual({ id: SESSION_ID, revision: 2, status: 'active', unreadable: true });
    expect([published.meta.etag, published.meta.attempts]).toEqual(['"revision-2"', 1]);
    const completed = await sess.sessions.complete(SESSION_ID, identity);
    expect(completed.data).toEqual({ id: SESSION_ID, revision: 1, status: 'completed', unreadable: true });
    for (const { data } of [published, completed]) expect(isInteractiveSession(data)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['another Session', { id: `ses_${'9'.repeat(26)}` }],
    ['another state', { status: 'responded' }],
    ['no revision', { revision: undefined }],
  ])(
    'a body that names %s acknowledges nothing: the outcome is unknown, never a success',
    async (_what, over) => {
      const { sess, fetch } = owner(json(session(over as never), 200, etag));
      const interaction = authored({ event_id: EVENT_ID });
      const failed = await sess.sessions
        .publish(SESSION_ID, { interaction }, identity)
        .catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(SessError);
      expect((failed as SessError).outcome).toBe('unknown');
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
});

describe('a read of a page with an answers component', () => {
  it('a Surface and a wait return it', async () => {
    const surface = {
      id: SESSION_ID,
      revision: 1,
      interaction: stored(FROM_EVENT),
      response_schema: session().response_schema,
    };
    const { sess } = owner(
      json(surface),
      json(page(FROM_ASK, { status: 'responded', responses: [RESPONSE] }), 200, { etag: '"revision-1"' }),
    );
    expect((await sess.sessions.retrieveSurface(SESSION_ID, 1)).data.interaction).toEqual(stored(FROM_EVENT));
    const answer = await sess.sessions.waitForResponse(SESSION_ID, { revision: 1, timeoutMs: 1000 });
    expect(answer).toMatchObject({ response: { event_id: EVENT_ID } });
  });

  it.each([
    ['an unknown source', { ...FROM_EVENT, source_kind: 'inbox' }],
    ['an unknown gap', { ...FROM_ASK, answers: [{ gap: 'late' }] }],
    ['a member of a later version', { ...FROM_EVENT, later: 1 }],
  ])('carries one with %s as Sess stored it, and an audience it does not know', async (_why, card) => {
    const interaction = stored(card, { answers_shown_to: 'everyone' });
    const { sess } = owner(json(session({ interaction } as never), 200, etag));
    expect((await sess.sessions.retrieve(SESSION_ID)).data.interaction).toEqual(interaction);
  });

  it('carries a component of a type it does not know, and says that it is one', async () => {
    const chart = { type: 'chart', points: [1, 2] };
    const surface = {
      id: SESSION_ID,
      revision: 1,
      interaction: stored(chart),
      response_schema: session().response_schema,
    };
    const { sess } = owner(json(page(chart), 200, etag), json(surface));
    const { data } = await sess.sessions.retrieve(SESSION_ID);
    expect(data.interaction).toEqual(stored(chart));
    if (!isInteractiveSession(data) || data.interaction.source.kind !== 'sess_surface') throw new Error();
    expect(data.interaction.source.components.map(isUnknownComponent)).toEqual(
      stored(chart).source.components.map((_component, i) => i === 0),
    );
    expect((await sess.sessions.retrieveSurface(SESSION_ID, 1)).data.interaction).toEqual(stored(chart));
  });

  it.each<[string, unknown]>([
    ['a component that says no type', { points: [1, 2] }],
    ['a group card with no count', UNCOUNTED],
    ['a group card counted as `places`', { ...UNCOUNTED, places: respondents }],
    ['a group card whose count is short', { ...UNCOUNTED, respondents: { max: 3, started: 3 } }],
  ])('refuses %s', async (_what, card) => {
    const surface = {
      id: SESSION_ID,
      revision: 1,
      interaction: stored(card),
      response_schema: session().response_schema,
    };
    const { sess } = owner(json(page(card), 200, etag), json(surface));
    for (const read of [sess.sessions.retrieve(SESSION_ID), sess.sessions.retrieveSurface(SESSION_ID, 1)]) {
      const failed = await read.catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(SessError);
      expect((failed as SessError).code).toBe('INVALID_RESPONSE');
    }
  });
});
