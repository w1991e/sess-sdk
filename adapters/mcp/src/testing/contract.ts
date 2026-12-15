// The answer store's contract (src/answer-store.ts, AnswerStore), for any implementation: the
// local profile store, the test's hosted-style store, and the Sess runtime's hosted store. Run it
// with a harness that opens views for two authorities and a later generation of the first.
// Exported as @sess.si/mcp/testing, at this package's version; no runtime entry imports it.
import { createHash, randomBytes } from 'node:crypto';
import type { ExpectStatic, SuiteAPI, TestAPI } from 'vitest';
import {
  AnswerLockBusy,
  MAX_UNRESOLVED_ANSWERS,
  OWN_LINK_RETENTION_MS,
  answerKey,
  commitment,
  freshSecret,
  linkDigest,
  ownLinkDigest,
  ownLinkKey,
  requestDigest,
  type AnswerIntentRecord,
  type AnswerStore,
  type LinkReadRecord,
  type OwnLinkRecord,
  type OwnLinkReservation,
} from '../answer-store.js';
import { AdapterError } from '../errors.js';
import type { Binding } from '../store.js';
import { API_ORIGIN, TEST_ORIGIN } from './fakes.js';
import type { AnswerHarness } from './scenarios.js';

const NOW = '2026-12-14T12:00:00.000Z';

