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
  observeRead,
  occurrenceDigest,
  requestDigest,
  submissionOccurrence,
  type AnswerIntentRecord,
  type AnswerSaveContext,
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

/** The `readAt` of the read a seeded intent is made on (before NOW). */
const READ_AT = '2026-12-14T11:00:00.000Z';

/** The active read an intent is made on (its link, its revision, at `readAt`). */
export function readOf(intent: AnswerIntentRecord, readAt = intent.readAt ?? READ_AT): LinkReadRecord {
  return {
    schema: 1,
    type: 'sess.answer-read',
    linkDigest: intent.linkDigest,
    binding: intent.binding,
    state: 'active',
    revision: intent.revision,
    questionDigest: intent.questionDigest,
    actions: [intent.request.action_id],
    fields: { type: 'object' },
    readAt,
    ...(intent.door ? { door: intent.door } : {}),
  };
}

/** `intent` as a new decision made on its read: pending, nothing sent, with the read's `readAt`. */
export function claimable(intent: AnswerIntentRecord, readAt = intent.readAt ?? READ_AT): AnswerIntentRecord {
  const { acceptedBy: _a, refusal: _r, file: _f, fileReturnedAt: _t, privateLink: _p, ...rest } = intent;
  return { ...rest, state: 'pending', sendBegun: false, readAt };
}

/**
 * Puts `final` in the store the only way an intent gets there: a read saved for
 * its link, the claim of the new decision on that read, then one fenced update to `final` (unless
 * `final` is the claimed record itself). `full` is the same decision with its secret and data, for
 * a `final` saved without them (settled).
 */
export async function seedIntent(
  store: AnswerStore,
  final: AnswerIntentRecord,
  full: AnswerIntentRecord = final,
  context?: AnswerSaveContext,
): Promise<void> {
  const readAt = final.readAt ?? READ_AT;
  const claimed = {
    ...claimable(full, readAt),
    updatedAt: new Date(Date.parse(final.updatedAt) - 1).toISOString(),
  };
  const read = readOf(full, readAt);
  await store.saveRead(read, context, observeRead(await store.loadRead(read.linkDigest)));
  const decided = await store.claimIntent(claimed, context);
  if (decided.clientEventId !== claimed.clientEventId) throw new Error('seed: another decision at its key');
  await store.updateIntent(final, claimed.updatedAt, context);
}

/**
 * A connected agent's start: its address, the start action with empty data at the
 * card's revision (3, past 1 on purpose), public, a new decision made on its read at `readAt`.
 */
