// The owner's path of a page that shows accepted answers, on bodies held to the contract's schemas.
// A write Sess took is a success on its first return, sent once; a write Sess refused is a failure.
import { describe, expect, it, vi } from 'vitest';
import { Sess, SessError, type InteractiveInteraction } from '../../src/index.js';
import { API_KEY, json } from '../fixtures/api.js';
import {
  accepted,
  CARD_EVENT,
  CARD_SESSION,
  cardPage,
  CARDS,
  conforms,
  created,
  ownerEvents,
  ownerSession,
  ownerSurface,
  REFUSED,
  refusal,
  RESPONSE_SCHEMA,
  storedPage,
} from '../fixtures/owner-answers-card.js';

const ETAG = '"revision-2"';
const identity = { ifMatch: '"revision-1"', idempotencyKey: 'synthetic-key-0001' };

function owner(...replies: Response[]) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const next = replies.shift();
    if (next === undefined) throw new Error('no more responses');
    return next;
  });
  return { sessions: new Sess({ apiKey: API_KEY, fetch: fetch as typeof globalThis.fetch }).sessions, fetch };
}
const failure = async (work: Promise<unknown>): Promise<SessError> => {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof SessError)) throw new Error('expected a SessError');
  return error;
};

describe.each(CARDS)('a page that shows $name', ({ sent, filled }) => {
  const interaction = cardPage(sent) as unknown as InteractiveInteraction;
  const page = storedPage(filled);

  it('the request the SDK sends is one the contract accepts, as the owner wrote it', async () => {
    const { sessions, fetch } = owner(json(created(), 201, { etag: '"revision-1"' }));
    await sessions.create({ interaction });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]!.body)) as unknown;
    expect(conforms('CreateSessionRequest', body)).toEqual({ interaction });
    expect(conforms('PatchSessionRequest', body)).toEqual({ interaction });
    // The request's component schema is open; the card itself is held to its own.
    conforms('SurfaceComponent', sent);
  });

  it('create, publish and complete are each a success on their first return, sent once', async () => {
    const completed = ownerSession(filled, { status: 'completed', revision: 2, responses: [accepted(2)] });
    const { sessions, fetch } = owner(
      json(created(), 201, { etag: '"revision-1"' }),
      json(ownerSession(filled, { revision: 2 }), 200, { etag: ETAG }),
      json(completed, 200, { etag: '"revision-3"' }),
    );
    const made = await sessions.create({ interaction });
    expect([made.data, made.meta.attempts]).toEqual([created(), 1]);
    const published = await sessions.publish(CARD_SESSION, { interaction }, identity);
    // The whole Session, its page as Sess filled it, and the ETag the next write needs.
    expect(published.data).toEqual(ownerSession(filled, { revision: 2 }));
    expect([published.meta.etag, published.meta.attempts]).toEqual([ETAG, 1]);
    const done = await sessions.complete(CARD_SESSION, { ...identity, ifMatch: ETAG });
    expect([done.data, done.meta.attempts]).toEqual([completed, 1]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('is read whole: the Session, its revision, its Events and the answer waited for', async () => {
    const answered = ownerSession(filled, { status: 'responded', responses: [accepted(1)] });
    const { sessions } = owner(
      json(answered, 200, { etag: ETAG }),
      json(ownerSurface(filled)),
      json(ownerEvents()),
      json(ownerSession(filled), 200, { etag: ETAG }),
      json(answered, 200, { etag: ETAG }),
    );
    expect((await sessions.retrieve(CARD_SESSION)).data).toEqual(answered);
    expect((await sessions.retrieveSurface(CARD_SESSION, 1)).data).toEqual({
      id: CARD_SESSION,
      revision: 1,
      interaction: page,
      response_schema: RESPONSE_SCHEMA,
    });
    expect((await sessions.listEvents(CARD_SESSION)).data).toEqual(ownerEvents());
    const waited = await sessions.waitForResponse(CARD_SESSION, { revision: 1, intervalMs: 1000 });
    expect(waited).toMatchObject({ response: { event_id: CARD_EVENT, data: { ok: 'Yes' } } });
  });

  it('its decision bundle holds the page as Sess filled it', async () => {
    const bundle = conforms('DecisionBundle', {
      type: 'sess.decision-bundle',
      version: 1,
      receipt: 'aaaa.bbbb.cccc',
      content: { surface: page, input: { ok: 'Yes' } },
      keys: {
        keys: [{ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), kid: 'k1', alg: 'EdDSA', use: 'sig' }],
      },
    });
    const { sessions } = owner(json(bundle));
    expect((await sessions.exportDecisionBundle(CARD_SESSION, CARD_EVENT)).data).toEqual(bundle);
  });

  it.each(REFUSED)('a page refused with %i %s, %s, was not made: a failure, sent once', async (...no) => {
    const [status, code, reason] = no;
    const { sessions, fetch } = owner(
      json(refusal(code, reason), status),
      json(refusal(code, reason), status),
    );
    for (const work of [
      () => sessions.create({ interaction }),
      () => sessions.publish(CARD_SESSION, { interaction }, identity),
    ])
      expect(await failure(work())).toMatchObject({ kind: 'api', status, code, reason, outcome: 'rejected' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('a write Sess could not check is never a success: the create is not sent again, the publish is, under its one key', async () => {
    const busy = () => json(refusal('SERVICE_UNAVAILABLE', 'not_checked'), 503);
    const { sessions, fetch } = owner(
      busy(),
      busy(),
      json(ownerSession(filled, { revision: 2 }), 200, { etag: ETAG }),
    );
    expect(await failure(sessions.create({ interaction }))).toMatchObject({
      kind: 'unknown_outcome',
      code: 'SERVICE_UNAVAILABLE',
      reason: 'not_checked',
    });
    const published = await sessions.publish(CARD_SESSION, { interaction }, identity);
    expect([published.data.revision, published.meta.attempts]).toEqual([2, 2]);
    const keys = fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('idempotency-key'));
    expect(keys).toEqual([null, identity.idempotencyKey, identity.idempotencyKey]);
  });
});