export function intentFor(
  binding: Binding,
  n: number,
  state: AnswerIntentRecord['state'] = 'pending',
): AnswerIntentRecord {
  const digest = linkDigest(TEST_ORIGIN, `/n/${String(n).padStart(22, 'a')}`);
  const secret = freshSecret();
  const request = { revision: 1, action_id: 'approve', data: { note: `n${n}` } };
  return {
    schema: 1,
    type: 'sess.answer-intent',
    key: answerKey(binding, digest, 1),
    binding,
    linkDigest: digest,
    revision: 1,
    secret,
    clientEventId: commitment(secret),
    request,
    requestDigest: requestDigest(request),
    questionDigest: `sha256:${'1'.repeat(64)}`,
    state,
    sendBegun: state !== 'pending',
    ...(state === 'accepted' ? { acceptedBy: 'acknowledgment' as const } : {}),
    ...(state === 'refused' ? { refusal: 'STALE_REVISION' as const } : {}),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function readFor(binding: Binding): LinkReadRecord {
  return {
    schema: 1,
    type: 'sess.answer-read',
    linkDigest: linkDigest(TEST_ORIGIN, `/n/${'r'.repeat(22)}`),
    binding,
    state: 'active',
    revision: 3,
    questionDigest: `sha256:${'2'.repeat(64)}`,
    actions: ['approve'],
    fields: { type: 'object' },
    readAt: NOW,
  };
}

/** An own-link mark for `binding` (the record the fakes and the contract use). */
export function ownFor(
  binding: Binding,
  digest: string,
  kind: OwnLinkRecord['kind'] = 'link',
  createdAt = new Date().toISOString(),
): OwnLinkRecord {
  return {
    schema: 1,
    type: 'sess.own-link',
    key: ownLinkKey(binding, digest),
    binding,
    linkDigest: digest,
    kind,
    createdAt,
  };
}

async function hidden(load: Promise<unknown>): Promise<boolean> {
  try {
    return (await load) === undefined;
  } catch (error) {
    return (
      error instanceof AdapterError &&
      (error.code === 'HANDLE_NOT_FOUND' || error.code === 'BINDING_MISMATCH')
    );
  }
}

/**
 * The caller's test API (vitest's `describe`, `it` and `expect`): the suites import no test runner,
 * so the package carries no test dependency.
 */
export interface TestApi {
  describe: SuiteAPI;
  it: TestAPI;
  expect: ExpectStatic;
}

export function answerStoreContract(
  label: string,
  makeHarness: () => Promise<AnswerHarness & { cleanup(): void }>,
  { describe, it, expect }: TestApi,
): void {
  describe(`answer store contract: ${label}`, () => {
    const withHarness = (fn: (h: AnswerHarness, a: AnswerStore) => Promise<void>) => async () => {
      const h = await makeHarness();
      try {
        await fn(h, await h.open(h.bindings.a));
      } finally {
        h.cleanup();
      }
    };

    it(
      'returns nothing for what was never saved, and what was saved after a reopen',
      withHarness(async (h, a) => {
        const intent = intentFor(h.bindings.a, 1);
        expect(await a.loadIntent(intent.key)).toBeUndefined();
        expect(await a.loadRead(readFor(h.bindings.a).linkDigest)).toBeUndefined();
        await a.saveIntent(intent);
        await a.saveRead(readFor(h.bindings.a));
        const again = await h.open(h.bindings.a);
        expect(await again.loadIntent(intent.key)).toEqual(intent);
        expect(await again.loadRead(readFor(h.bindings.a).linkDigest)).toEqual(readFor(h.bindings.a));
      }),
    );

    it(
      'takes a save context it may use and need not keep: the records load exactly as saved, with or without one, and one naming no known Session is still saved',
      withHarness(async (h, a) => {
        // A token hash no Session has (the link may be on another host, or its Session gone).
        const context = { tokenSha256: createHash('sha256').update(randomBytes(32)).digest('hex') };
        const intent = intentFor(h.bindings.a, 4);
        await a.saveIntent(intent, context);
        await a.saveRead(readFor(h.bindings.a), context);
        const updated = { ...intent, updatedAt: '2026-12-14T12:00:02.000Z' };
        await a.saveIntent(updated, context);
        const again = await h.open(h.bindings.a);
        expect(await again.loadIntent(intent.key)).toEqual(updated);
        expect(await again.loadRead(readFor(h.bindings.a).linkDigest)).toEqual(readFor(h.bindings.a));
        await again.saveIntent({ ...updated, updatedAt: '2026-12-14T12:00:03.000Z' }); // and without
        expect((await again.loadIntent(intent.key))?.updatedAt).toBe('2026-12-14T12:00:03.000Z');
        expect(await h.dump()).not.toContain(context.tokenSha256);
      }),
    );

    it(
      'takes a public link’s identity (an Ask’s token hash, an inbox’s address) the same way: records load exactly as saved, one naming no known Ask or inbox is still saved, and neither is kept',
      withHarness(async (h, a) => {
        const ask = {
          publicLink: {
            kind: 'ask' as const,
            tokenSha256: createHash('sha256').update(randomBytes(32)).digest('hex'),
          },
        };
        const address = {
          publicLink: { kind: 'address' as const, name: `nobody-${randomBytes(4).toString('hex')}` },
        };
        const start = { ...intentFor(h.bindings.a, 5), door: 'public' as const };
        const card: LinkReadRecord = { ...readFor(h.bindings.a), revision: 1, door: 'public' };
        await a.saveIntent(start, ask);
        await a.saveRead(card, address);
        const unknown = { ...start, state: 'unknown' as const, sendBegun: true, updatedAt: NOW };
        await a.saveIntent(unknown, ask);
        const again = await h.open(h.bindings.a);
        expect(await again.loadIntent(start.key)).toEqual(unknown);
        expect(await again.loadRead(card.linkDigest)).toEqual(card);
        const dump = await h.dump();
        expect(dump).not.toContain(ask.publicLink.tokenSha256);
        expect(dump).not.toContain(address.publicLink.name);
        expect(dump).not.toContain('publicLink');
      }),
    );

    it(
      'never returns another authority’s or an earlier generation’s record',
      withHarness(async (h, a) => {
        const intent = intentFor(h.bindings.a, 2);
        await a.saveIntent(intent);
        await a.saveRead(readFor(h.bindings.a));
        for (const other of [h.bindings.b, h.bindings.aLater]) {
          const view = await h.open(other);
          expect(await hidden(view.loadIntent(intent.key))).toBe(true);
          expect(await hidden(view.loadRead(readFor(h.bindings.a).linkDigest))).toBe(true);
          expect(answerKey(other, intent.linkDigest, 1)).not.toBe(intent.key);
        }
      }),
    );

    it(
      'refuses to save a record of another authority, or an inconsistent one',
      withHarness(async (h, a) => {
        await expect(a.saveIntent(intentFor(h.bindings.b, 3))).rejects.toBeInstanceOf(AdapterError);
        const bad = { ...intentFor(h.bindings.a, 4), clientEventId: commitment(freshSecret()) };
        await expect(a.saveIntent(bad)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        const unsent = { ...intentFor(h.bindings.a, 5, 'unknown'), sendBegun: false };
        await expect(a.saveIntent(unsent)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
      }),
    );

    it(
      'bounds unresolved intents and never counts resolved ones',
      withHarness(async (h, a) => {
        for (let i = 0; i < MAX_UNRESOLVED_ANSWERS - 1; i++)
          await a.saveIntent(intentFor(h.bindings.a, 100 + i, i % 2 ? 'pending' : 'unknown'));
        await a.saveIntent({ ...intentFor(h.bindings.a, 999, 'refused') }); // resolved: no place
        const last = intentFor(h.bindings.a, 998, 'accepted'); // accepted, no file returned yet
        await a.saveIntent(last);
        // Full: a new unresolved intent is refused and nothing is saved.
        const over = intentFor(h.bindings.a, 997);
        await expect(a.saveIntent(over)).rejects.toMatchObject({ code: 'STATE_STORE_FULL' });
        expect(await a.loadIntent(over.key)).toBeUndefined();
        // Updating one already counted needs no place.
        await a.saveIntent({ ...last, updatedAt: '2026-12-14T12:00:01.000Z' });
        // Another authority's capacity is its own.
        await (await h.open(h.bindings.b)).saveIntent(intentFor(h.bindings.b, 997));
      }),
    );

    it(
      'admits a new unresolved intent atomically: two different keys racing for the last place, one wins (#115-1)',
      withHarness(async (h, a) => {
        for (let i = 0; i < MAX_UNRESOLVED_ANSWERS - 1; i++)
          await a.saveIntent(intentFor(h.bindings.a, 200 + i, 'pending'));
        for (let round = 0; round < 3; round++) {
          // Two views, as two calls would hold them, for two different links.
          const [x, y] = [await h.open(h.bindings.a), await h.open(h.bindings.a)];
          const first = intentFor(h.bindings.a, 400 + round * 2);
          const second = intentFor(h.bindings.a, 401 + round * 2);
          const outcomes = await Promise.allSettled([x.saveIntent(first), y.saveIntent(second)]);
          const won = outcomes.filter((o) => o.status === 'fulfilled').length;
          expect(won, `round ${round}`).toBe(1);
          const lost = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
          expect(lost.reason).toMatchObject({ code: 'STATE_STORE_FULL' });
          const kept = [await a.loadIntent(first.key), await a.loadIntent(second.key)].filter(Boolean);
          expect(kept).toHaveLength(1);
          // Free the place again for the next round: the winner is refused, so resolved.
          await a.saveIntent({
            ...(kept[0] as AnswerIntentRecord),
            state: 'refused',
            refusal: 'STALE_REVISION',
          });
        }
      }),
    );

    it(
      'keeps an intent saved without its secret only when it is settled; it comes back without one',
      withHarness(async (h, a) => {
        const strip = (i: AnswerIntentRecord): AnswerIntentRecord => {
          const { secret: _secret, ...rest } = i;
          return rest;
        };
        const refused = strip(intentFor(h.bindings.a, 20, 'refused'));
        const saved = strip({
          ...intentFor(h.bindings.a, 21, 'accepted'),
          file: {
            sha256: `sha256:${'3'.repeat(64)}`,
            receipt: `sha256:${'4'.repeat(64)}`,
            path: '/x/f.json',
          },
          fileReturnedAt: NOW,
        });
        for (const settledOne of [refused, saved]) {
          await a.saveIntent(settledOne);
          const back = await (await h.open(h.bindings.a)).loadIntent(settledOne.key);
          expect(back).toEqual(settledOne);
          expect(back && 'secret' in back).toBe(false);
        }
        // Not settled: pending, unknown, accepted with its file pending, or returned to a host.
        const returned = {
          ...intentFor(h.bindings.a, 22, 'accepted'),
          file: { sha256: `sha256:${'3'.repeat(64)}`, receipt: `sha256:${'4'.repeat(64)}` },
          fileReturnedAt: NOW,
        };
        for (const open of [
          intentFor(h.bindings.a, 23),
          intentFor(h.bindings.a, 24, 'unknown'),
          intentFor(h.bindings.a, 25, 'accepted'),
          returned,
        ])
          await expect(a.saveIntent(strip(open))).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
      }),
    );

    it(
      'a public start settles only with its continuation: without one, an accepted start must keep its secret',
      withHarness(async (h, a) => {
        const file = {
          sha256: `sha256:${'3'.repeat(64)}`,
          receipt: `sha256:${'4'.repeat(64)}`,
          path: '/x/f.json',
        };
        const continuation = `${TEST_ORIGIN}/n/${'c'.repeat(22)}`;
        const start = (n: number, state: AnswerIntentRecord['state']) => ({
          ...intentFor(h.bindings.a, n, state),
          door: 'public' as const,
        });
        const bare = (i: AnswerIntentRecord): AnswerIntentRecord => {
          const { secret: _secret, ...rest } = i;
          return { ...rest, request: { revision: i.request.revision, action_id: i.request.action_id } };
        };
        // Settled: accepted with its file saved and its continuation; or refused (no exchange began).
        const kept = bare({ ...start(40, 'accepted'), file, fileReturnedAt: NOW, privateLink: continuation });
        const refused = bare(start(41, 'refused'));
        for (const one of [kept, refused]) {
          await a.saveIntent(one);
          expect(await (await h.open(h.bindings.a)).loadIntent(one.key)).toEqual(one);
        }
        // Accepted with its file saved but no continuation: neither the secret nor the continuation
        // would be left to reach the exchange, so it is refused; with its secret it is kept.
        const lost = { ...start(42, 'accepted'), file, fileReturnedAt: NOW };
        await expect(a.saveIntent(bare(lost))).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        const { secret: _s, ...noSecret } = lost;
        await expect(a.saveIntent(noSecret)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        await a.saveIntent(lost);
        expect((await a.loadIntent(lost.key))?.secret).toBe(lost.secret);
      }),
    );

    it(
      'keeps a settled intent without its answer’s data (its digest alone), and refuses that form for any other intent',
      withHarness(async (h, a) => {
        const minimal = (i: AnswerIntentRecord): AnswerIntentRecord => {
          const { secret: _secret, ...rest } = i;
          return { ...rest, request: { revision: i.request.revision, action_id: i.request.action_id } };
        };
        const file = {
          sha256: `sha256:${'3'.repeat(64)}`,
          receipt: `sha256:${'4'.repeat(64)}`,
          path: '/x/f.json',
        };
        const refused = minimal(intentFor(h.bindings.a, 30, 'refused'));
        const saved = minimal({ ...intentFor(h.bindings.a, 31, 'accepted'), file, fileReturnedAt: NOW });
        for (const settledOne of [refused, saved]) {
          await a.saveIntent(settledOne);
          const back = await (await h.open(h.bindings.a)).loadIntent(settledOne.key);
          expect(back).toEqual(settledOne);
          expect(back?.request.data).toBeUndefined();
        }
        expect(await h.dump()).not.toContain('"n30"');
        expect(await h.dump()).not.toContain('"n31"');
        // Not settled, or its secret still there: refused, nothing saved.
        const withSecret = { ...minimal(intentFor(h.bindings.a, 32, 'refused')), secret: freshSecret() };
        const open = [
          intentFor(h.bindings.a, 33),
          intentFor(h.bindings.a, 34, 'unknown'),
          intentFor(h.bindings.a, 35, 'accepted'),
        ].map(minimal);
        for (const bad of [{ ...withSecret, clientEventId: commitment(withSecret.secret!) }, ...open])
          await expect(a.saveIntent(bad)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
      }),
    );

    it(
      'runs one holder at a time per key; a waiter past its bound gets AnswerLockBusy and does not run',
      withHarness(async (_h, a) => {
        const order: string[] = [];
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        const first = a.withAnswerLock('sa_x', 1_000, async () => {
          order.push('first');
          await held;
          order.push('first done');
        });
        await new Promise((r) => setTimeout(r, 5));
        let ran = false;
        await expect(
          a.withAnswerLock('sa_x', 20, async () => {
            ran = true;
          }),
        ).rejects.toBeInstanceOf(AnswerLockBusy);
        expect(ran).toBe(false);
        const second = a.withAnswerLock('sa_x', 1_000, async () => {
          order.push('second');
        });
        const other = a.withAnswerLock('sa_y', 1_000, async () => {
          order.push('other key');
        });
        await other;
        release();
        await Promise.all([first, second]);
        expect(order).toEqual(['first', 'other key', 'first done', 'second']);
      }),
    );

    it(
      'remembers an own link for its authority alone, durably, by the digest of its path',
      withHarness(async (h, a) => {
        const digest = ownLinkDigest(`/n/${'c'.repeat(22)}`);
        expect(await a.hasOwnLink(digest)).toBe(false);
        await a.markOwnLink(ownFor(h.bindings.a, digest));
        expect(await a.hasOwnLink(digest)).toBe(true);
        expect(await (await h.open(h.bindings.a)).hasOwnLink(digest)).toBe(true); // after a reopen
        expect(await (await h.open(h.bindings.b)).hasOwnLink(digest)).toBe(false);
        expect(await (await h.open(h.bindings.aLater)).hasOwnLink(digest)).toBe(false);
        expect(await a.hasOwnLink(ownLinkDigest(`/n/${'d'.repeat(22)}`))).toBe(false);
        expect(await a.hasOwnLink('not a digest')).toBe(false);
        // A mark of another authority is never written through this view.
        await expect(a.markOwnLink(ownFor(h.bindings.b, digest))).rejects.toBeInstanceOf(AdapterError);
        // An inbox address is compared without letter case; a code exactly.
        expect(ownLinkDigest('/a/Chem-4B')).toBe(ownLinkDigest('/a/chem-4b'));
        expect(ownLinkDigest(`/n/${'C'.repeat(22)}`)).not.toBe(ownLinkDigest(`/n/${'c'.repeat(22)}`));
      }),
    );

    it(
      'refuses a new own link when full, and makes room only by marks that aged out',
      withHarness(async (h) => {
        const capped = await h.openCapped(h.bindings.a, 2);
        const old = new Date(Date.now() - OWN_LINK_RETENTION_MS - 60_000).toISOString();
        const codeOf = (p: Promise<unknown>) =>
          p.then(
            () => 'room',
            (e: unknown) => (e as AdapterError).code,
          );
        await capped.markOwnLink(ownFor(h.bindings.a, ownLinkDigest('/a/forever'), 'address', old));
        const place = await capped.reserveOwnLink();
        await capped.markOwnLink(ownFor(h.bindings.a, ownLinkDigest(`/n/${'e'.repeat(22)}`)), place);
        expect(await codeOf(capped.reserveOwnLink())).toBe('STATE_STORE_FULL');
        // A new mark without a reservation is admitted the same way; re-marking one needs no place.
        expect(
          await codeOf(capped.markOwnLink(ownFor(h.bindings.a, ownLinkDigest('/a/other'), 'address'))),
        ).toBe('STATE_STORE_FULL');
        expect(await capped.hasOwnLink(ownLinkDigest('/a/other'))).toBe(false);
        await capped.markOwnLink(ownFor(h.bindings.a, ownLinkDigest('/a/forever'), 'address'));
        // An address never ages; a link past the retention does, and frees its place.
        expect(await capped.hasOwnLink(ownLinkDigest('/a/forever'))).toBe(true);
        await capped.markOwnLink(ownFor(h.bindings.a, ownLinkDigest(`/n/${'e'.repeat(22)}`), 'link', old));
        expect(await capped.hasOwnLink(ownLinkDigest(`/n/${'e'.repeat(22)}`))).toBe(false);
        const again = await capped.reserveOwnLink();
        // A known refusal releases it; releasing twice is harmless.
        await capped.releaseOwnLink(again);
        await capped.releaseOwnLink(again);
        await capped.releaseOwnLink(await capped.reserveOwnLink());
      }),
    );

    it(
      'reserves an own link’s place atomically: two creates racing for the last place, one is refused before dispatch (#115-1)',
      withHarness(async (h) => {
        const capped = await h.openCapped(h.bindings.a, 3);
        await capped.markOwnLink(ownFor(h.bindings.a, ownLinkDigest(`/n/${'f'.repeat(22)}`)));
        await capped.markOwnLink(ownFor(h.bindings.a, ownLinkDigest('/a/kept'), 'address'));
        for (let round = 0; round < 3; round++) {
          const outcomes = await Promise.allSettled([capped.reserveOwnLink(), capped.reserveOwnLink()]);
          expect(
            outcomes.filter((o) => o.status === 'fulfilled'),
            `round ${round}`,
          ).toHaveLength(1);
          const lost = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
          expect(lost.reason).toMatchObject({ code: 'STATE_STORE_FULL' });
          const won = (
            outcomes.find((o) => o.status === 'fulfilled') as PromiseFulfilledResult<OwnLinkReservation>
          ).value;
          // The same race between a reservation and a mark with none: the last place is taken once.
          const mark = ownFor(h.bindings.a, ownLinkDigest(`/a/race-${round}`), 'address');
          await capped.releaseOwnLink(won);
          const mixed = await Promise.allSettled([capped.reserveOwnLink(), capped.markOwnLink(mark)]);
          expect(
            mixed.filter((o) => o.status === 'fulfilled'),
            `mixed ${round}`,
          ).toHaveLength(1);
          // Free the place for the next round.
          if (mixed[0]!.status === 'fulfilled') await capped.releaseOwnLink(mixed[0].value);
          else await capped.markOwnLink({ ...mark, kind: 'link', createdAt: new Date(0).toISOString() });
        }
      }),
    );

    it(
      'keeps a public start’s continuation exactly, for its authority alone, and refuses one that is not a private link',
      withHarness(async (h, a) => {
        const privateLink = `${API_ORIGIN}/n/${'P'.repeat(22)}`;
        const start: AnswerIntentRecord = {
          ...intentFor(h.bindings.a, 6, 'accepted'),
          door: 'public',
          privateLink,
          readAt: NOW,
        };
        await a.saveIntent(start);
        const card: LinkReadRecord = { ...readFor(h.bindings.a), revision: 1, door: 'public' };
        await a.saveRead(card);
        const again = await h.open(h.bindings.a);
        expect(await again.loadIntent(start.key)).toEqual(start);
        expect(await again.loadRead(card.linkDigest)).toEqual(card);
        for (const other of [h.bindings.b, h.bindings.aLater])
          expect(await hidden((await h.open(other)).loadIntent(start.key))).toBe(true);
        // A continuation is a private link on an accepted public start, and nothing else.
        for (const bad of [
          { ...start, privateLink: `${API_ORIGIN}/a/chem-4b` },
          { ...start, privateLink: `${API_ORIGIN}/n/${'P'.repeat(22)}/keep` },
          { ...start, door: undefined },
          { ...intentFor(h.bindings.a, 7, 'unknown'), door: 'public' as const, privateLink },
          { ...start, door: 'other' as unknown as 'public' },
        ])
          await expect(a.saveIntent(bad)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        await expect(a.saveRead({ ...card, door: 'x' as unknown as 'public' })).rejects.toMatchObject({
          code: 'STATE_STORE_ERROR',
        });
        // Unchanged by the refusals.
        expect(await a.loadIntent(start.key)).toEqual(start);
      }),
    );

    it(
      'releases the lock when its holder fails',
      withHarness(async (_h, a) => {
        await expect(
          a.withAnswerLock('sa_z', 100, async () => Promise.reject(new Error('stopped'))),
        ).rejects.toThrow('stopped');
        expect(await a.withAnswerLock('sa_z', 100, async () => 'free')).toBe('free');
      }),
    );
  });
}

export { API_ORIGIN };