export function agentFor(binding: Binding, readAt = READ_AT): AnswerIntentRecord {
  const digest = linkDigest(TEST_ORIGIN, '/a/agent-7c');
  const secret = freshSecret();
  const request = { revision: 3, action_id: 'start', data: {} };
  return {
    schema: 1,
    type: 'sess.answer-intent',
    key: answerKey(binding, digest, 3),
    binding,
    linkDigest: digest,
    revision: 3,
    secret,
    clientEventId: commitment(secret),
    request,
    requestDigest: requestDigest(request),
    questionDigest: `sha256:${'3'.repeat(64)}`,
    state: 'pending',
    sendBegun: false,
    door: 'public',
    agent: true,
    readAt,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** `intent` one millisecond (or `ms`) later: the next version an update writes. */
export function later(intent: AnswerIntentRecord, ms = 1): string {
  return new Date(Date.parse(intent.updatedAt) + ms).toISOString();
}

async function errorName(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'none';
  } catch (error) {
    return error instanceof AdapterError ? error.code : (error as Error).name;
  }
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
        await seedIntent(a, intent);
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
        await seedIntent(a, intent, intent, context);
        await a.saveRead(readFor(h.bindings.a), context);
        const updated = { ...intent, updatedAt: '2026-12-14T12:00:02.000Z' };
        await a.updateIntent(updated, intent.updatedAt, context);
        const again = await h.open(h.bindings.a);
        expect(await again.loadIntent(intent.key)).toEqual(updated);
        expect(await again.loadRead(readFor(h.bindings.a).linkDigest)).toEqual(readFor(h.bindings.a));
        // and without
        await again.updateIntent({ ...updated, updatedAt: '2026-12-14T12:00:03.000Z' }, updated.updatedAt);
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
        await seedIntent(a, start, start, ask);
        await a.saveRead(card, address);
        // Changed expectation (fenced updates): an update is later than the version it replaces.
        const unknown = { ...start, state: 'unknown' as const, sendBegun: true, updatedAt: later(start) };
        await a.updateIntent(unknown, start.updatedAt, ask);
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
        await seedIntent(a, intent);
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
        const theirs = intentFor(h.bindings.b, 3);
        await expect(a.claimIntent(claimable(theirs))).rejects.toBeInstanceOf(AdapterError);
        await expect(a.updateIntent(theirs, NOW)).rejects.toBeInstanceOf(AdapterError);
        const bad = { ...intentFor(h.bindings.a, 4), clientEventId: commitment(freshSecret()) };
        await expect(a.claimIntent(claimable(bad))).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        await expect(a.updateIntent(bad, NOW)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        const unsent = { ...intentFor(h.bindings.a, 5, 'unknown'), sendBegun: false };
        await expect(a.updateIntent(unsent, NOW)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        // A claim is a new decision only: pending, nothing sent, made on a read.
        const mine = intentFor(h.bindings.a, 6);
        await a.saveRead(readOf(mine));
        for (const notNew of [
          { ...claimable(mine), sendBegun: true },
          { ...claimable(mine), state: 'unknown' as const, sendBegun: true },
          { ...mine }, // no readAt: made on no read
        ])
          await expect(a.claimIntent(notNew)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        expect(await a.loadIntent(mine.key)).toBeUndefined();
        expect((await a.loadRead(mine.linkDigest))?.consumed).toBeUndefined();
      }),
    );

    it(
      'bounds unresolved intents and never counts resolved ones',
      withHarness(async (h, a) => {
        for (let i = 0; i < MAX_UNRESOLVED_ANSWERS - 1; i++)
          await seedIntent(a, intentFor(h.bindings.a, 100 + i, i % 2 ? 'pending' : 'unknown'));
        await seedIntent(a, { ...intentFor(h.bindings.a, 999, 'refused') }); // resolved: no place
        const last = intentFor(h.bindings.a, 998, 'accepted'); // accepted, no file returned yet
        await seedIntent(a, last);
        // Full: a new unresolved intent is refused and nothing is saved, nor its read consumed
        // (the claim is whole or not at all).
        const over = intentFor(h.bindings.a, 997);
        await a.saveRead(readOf(over));
        await expect(a.claimIntent(claimable(over))).rejects.toMatchObject({ code: 'STATE_STORE_FULL' });
        expect(await a.loadIntent(over.key)).toBeUndefined();
        expect((await a.loadRead(over.linkDigest))?.consumed).toBeUndefined();
        // Updating one already counted needs no place.
        await a.updateIntent({ ...last, updatedAt: '2026-12-14T12:00:01.000Z' }, last.updatedAt);
        // Another authority's capacity is its own.
        await seedIntent(await h.open(h.bindings.b), intentFor(h.bindings.b, 997));
        // Once a place is free, the same read still admits the claim refused above.
        const { acceptedBy: _by, ...unaccepted } = last;
        await a.updateIntent(
          {
            ...unaccepted,
            state: 'refused',
            refusal: 'STALE_REVISION',
            updatedAt: '2026-12-14T12:00:02.000Z',
          },
          '2026-12-14T12:00:01.000Z',
        );
        expect((await a.claimIntent(claimable(over))).clientEventId).toBe(over.clientEventId);
      }),
    );

    it(
      'admits a new unresolved intent atomically: two different keys racing for the last place, one wins (#115-1)',
      withHarness(async (h, a) => {
        for (let i = 0; i < MAX_UNRESOLVED_ANSWERS - 1; i++)
          await seedIntent(a, intentFor(h.bindings.a, 200 + i, 'pending'));
        for (let round = 0; round < 3; round++) {
          // Two views, as two calls would hold them, for two different links.
          const [x, y] = [await h.open(h.bindings.a), await h.open(h.bindings.a)];
          const first = claimable(intentFor(h.bindings.a, 400 + round * 2));
          const second = claimable(intentFor(h.bindings.a, 401 + round * 2));
          await a.saveRead(readOf(first));
          await a.saveRead(readOf(second));
          const outcomes = await Promise.allSettled([x.claimIntent(first), y.claimIntent(second)]);
          const won = outcomes.filter((o) => o.status === 'fulfilled').length;
          expect(won, `round ${round}`).toBe(1);
          const lost = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
          expect(lost.reason).toMatchObject({ code: 'STATE_STORE_FULL' });
          const kept = [await a.loadIntent(first.key), await a.loadIntent(second.key)].filter(Boolean);
          expect(kept).toHaveLength(1);
          // Free the place again for the next round: the winner is refused, so resolved.
          const winner = kept[0] as AnswerIntentRecord;
          await a.updateIntent(
            { ...winner, state: 'refused', refusal: 'STALE_REVISION', updatedAt: later(winner) },
            winner.updatedAt,
          );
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
        const refusedFull = intentFor(h.bindings.a, 20, 'refused');
        const savedFull = {
          ...intentFor(h.bindings.a, 21, 'accepted'),
          file: {
            sha256: `sha256:${'3'.repeat(64)}`,
            receipt: `sha256:${'4'.repeat(64)}`,
            path: '/x/f.json',
          },
          fileReturnedAt: NOW,
        };
        const refused = strip(refusedFull);
        const saved = strip(savedFull);
        for (const [settledOne, full] of [
          [refused, refusedFull],
          [saved, savedFull],
        ] as const) {
          await seedIntent(a, settledOne, full);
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
          await expect(a.updateIntent(strip(open), NOW)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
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
        const keptFull = { ...start(40, 'accepted'), file, fileReturnedAt: NOW, privateLink: continuation };
        const refusedFull = start(41, 'refused');
        for (const full of [keptFull, refusedFull]) {
          const one = bare(full);
          await seedIntent(a, one, full);
          expect(await (await h.open(h.bindings.a)).loadIntent(one.key)).toEqual(one);
        }
        // Accepted with its file saved but no continuation: neither the secret nor the continuation
        // would be left to reach the exchange, so it is refused; with its secret it is kept.
        const lost = { ...start(42, 'accepted'), file, fileReturnedAt: NOW };
        await expect(a.updateIntent(bare(lost), NOW)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        const { secret: _s, ...noSecret } = lost;
        await expect(a.updateIntent(noSecret, NOW)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        await seedIntent(a, lost);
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
        const refusedFull = intentFor(h.bindings.a, 30, 'refused');
        const savedFull = { ...intentFor(h.bindings.a, 31, 'accepted'), file, fileReturnedAt: NOW };
        for (const full of [refusedFull, savedFull]) {
          const settledOne = minimal(full);
          await seedIntent(a, settledOne, full);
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
          await expect(a.updateIntent(bad, NOW)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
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
      'a reservation settled by a mark its link already had frees its place: one place for one mark',
      withHarness(async (h) => {
        // A share, pause or retire reserves before Sess is asked when it cannot tell the address is
        // already marked (an inbox named by its ID); the mark after the change settles it either way.
        const capped = await h.openCapped(h.bindings.a, 2);
        const codeOf = (p: Promise<unknown>) =>
          p.then(
            () => 'room',
            (e: unknown) => (e as AdapterError).code,
          );
        const address = ownFor(h.bindings.a, ownLinkDigest('/a/marked-once'), 'address');
        await capped.markOwnLink(address);
        const place = await capped.reserveOwnLink();
        expect(await codeOf(capped.reserveOwnLink())).toBe('STATE_STORE_FULL');
        await capped.markOwnLink(address, place);
        expect(await capped.hasOwnLink(address.linkDigest)).toBe(true);
        // The reservation's place is free again, and only that one.
        const next = await capped.reserveOwnLink();
        expect(await codeOf(capped.reserveOwnLink())).toBe('STATE_STORE_FULL');
        await capped.releaseOwnLink(next);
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
        await seedIntent(a, start);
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
          await expect(a.updateIntent(bad, start.updatedAt)).rejects.toMatchObject({
            code: 'STATE_STORE_ERROR',
          });
        await expect(a.saveRead({ ...card, door: 'x' as unknown as 'public' })).rejects.toMatchObject({
          code: 'STATE_STORE_ERROR',
        });
        // Unchanged by the refusals.
        expect(await a.loadIntent(start.key)).toEqual(start);
      }),
    );

    // One durable decision per key, whichever claim comes first.
    it(
      'claims one decision per key: two claims with different commitments end with one, which both get, and the read consumed once',
      withHarness(async (h, a) => {
        for (let round = 0; round < 3; round++) {
          const mine = claimable(intentFor(h.bindings.a, 60 + round));
          const theirs = claimable(intentFor(h.bindings.a, 60 + round)); // same key, another secret
          expect(mine.key === theirs.key && mine.clientEventId !== theirs.clientEventId).toBe(true);
          await a.saveRead(readOf(mine));
          const [x, y] = [await h.open(h.bindings.a), await h.open(h.bindings.a)];
          const [one, two] = await Promise.all([x.claimIntent(mine), y.claimIntent(theirs)]);
          expect(one.clientEventId, `round ${round}`).toBe(two.clientEventId);
          expect([mine.clientEventId, theirs.clientEventId]).toContain(one.clientEventId);
          expect((await a.loadIntent(mine.key))?.clientEventId).toBe(one.clientEventId);
          expect((await a.loadRead(mine.linkDigest))?.consumed).toBe(true);
          // A later claim of the key recovers the same decision, and writes nothing.
          const third = claimable(intentFor(h.bindings.a, 60 + round));
          expect((await a.claimIntent(third)).clientEventId).toBe(one.clientEventId);
        }
      }),
    );

    // At a private link: a read admits one decision; neither a purge of the intent nor a late
    // read re-arms it. (A private link's next decision is a new revision, which Sess orders; at a
    // public link the next case holds instead.)
    it(
      'consumes the read with the claim: after the intent is purged the read admits nothing, a read begun before cannot put it back, and (a private link) a deliberate later read does',
      withHarness(async (h, a) => {
        const first = claimable(intentFor(h.bindings.a, 70));
        const read = readOf(first);
        await a.saveRead(read);
        const begun = observeRead(await a.loadRead(read.linkDigest)); // a read that starts now
        expect(begun).toEqual({ readAt: read.readAt, consumed: false });
        await a.claimIntent(first);
        expect(await a.loadRead(read.linkDigest)).toEqual({ ...read, consumed: true });
        await h.purgeIntent(h.bindings.a, first.key); // the child's purge: the read is kept
        expect(await a.loadIntent(first.key)).toBeUndefined();
        // The same read, any commitment: refused, nothing written.
        const again = claimable(intentFor(h.bindings.a, 70));
        expect(await errorName(a.claimIntent(again))).toBe('AnswerReadSpent');
        expect(await a.loadIntent(first.key)).toBeUndefined();
        // The read begun before the claim returns now, after it and after the purge: refused, as is
        // one that saw no read at all, and one that is not later than the stored read.
        const late = { ...read, readAt: later(first, 3_600_000) };
        expect(await errorName(a.saveRead(late, undefined, begun))).toBe('AnswerIntentStale');
        expect(await errorName(a.saveRead(late, undefined, null))).toBe('AnswerIntentStale');
        expect(await errorName(a.saveRead(late))).toBe('AnswerIntentStale');
        const consumed = observeRead(await a.loadRead(read.linkDigest));
        expect(await errorName(a.saveRead(read, undefined, consumed))).toBe('AnswerIntentStale');
        expect((await a.loadRead(read.linkDigest))?.consumed).toBe(true);
        expect(await errorName(a.claimIntent(claimable(again, late.readAt)))).toBe('AnswerReadSpent');
        // A read that saw the consumed read (begun after the claim) is a deliberate new read: it
        // admits one new decision, and only one.
        await a.saveRead(late, undefined, consumed);
        expect((await a.loadRead(read.linkDigest))?.consumed).toBeUndefined();
        expect((await a.claimIntent(claimable(again, late.readAt))).clientEventId).toBe(again.clientEventId);
        expect((await a.loadRead(read.linkDigest))?.consumed).toBe(true);
        // Only the store consumes a read.
        expect(
          await errorName(
            a.saveRead(
              { ...late, readAt: later(first, 7_200_000), consumed: true },
              undefined,
              observeRead(await a.loadRead(read.linkDigest)),
            ),
          ),
        ).toBe('AnswerIntentStale');
      }),
    );

    it(
      'keeps a connected agent’s start: at its card’s revision, its run once accepted, its private link once ready; one start per authority, address and revision, through any purge; nothing else carries a run',
      withHarness(async (h, a) => {
        const context: AnswerSaveContext = { publicLink: { kind: 'address', name: 'agent-7c' } };
        const start = agentFor(h.bindings.a);
        await a.saveRead(readOf(start), context);
        await a.claimIntent(start, context);
        const begun = { ...start, sendBegun: true, updatedAt: later(start) };
        await a.updateIntent(begun, start.updatedAt, context);
        const run = { invocationId: `inv_${'0'.repeat(26)}`, credential: `sess_pc_${'c'.repeat(43)}` };
        const accepted: AnswerIntentRecord = {
          ...begun,
          state: 'accepted',
          acceptedBy: 'acknowledgment',
          run,
          updatedAt: later(begun),
        };
        await a.updateIntent(accepted, begun.updatedAt, context);
        const ready = {
          ...accepted,
          privateLink: `${TEST_ORIGIN}/n/${'p'.repeat(22)}`,
          updatedAt: later(accepted),
        };
        await a.updateIntent(ready, accepted.updatedAt, context);
        const again = await h.open(h.bindings.a);
        expect(await again.loadIntent(start.key)).toEqual(ready);
        // Purged: the start's fact holds; a later read and a new commitment start nothing.
        await h.purgeIntent(h.bindings.a, start.key, start.linkDigest);
        const fresh = { ...readOf(start), readAt: later(start, 3_600_000) };
        await again.saveRead(fresh, context, null);
        expect(await errorName(again.claimIntent(agentFor(h.bindings.a, fresh.readAt), context))).toBe(
          'AnswerStartSpent',
        );
        // A record that is not a start's is refused: a run without the start, a start with data, a
        // private link before its run, a public intent past revision 1 that is no agent's start.
        const other = intentFor(h.bindings.a, 90);
        const { agent: _agent, ...notAgent } = agentFor(h.bindings.a);
        for (const bad of [
          { ...other, state: 'accepted' as const, acceptedBy: 'acknowledgment' as const, run },
          { ...agentFor(h.bindings.b), request: { revision: 3, action_id: 'start', data: { x: 1 } } },
          { ...agentFor(h.bindings.b), privateLink: `${TEST_ORIGIN}/n/${'q'.repeat(22)}` },
          notAgent,
        ])
          expect(
            await errorName(
              h.open(bad.binding).then((v) => v.claimIntent(bad as AnswerIntentRecord, context)),
            ),
          ).not.toBe('none');
        // Neither the run's credential nor the address is kept where the store can be read.
        const dump = await h.dump();
        expect(dump).not.toContain('agent-7c');
      }),
    );

    // Reversed ("reverse the re-arm test"): at a public link (an Ask's
    // link or an inbox's address) the case above does not hold. "For now there is one initial public
    // submission per authorized binding/entry/revision": the claim keeps its admission fact at the
    // parent, which neither the child's purge, the read's age, a later read nor a restart removes;
    // only a proven refusal before acceptance gives it back.
    it(
      'admits one public start per authority, entry and revision: no purge, later read, lost read or restart re-arms it; a proven refusal gives it back',
      withHarness(async (h, a) => {
        const context: AnswerSaveContext = { publicLink: { kind: 'address', name: 'chem-4b' } };
        const first = claimable({ ...intentFor(h.bindings.a, 75), door: 'public' as const });
        const read = readOf(first);
        expect(read.door).toBe('public');
        await a.saveRead(read, context);
        await a.claimIntent(first, context);
        await h.purgeIntent(h.bindings.a, first.key); // the child's purge: nothing at the parent
        // A deliberate later read (it saw the consumed read before it asked Sess) is saved: a read
        // is harmless. It admits nothing, under any commitment, in this view or a restarted one.
        const late = { ...read, readAt: later(first, 3_600_000) };
        await a.saveRead(late, context, observeRead(await a.loadRead(read.linkDigest)));
        const again = claimable({ ...intentFor(h.bindings.a, 75), door: 'public' as const }, late.readAt);
        for (const view of [a, await h.open(h.bindings.a)])
          expect(await errorName(view.claimIntent(again, context))).toBe('AnswerStartSpent');
        expect(await a.loadIntent(first.key)).toBeUndefined();
        expect((await a.loadRead(read.linkDigest))?.consumed).toBeUndefined(); // nothing written
        // The read gone as well (aged out, or the link's read purged), then a read from nothing:
        // still nothing. The fact is not the read's, and not the child's.
        await h.purgeIntent(h.bindings.a, first.key, read.linkDigest);
        const fresh = { ...read, readAt: later(first, 7_200_000) };
        await a.saveRead(fresh, context, null);
        expect(await errorName(a.claimIntent(claimable(again, fresh.readAt), context))).toBe(
          'AnswerStartSpent',
        );
        expect(await a.loadIntent(first.key)).toBeUndefined();
        // Another authority holds its own one start at the same entry, untouched by this one's.
        const b = await h.open(h.bindings.b);
        const theirs = claimable({ ...intentFor(h.bindings.b, 75), door: 'public' as const });
        await b.saveRead(readOf(theirs), context);
        expect((await b.claimIntent(theirs, context)).clientEventId).toBe(theirs.clientEventId);

        // A proven refusal before acceptance is not a start: it gives the one start back, also
        // after the refused intent is gone; the next claim, on a later read, takes it again.
        const second = claimable({ ...intentFor(h.bindings.a, 76), door: 'public' as const });
        await a.saveRead(readOf(second), context);
        await a.claimIntent(second, context);
        const begun = { ...second, sendBegun: true, updatedAt: later(second) };
        await a.updateIntent(begun, second.updatedAt, context);
        const { secret: _s, ...withoutSecret } = begun;
        const refused: AnswerIntentRecord = {
          ...withoutSecret,
          request: { revision: 1, action_id: begun.request.action_id },
          state: 'refused',
          refusal: 'RATE_LIMITED',
          updatedAt: later(begun),
        };
        await a.updateIntent(refused, begun.updatedAt, context);
        await h.purgeIntent(h.bindings.a, second.key);
        const retryRead = { ...readOf(second), readAt: later(second, 5_000) };
        await a.saveRead(retryRead, context, observeRead(await a.loadRead(second.linkDigest)));
        const retry = claimable(
          { ...intentFor(h.bindings.a, 76), door: 'public' as const },
          retryRead.readAt,
        );
        expect((await a.claimIntent(retry, context)).clientEventId).toBe(retry.clientEventId);
        // ... and holds it again: purged, re-read, and nothing more.
        await h.purgeIntent(h.bindings.a, second.key);
        const thirdRead = { ...readOf(second), readAt: later(second, 9_000) };
        await a.saveRead(thirdRead, context, observeRead(await a.loadRead(second.linkDigest)));
        expect(
          await errorName(
            a.claimIntent(
              claimable({ ...intentFor(h.bindings.a, 76), door: 'public' as const }, thirdRead.readAt),
              context,
            ),
          ),
        ).toBe('AnswerStartSpent');
        // The fact holds nothing of the answer, the secret or the link.
        const dump = await h.dump();
        expect(dump).not.toContain(first.secret!);
        expect(dump).not.toContain('chem-4b');
      }),
    );

    it(
      'replaces a refused intent only on a later, unused read; two concurrent reads leave the later one',
      withHarness(async (h, a) => {
        const full = intentFor(h.bindings.a, 80, 'refused');
        await seedIntent(a, full);
        const refusedReadAt = (await a.loadIntent(full.key))!.readAt ?? full.updatedAt;
        const retry = claimable(intentFor(h.bindings.a, 80), refusedReadAt);
        expect(await errorName(a.claimIntent(retry))).toBe('AnswerReadSpent');
        // Two reads that both saw the consumed read: the first is saved; the second only when later.
        const seen = observeRead(await a.loadRead(full.linkDigest));
        const r1 = { ...readOf(full), readAt: '2026-12-14T13:00:00.000Z' };
        const r2 = { ...readOf(full), readAt: '2026-12-14T13:00:01.000Z' };
        await a.saveRead(r1, undefined, seen);
        expect(await errorName(a.saveRead(r1, undefined, seen))).toBe('AnswerIntentStale'); // a tie
        await a.saveRead(r2, undefined, seen);
        expect(await errorName(a.claimIntent(claimable(retry, r1.readAt)))).toBe('AnswerReadSpent');
        expect((await a.claimIntent(claimable(retry, r2.readAt))).clientEventId).toBe(retry.clientEventId);
      }),
    );

    // An update is fenced by the decision and the version its writer saw; never an insert.
    it(
      'updates only the same decision at the version its writer saw; a stale or purged update writes nothing and inserts nothing',
      withHarness(async (h, a) => {
        const intent = claimable(intentFor(h.bindings.a, 90));
        await a.saveRead(readOf(intent));
        await a.claimIntent(intent);
        const begun = { ...intent, sendBegun: true, updatedAt: later(intent) };
        await a.updateIntent(begun, intent.updatedAt);
        // Stale version, not later, another commitment: refused, nothing changed.
        const unknown = { ...begun, state: 'unknown' as const, updatedAt: later(begun) };
        expect(await errorName(a.updateIntent(unknown, intent.updatedAt))).toBe('AnswerIntentStale');
        expect(
          await errorName(a.updateIntent({ ...unknown, updatedAt: begun.updatedAt }, begun.updatedAt)),
        ).toBe('AnswerIntentStale');
        const other = intentFor(h.bindings.a, 90);
        expect(
          await errorName(
            a.updateIntent({ ...other, sendBegun: true, updatedAt: later(begun) }, begun.updatedAt),
          ),
        ).toBe('AnswerIntentStale');
        expect(await a.loadIntent(intent.key)).toEqual(begun);
        await a.updateIntent(unknown, begun.updatedAt);
        // Purged: an update is not an insert.
        await h.purgeIntent(h.bindings.a, intent.key);
        const accepted = {
          ...unknown,
          state: 'accepted' as const,
          acceptedBy: 'acknowledgment' as const,
          updatedAt: later(unknown),
        };
        expect(await errorName(a.updateIntent(accepted, unknown.updatedAt))).toBe('AnswerIntentStale');
        expect(await a.loadIntent(intent.key)).toBeUndefined();
        // Another generation's view never updates (nor finds) it.
        await a.saveRead(
          { ...readOf(intent), readAt: later(intent, 5_000) },
          undefined,
          observeRead(await a.loadRead(intent.linkDigest)),
        );
        const fresh = claimable(intentFor(h.bindings.a, 90), later(intent, 5_000));
        await a.claimIntent(fresh);
        const laterGen = await h.open(h.bindings.aLater);
        await expect(
          laterGen.updateIntent({ ...fresh, updatedAt: later(fresh) }, fresh.updatedAt),
        ).rejects.toBeInstanceOf(Error);
        expect(await a.loadIntent(fresh.key)).toEqual(fresh);
      }),
    );

    // The takeover: the first holder's lock is lost while its callback is alive; the next
    // holder proceeds; the first resumes. A store whose lock cannot be lost (the local one, the
    // memory one) runs the second holder outside the lock, which is what a lost lock amounts to; a
    // hosted store runs this with its real lock and a terminated connection as well.
    it(
      'survives a takeover: the stale holder resumes to one durable commitment, the winner’s, and cannot overwrite or revive its own',
      withHarness(async (h, a) => {
        const holder = await h.open(h.bindings.a);
        const next = await h.open(h.bindings.a);
        const stale = claimable(intentFor(h.bindings.a, 95));
        const winner = claimable(intentFor(h.bindings.a, 95));
        await a.saveRead(readOf(stale));
        let inside!: () => void;
        const entered = new Promise<void>((r) => (inside = r));
        let resume!: () => void;
        const resumed = new Promise<void>((r) => (resume = r));
        let initiallyAbsent = false;
        let staleDispatched = false;
        let staleSaw: string | undefined;
        const first = holder.withAnswerLock(stale.key, 1_000, async () => {
          initiallyAbsent = (await holder.loadIntent(stale.key)) === undefined;
          inside();
          await resumed; // the lock is lost here, the callback alive
          const decided = await holder.claimIntent(stale);
          staleSaw = decided.clientEventId;
          if (decided.clientEventId !== stale.clientEventId) return 'resumed the winner';
          await holder.updateIntent({ ...stale, sendBegun: true, updatedAt: later(stale) }, stale.updatedAt);
          staleDispatched = true; // where the old callback would send
          return 'sent its own';
        });
        await entered;
        // The next holder, as if admitted after the first one's connection ended.
        const won = await next.claimIntent(winner);
        expect(won.clientEventId).toBe(winner.clientEventId);
        await next.updateIntent({ ...winner, sendBegun: true, updatedAt: later(winner) }, winner.updatedAt);
        resume();
        expect(await first).toBe('resumed the winner');
        expect(initiallyAbsent).toBe(true);
        expect(staleDispatched).toBe(false);
        expect(staleSaw).toBe(winner.clientEventId);
        // The stale holder's own record cannot be written, nor the winner's from its old view.
        expect(
          await errorName(
            holder.updateIntent({ ...stale, sendBegun: true, updatedAt: later(stale) }, stale.updatedAt),
          ),
        ).toBe('AnswerIntentStale');
        expect(
          await errorName(
            holder.updateIntent(
              { ...winner, state: 'unknown', sendBegun: true, updatedAt: later(winner, 2) },
              winner.updatedAt,
            ),
          ),
        ).toBe('AnswerIntentStale');
        const saved = await a.loadIntent(stale.key);
        expect(saved?.clientEventId === winner.clientEventId && saved?.sendBegun === true).toBe(true);
      }),
    );

    // One home per inbox address, associated in the step that saves its verified read.
    const homeRead = (binding: Binding, home: string): LinkReadRecord => ({
      schema: 1,
      type: 'sess.answer-read',
      linkDigest: home,
      binding,
      state: 'active',
      revision: 1,
      actions: ['approve'],
      readAt: READ_AT,
      questionDigest: `sha256:${'2'.repeat(64)}`,
      fields: { type: 'object' },
      door: 'public',
    });
    const spelling = (path: string, origin = TEST_ORIGIN) => linkDigest(origin, path);

    it(
      'associates a spelling with its home in the step that saves the read: found after a reopen, never by another authority or generation, never re-pointed, never over a digest that holds a decision',
      withHarness(async (h, a) => {
        const home = spelling('/a/chem-4b');
        const literal = spelling('/a/CHEM4B');
        const api = spelling('/a/chem-4b', API_ORIGIN);
        expect(await a.loadAlias(literal)).toBeUndefined();
        await a.saveRead(homeRead(h.bindings.a, home), undefined, { first: null }, literal);
        const again = await h.open(h.bindings.a);
        expect(await again.loadAlias(literal)).toMatchObject({ digest: literal, home });
        expect(await again.loadRead(home)).toEqual(homeRead(h.bindings.a, home));
        expect(await (await h.open(h.bindings.b)).loadAlias(literal)).toBeUndefined();
        expect(await (await h.open(h.bindings.aLater)).loadAlias(literal)).toBeUndefined();
        // The same association again is kept as it was.
        const first = await again.loadAlias(literal);
        await again.saveRead(
          { ...homeRead(h.bindings.a, home), readAt: later(intentFor(h.bindings.a, 1), 60_000) },
          undefined,
          observeRead(await again.loadRead(home)),
          literal,
        );
        expect(await again.loadAlias(literal)).toEqual(first);
        // Never re-pointed: the literal to another home writes nothing (neither read nor association).
        const elsewhere = spelling('/a/chem4b');
        expect(
          await errorName(again.saveRead(homeRead(h.bindings.a, elsewhere), undefined, null, literal)),
        ).toBe('AnswerAliasConflict');
        expect(await again.loadRead(elsewhere)).toBeUndefined();
        expect((await again.loadAlias(literal))?.home).toBe(home);
        // A digest holding a decision of its own is its home: never associated elsewhere.
        const held = claimable({
          ...intentFor(h.bindings.a, 7),
          linkDigest: api,
          key: answerKey(h.bindings.a, api, 1),
        });
        await again.saveRead(readOf(held));
        await again.claimIntent(held);
        const laterRead = {
          ...homeRead(h.bindings.a, home),
          readAt: later(intentFor(h.bindings.a, 1), 120_000),
        };
        expect(await errorName(again.saveRead(laterRead, undefined, { first: null }, api))).toBe(
          'AnswerAliasConflict',
        );
        expect((await again.loadRead(home))?.readAt).not.toBe(laterRead.readAt);
        expect(await again.loadAlias(api)).toBeUndefined();
        // Nothing of a link in what is kept: digests only.
        expect(await h.dump()).not.toMatch(/\/a\/|chem-?4b/i);
      }),
    );

    it(
      'a home is never itself associated: a read at an associated digest is refused and writes nothing (no chain of associations)',
      withHarness(async (h, a) => {
        const home = spelling('/a/chem-4b');
        const literal = spelling('/a/CHEM4B');
        await a.saveRead(homeRead(h.bindings.a, home), undefined, { first: null }, literal);
        // `literal` is associated with `home`: a read saved at `literal`, with or without an
        // association of its own, would make a second home or a chain.
        const other = spelling('/a/Chem4b');
        for (const alias of [undefined, other]) {
          expect(
            await errorName(a.saveRead(homeRead(h.bindings.a, literal), undefined, { first: null }, alias)),
          ).toBe('AnswerAliasConflict');
        }
        expect(await a.loadRead(literal)).toBeUndefined();
        expect(await a.loadAlias(other)).toBeUndefined();
      }),
    );

    it(
      'a read whose key was not known before it was made (`{ first }`) is saved, and over a consumed read stays consumed',
      withHarness(async (h, a) => {
        const intent = claimable(intentFor(h.bindings.a, 66));
        await a.saveRead(readOf(intent));
        await a.claimIntent(intent);
        expect((await a.loadRead(intent.linkDigest))?.consumed).toBe(true);
        const fresh = { ...readOf(intent), readAt: later(intent, 10_000) };
        await a.saveRead(fresh, undefined, { first: null });
        expect(await a.loadRead(intent.linkDigest)).toEqual({ ...fresh, consumed: true });
        // It admits nothing: with the intent purged, a new decision on it is refused.
        await h.purgeIntent(h.bindings.a, intent.key);
        expect(await errorName(a.claimIntent(claimable(intentFor(h.bindings.a, 66), fresh.readAt)))).toBe(
          'AnswerReadSpent',
        );
        // Over none, or an unconsumed read: saved as it is; never a tie.
        const other = readFor(h.bindings.b);
        const b = await h.open(h.bindings.b);
        await b.saveRead(other, undefined, { first: null });
        expect(await b.loadRead(other.linkDigest)).toEqual(other);
        expect(await errorName(b.saveRead(other, undefined, { first: null }))).toBe('AnswerIntentStale');
      }),
    );

    it(
      'a read that could not be used is a mark on whatever is stored, and stands until a read that observed it, at a home found through the spelling it was kept at too',
      withHarness(async (h, a) => {
        const home = spelling('/a/chem-4b');
        const good = homeRead(h.bindings.a, home);
        const at = (ms: number) => later(intentFor(h.bindings.a, 1), ms);
        const markAt = (digest: string, readAt: string): LinkReadRecord => ({
          schema: 1,
          type: 'sess.answer-read',
          linkDigest: digest,
          binding: h.bindings.a,
          state: 'waiting',
          revision: 1,
          actions: [],
          readAt,
          door: 'public',
          unusable: true,
        });
        await a.saveRead(good);
        const seen = observeRead(await a.loadRead(home));
        // Observing nothing, and by a clock that is behind.
        await a.saveRead(markAt(home, '2020-01-01T00:00:00.000Z'));
        const marked = (await a.loadRead(home))!;
        expect(marked).toEqual({ ...good, readAt: expect.any(String), unusable: true });
        expect(Date.parse(marked.readAt)).toBeGreaterThan(Date.parse(good.readAt));
        // By a clock that is ahead, a read that did not observe it is refused.
        const ahead = { ...good, readAt: at(3_600_000) };
        for (const observed of [seen, null])
          expect(await errorName(a.saveRead(ahead, undefined, observed))).toBe('AnswerIntentStale');
        await a.saveRead(ahead, undefined, observeRead(marked));
        expect(await a.loadRead(home)).toEqual(ahead);
        // Kept at a spelling whose home is not known: looked for in the step that finds it.
        const b = spelling('/a/desk-4b');
        const other = homeRead(h.bindings.a, b);
        const [unseen, observed] = [spelling('/a/DESK4B'), spelling('/a/Desk4B')];
        for (const literal of [unseen, observed]) await a.saveRead(markAt(literal, READ_AT));
        await a.saveRead(other, undefined, { first: null }, unseen);
        const held = (await a.loadRead(b))!;
        expect(held).toEqual({ ...other, unusable: true });
        expect((await a.loadAlias(unseen))?.home).toBe(b);
        const next = { ...other, readAt: at(60_000) };
        await a.saveRead(next, undefined, observeRead(held));
        const last = { ...other, readAt: at(120_000) };
        await a.saveRead(last, undefined, { first: observeRead(await a.loadRead(observed)) }, observed);
        expect(await a.loadRead(b)).toEqual(last);
        // Looked for although a named submission's read associated the spelling first: each has its own.
        const c = spelling('/a/lab-4b');
        const lab = homeRead(h.bindings.a, c);
        const literal = spelling('/a/LAB4B');
        const occurrence = submissionOccurrence(h.bindings.a, 'weekly-2026-W50');
        const named = { ...lab, linkDigest: occurrenceDigest(c, occurrence), inbox: c, occurrence };
        await a.saveRead(markAt(literal, READ_AT));
        await a.saveRead(named, undefined, { first: null }, literal);
        expect(await a.loadRead(named.linkDigest)).toEqual(named);
        await a.saveRead(lab, undefined, { first: null }, literal);
        expect(await a.loadRead(c)).toEqual({ ...lab, unusable: true });
        // And by a read whose key was known, when it is the one that writes the association: once.
        const d = spelling('/a/hall-4b');
        const hall = homeRead(h.bindings.a, d);
        const resolved = spelling('/a/HALL4B');
        await a.saveRead(markAt(resolved, READ_AT));
        await a.saveRead(hall, undefined, null, resolved);
        expect(await a.loadRead(d)).toEqual({ ...hall, unusable: true });
        const reread = { ...hall, readAt: at(60_000) };
        await a.saveRead(reread, undefined, observeRead(await a.loadRead(d)), resolved);
        expect(await a.loadRead(d)).toEqual(reread);
      }),
    );

    it(
      'an address mark carries its resolution; ownAddresses finds a family’s marks with the digest-only flag; a mark is never made less known; another authority’s are not counted',
      withHarness(async (h, a) => {
        const family = ownLinkDigest('/a/chem4b');
        const held = ownLinkDigest('/a/chem-4b');
        const other = ownLinkDigest('/a/chem4-b');
        expect(await a.ownAddresses(family)).toEqual({ marks: [], digestOnly: false });
        const resolution = { family, otherExact: [other], fallback: true };
        await a.markOwnLink({ ...ownFor(h.bindings.a, held, 'address'), resolution });
        await a.markOwnLink(ownFor(h.bindings.a, ownLinkDigest(`/n/${'q'.repeat(22)}`))); // a link: not counted
        const again = await h.open(h.bindings.a);
        expect(await again.ownAddresses(family)).toEqual({
          marks: [{ linkDigest: held, otherExact: [other], fallback: true }],
          digestOnly: false,
        });
        expect(await again.ownAddresses(ownLinkDigest('/a/other'))).toEqual({ marks: [], digestOnly: false });
        // Re-marked without one: the resolution stays.
        await again.markOwnLink(ownFor(h.bindings.a, held, 'address'));
        expect((await again.ownAddresses(family)).marks).toHaveLength(1);
        // A digest-only address mark: the flag, for every family.
        await again.markOwnLink(ownFor(h.bindings.a, ownLinkDigest('/a/legacy'), 'address'));
        expect((await again.ownAddresses(ownLinkDigest('/a/other'))).digestOnly).toBe(true);
        expect(await (await h.open(h.bindings.b)).ownAddresses(family)).toEqual({
          marks: [],
          digestOnly: false,
        });
        expect((await (await h.open(h.bindings.aLater)).ownAddresses(family)).marks).toEqual([]);
        // Enriched by a later owner operation: no longer digest-only.
        await again.markOwnLink({
          ...ownFor(h.bindings.a, ownLinkDigest('/a/legacy'), 'address'),
          resolution: { family: ownLinkDigest('/a/legacy'), otherExact: [], fallback: true },
        });
        expect((await again.ownAddresses(family)).digestOnly).toBe(false);
        // A resolution is checked: not on a link's mark, nor naming the mark itself.
        await expect(
          again.markOwnLink({ ...ownFor(h.bindings.a, ownLinkDigest(`/n/${'r'.repeat(22)}`)), resolution }),
        ).rejects.toBeInstanceOf(AdapterError);
        await expect(
          again.markOwnLink({
            ...ownFor(h.bindings.a, held, 'address'),
            resolution: { ...resolution, otherExact: [held] },
          }),
        ).rejects.toBeInstanceOf(AdapterError);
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

    // Named inbox submissions (sess_answer's submission_id): ordinary records under the
    // occurrence's digest, bound to their inbox; the claim of a named start spends the inbox's
    // unnamed start in the same step.
    const inbox = linkDigest(TEST_ORIGIN, '/a/weekly-reports');
    const unnamedStart = (binding: Binding, readAt = READ_AT): AnswerIntentRecord => {
      const base = intentFor(binding, 900);
      return { ...base, key: answerKey(binding, inbox, 1), linkDigest: inbox, door: 'public', readAt };
    };
    const namedStart = (binding: Binding, id: string, readAt = READ_AT): AnswerIntentRecord => {
      const occurrence = submissionOccurrence(binding, id);
      const digest = occurrenceDigest(inbox, occurrence);
      return {
        ...unnamedStart(binding, readAt),
        key: answerKey(binding, digest, 1),
        linkDigest: digest,
        inbox,
        occurrence,
      };
    };
    const addressContext: AnswerSaveContext = { publicLink: { kind: 'address', name: 'weekly-reports' } };
    const claimOn = async (store: AnswerStore, intent: AnswerIntentRecord) => {
      const read = readOf(intent);
      await store.saveRead(
        intent.inbox ? { ...read, inbox: intent.inbox, occurrence: intent.occurrence! } : read,
        addressContext,
        observeRead(await store.loadRead(read.linkDigest)),
      );
      return store.claimIntent(claimable(intent), addressContext);
    };

    it(
      'keeps a named submission’s start under its own key, bound to its inbox, and never the ID',
      withHarness(async (h, a) => {
        const one = namedStart(h.bindings.a, 'report-1');
        const two = namedStart(h.bindings.a, 'report-2');
        expect(one.key).not.toBe(two.key);
        expect((await claimOn(a, one)).clientEventId).toBe(one.clientEventId);
        expect((await claimOn(a, two)).clientEventId).toBe(two.clientEventId);
        const back = await (await h.open(h.bindings.a)).loadIntent(one.key);
        expect([back?.inbox, back?.occurrence]).toEqual([inbox, one.occurrence]);
        const dump = await h.dump();
        expect(dump).not.toContain('report-1');
        expect(dump).not.toContain('report-2');
        // Another generation's occurrence of the same ID is another key.
        expect(namedStart(h.bindings.aLater, 'report-1').key).not.toBe(one.key);
      }),
    );

    it(
      'a named start spends the inbox’s unnamed start (no intent there); an unnamed start decided before it is recovered',
      withHarness(async (h, a) => {
        await claimOn(a, namedStart(h.bindings.a, 'report-1'));
        await expect(claimOn(a, unnamedStart(h.bindings.a))).rejects.toMatchObject({
          name: 'AnswerStartSpent',
        });
        // Another authority: its own.
        const b = await h.open(h.bindings.b);
        await claimOn(b, unnamedStart(h.bindings.b));
        await claimOn(b, namedStart(h.bindings.b, 'report-1'));
        const recovered = await b.claimIntent(
          claimable(unnamedStart(h.bindings.b, '2026-12-14T11:30:00.000Z')),
          addressContext,
        );
        expect(recovered.state).toBe('pending');
        expect(recovered.key).toBe(unnamedStart(h.bindings.b).key);
      }),
    );

    it(
      'a named start’s own refusal releases its own fact only; the inbox’s stays spent, also over an older refused unnamed start',
      withHarness(async (h, a) => {
        // An unnamed start refused first (its fact released), then a named start.
        const unnamed = await claimOn(a, unnamedStart(h.bindings.a));
        const refusedAt = later(unnamed);
        await a.updateIntent(
          {
            ...unnamed,
            state: 'refused',
            refusal: 'NOT_ANSWERABLE',
            sendBegun: true,
            secret: undefined,
            request: { revision: 1, action_id: 'approve' },
            updatedAt: refusedAt,
          },
          unnamed.updatedAt,
          addressContext,
        );
        const named = namedStart(h.bindings.a, 'report-1', '2026-12-14T11:10:00.000Z');
        const decided = await claimOn(a, {
          ...named,
          createdAt: '2026-12-14T12:30:00.000Z',
          updatedAt: '2026-12-14T12:30:00.000Z',
        });
        await a.updateIntent(
          {
            ...decided,
            state: 'refused',
            refusal: 'RATE_LIMITED',
            sendBegun: true,
            secret: undefined,
            request: { revision: 1, action_id: 'approve' },
            updatedAt: later(decided),
          },
          decided.updatedAt,
          addressContext,
        );
        // The named one may be started again on a later read; the unnamed one may not.
        const again = { ...named, readAt: '2026-12-14T11:20:00.000Z' };
        expect(
          (
            await claimOn(a, {
              ...again,
              createdAt: '2026-12-14T12:40:00.000Z',
              updatedAt: '2026-12-14T12:40:00.000Z',
            })
          ).clientEventId,
        ).toBe(again.clientEventId);
        await expect(
          claimOn(a, {
            ...unnamedStart(h.bindings.a, '2026-12-14T11:40:00.000Z'),
            createdAt: '2026-12-14T12:50:00.000Z',
            updatedAt: '2026-12-14T12:50:00.000Z',
          }),
        ).rejects.toMatchObject({ name: 'AnswerStartSpent' });
      }),
    );

    it(
      'associates a named read’s spelling with the inbox’s home, never with its occurrence',
      withHarness(async (h, a) => {
        const spelling = linkDigest(API_ORIGIN, '/a/Weekly-Reports');
        const one = namedStart(h.bindings.a, 'report-1');
        const read = { ...readOf(one), inbox, occurrence: one.occurrence! };
        await a.saveRead(read, addressContext, null, spelling);
        expect((await a.loadAlias(spelling))?.home).toBe(inbox);
        // A second occurrence by the same spelling keeps the one association.
        const two = namedStart(h.bindings.a, 'report-2');
        await a.saveRead(
          { ...readOf(two), inbox, occurrence: two.occurrence! },
          addressContext,
          null,
          spelling,
        );
        expect((await a.loadAlias(spelling))?.home).toBe(inbox);
        expect(await a.loadRead(two.linkDigest)).toBeDefined();
      }),
    );

    it(
      'refuses a named record whose digest is not its inbox’s and occurrence’s, before anything is written',
      withHarness(async (h, a) => {
        const one = namedStart(h.bindings.a, 'report-1');
        const wrong = { ...one, inbox: linkDigest(TEST_ORIGIN, '/a/other-inbox') };
        await expect(a.claimIntent(claimable(wrong), addressContext)).rejects.toMatchObject({
          code: 'STATE_STORE_ERROR',
        });
        const half = { ...one, occurrence: undefined };
        await expect(a.claimIntent(claimable(half), addressContext)).rejects.toMatchObject({
          code: 'STATE_STORE_ERROR',
        });
        expect(await a.loadIntent(one.key)).toBeUndefined();
      }),
    );
  });
}

export { API_ORIGIN };
