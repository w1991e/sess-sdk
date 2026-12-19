// The handle store's contract for sess_response's `recent` (HandleStore.list), for any HandleStore
// that implements it: the local profile store, the test's hosted-style store, and the Sess
// runtime's hosted store. Run it with a harness that opens views for one authority (a second open
// is a restarted process's view of the same rows), another authority and, where the store has one,
// a later generation of the first. Exported as @sess.si/mcp/testing, at this package's version; no
// runtime entry imports it.
//
// It holds a store to order and position only through what `list` returns: a store that keeps its
// own creation time (a database row's) lists in the order records were first saved, and every
// assertion here holds for it as for a store that lists the record's own `createdAt`.
import { createHash, randomBytes } from 'node:crypto';
import { AdapterError } from '../errors.js';
import {
  RECENT_PAGE_SIZE,
  RECORD_SCHEMA,
  generateHandle,
  type Binding,
  type HandleRecord,
  type HandleStore,
  type RecentPage,
  type RecentWork,
} from '../store.js';
import { recentTimeKey, type RecentPosition } from '../validate.js';
import type { TestApi } from './contract.js';
import { TEST_ORIGIN } from './fakes.js';
import { admittedRecord, heldGrantRecord, intentRecord } from './start-contract.js';

/** What the suite opens: views of one store. */
export interface RecentStoreHarness {
  /** A view for the first authority; each call is a new view (a restarted process) of the same rows. */
  open(): Promise<HandleStore>;
  /** A view for another authority (another workspace, principal, client, grant or profile). */
  other(): Promise<HandleStore>;
  /** The first authority at a later generation (re-consent, or a rotated key), where there is one. */
  later?(): Promise<HandleStore>;
  /**
   * Where the store can hold one: puts an unreadable record among the first authority's, and
   * returns a check that it is still byte for byte as it was put.
   */
  corrupt?(): Promise<() => Promise<boolean>>;
  cleanup(): void | Promise<void>;
}

/** The fields of a listed item, exactly. */
export const RECENT_WORK_FIELDS = [
  'createdAt',
  'handle',
  'kind',
  'linkExpired',
  'revision',
  'state',
  'updatedAt',
];

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulid = () => Array.from(randomBytes(26), (b) => CROCKFORD[b % 32]).join('');
const hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A creation time `n` seconds after a fixed instant (ISO, milliseconds). */
export function recentTime(n: number): string {
  return new Date(Date.UTC(2026, 11, 19, 9, 0, 0) + n * 1000).toISOString();
}

/**
 * An exchange's record in `state`, with a link, and (answered and after) an answer carrying a
 * sentinel the listing must never show.
 */
export function recentExchangeRecord(
  binding: Binding,
  createdAt: string,
  state: 'waiting' | 'answered' | 'completed' | 'blocked' = 'waiting',
  options: { blockedReason?: string; sentinel?: string } = {},
): HandleRecord {
  const record: HandleRecord = {
    schema: RECORD_SCHEMA,
    handle: generateHandle(),
    binding,
    state,
    createdAt,
    updatedAt: createdAt,
    requestDigest: hex(`request ${createdAt} ${randomBytes(8).toString('hex')}`),
    sessionId: `ses_${ulid()}`,
    humanUrl: `${TEST_ORIGIN}/s/${randomBytes(24).toString('base64url')}`,
    revision: 1,
    processed: [],
  };
  if (state === 'answered' || state === 'completed') {
    record.etag = `"e${randomBytes(6).toString('hex')}"`;
    record.answer = {
      revision: 1,
      eventId: `evt_${ulid()}`,
      actionId: 'submit',
      data: { note: options.sentinel ?? `sentinel-${randomBytes(6).toString('hex')}` },
    };
  }
  if (state === 'blocked') record.blockedReason = options.blockedReason ?? 'MUTATION_REJECTED';
  return record;
}

/** A group Ask's record: `waiting` while it is open, `completed` once it is closed. */
export function recentGroupAskRecord(
  binding: Binding,
  createdAt: string,
  state: 'waiting' | 'completed' = 'waiting',
): HandleRecord {
  return {
    schema: RECORD_SCHEMA,
    handle: generateHandle(),
    binding,
    state,
    createdAt,
    updatedAt: createdAt,
    requestDigest: hex(`ask ${createdAt} ${randomBytes(8).toString('hex')}`),
    askId: `ask_${ulid()}`,
    askSurfaceDigest: hex(`surface ${createdAt}`),
    humanUrl: `${TEST_ORIGIN}/s/${randomBytes(24).toString('base64url')}`,
    revision: 1,
    processed: [],
  };
}

/** A create that was never confirmed (`create_intent` or `create_unknown`), or a blocked create. */
export function recentCreateRecord(
  binding: Binding,
  createdAt: string,
  state: 'create_intent' | 'create_unknown' | 'blocked',
): HandleRecord {
  return {
    schema: RECORD_SCHEMA,
    handle: generateHandle(),
    binding,
    state,
    createdAt,
    updatedAt: createdAt,
    requestDigest: hex(`create ${createdAt} ${randomBytes(8).toString('hex')}`),
    revision: 1,
    processed: [],
    ...(state === 'blocked' ? { blockedReason: 'CREATE_REJECTED' } : {}),
  };
}

/** Every page of a listing, from the first, until `next` is null (at most `max` pages). */
export async function listAllRecent(
  store: HandleStore,
  max = 50,
): Promise<{ pages: RecentPage[]; items: RecentWork[] }> {
  const pages: RecentPage[] = [];
  let before: RecentPosition | undefined;
  for (let n = 0; n < max; n++) {
    const page = await store.list!(before ? { before } : {});
    pages.push(page);
    if (page.next === null) break;
    before = page.next;
  }
  return { pages, items: pages.flatMap((p) => p.items) };
}

const codeOf = (e: unknown) => (e instanceof Error ? (e as AdapterError).code : undefined);

export function recentStoreContract(
  label: string,
  makeHarness: () => Promise<RecentStoreHarness>,
  { describe, it, expect }: TestApi,
): void {
  describe(`recent work contract: ${label}`, () => {
    const withHarness = (fn: (h: RecentStoreHarness, a: HandleStore) => Promise<void>) => async () => {
      const h = await makeHarness();
      try {
        const a = await h.open();
        expect(typeof a.list).toBe('function');
        await fn(h, a);
      } finally {
        await h.cleanup();
      }
    };
    /** Saved in order, one at a time: a store that keeps its own creation time sees the same order. */
    const saveAll = async (store: HandleStore, records: HandleRecord[]) => {
      for (const r of records) await store.withLock(r.handle, () => store.save(r));
    };
    /** Newest first: creation time, then handle, both descending; never the same item twice. */
    const expectOrdered = (items: RecentWork[]) => {
      for (let i = 1; i < items.length; i++) {
        const a = items[i - 1]!;
        const b = items[i]!;
        const ka = recentTimeKey(a.createdAt)!;
        const kb = recentTimeKey(b.createdAt)!;
        expect(ka >= kb, `${ka} before ${kb}`).toBe(true);
        if (ka === kb) expect(a.handle > b.handle).toBe(true);
      }
      expect(new Set(items.map((i) => i.handle)).size).toBe(items.length);
    };

    it(
      `lists this authority's exchanges and group Asks newest first, ${RECENT_PAGE_SIZE} at a time, with no item twice or missed`,
      withHarness(async (_h, a) => {
        const records: HandleRecord[] = [];
        for (let n = 0; n < 2 * RECENT_PAGE_SIZE + 3; n++)
          records.push(
            n % 3 === 2
              ? recentGroupAskRecord(a.binding, recentTime(n))
              : recentExchangeRecord(a.binding, recentTime(n)),
          );
        await saveAll(a, records);
        const { pages, items } = await listAllRecent(a);
        expect(pages[0]!.items).toHaveLength(RECENT_PAGE_SIZE);
        for (const page of pages) expect(page.items.length).toBeLessThanOrEqual(RECENT_PAGE_SIZE);
        expect(pages.at(-1)!.next).toBeNull();
        expect(items.map((i) => i.handle)).toEqual(records.map((r) => r.handle).reverse());
        expectOrdered(items);
        for (const item of items) {
          expect(Object.keys(item).sort()).toEqual(RECENT_WORK_FIELDS);
          const record = records.find((r) => r.handle === item.handle)!;
          expect(item.kind).toBe(record.askId ? 'group_ask' : 'exchange');
          expect(item.revision).toBe(1);
          expect(item.state).toBe('waiting');
          expect(item.linkExpired).toBe(false);
          expect(recentTimeKey(item.createdAt)).toBeDefined();
          expect(recentTimeKey(item.updatedAt)).toBeDefined();
        }
      }),
    );

    it(
      'pages records created at the same instant exactly, by handle',
      withHarness(async (_h, a) => {
        const at = recentTime(100);
        const records = Array.from({ length: RECENT_PAGE_SIZE + 4 }, () =>
          recentExchangeRecord(a.binding, at),
        );
        await saveAll(a, records);
        const { items } = await listAllRecent(a);
        expect(items.map((i) => i.handle).sort()).toEqual(records.map((r) => r.handle).sort());
        expectOrdered(items);
      }),
    );

    it(
      'keeps its place when a listed record changes between pages, and shows the change on the next listing',
      withHarness(async (h, a) => {
        const records = Array.from({ length: RECENT_PAGE_SIZE + 5 }, (_, n) =>
          recentExchangeRecord(a.binding, recentTime(200 + n)),
        );
        await saveAll(a, records);
        const first = await a.list!({});
        expect(first.next).not.toBeNull();
        // One on the first page is answered and one on the next is completed, meanwhile.
        const onFirst = records.find((r) => r.handle === first.items[0]!.handle)!;
        const onNext = records.find((r) => !first.items.some((i) => i.handle === r.handle))!;
        const answered = recentExchangeRecord(a.binding, onFirst.createdAt, 'answered');
        await a.withLock(onFirst.handle, () =>
          a.save({
            ...answered,
            handle: onFirst.handle,
            sessionId: onFirst.sessionId!,
            updatedAt: recentTime(900),
          }),
        );
        const done = recentExchangeRecord(a.binding, onNext.createdAt, 'completed');
        await a.withLock(onNext.handle, () =>
          a.save({
            ...done,
            handle: onNext.handle,
            sessionId: onNext.sessionId!,
            updatedAt: recentTime(901),
          }),
        );
        let rest: RecentWork[] = [];
        let before = first.next!;
        for (;;) {
          const page = await a.list!({ before });
          rest = rest.concat(page.items);
          if (page.next === null) break;
          before = page.next;
        }
        const all = [...first.items, ...rest];
        expect(all.map((i) => i.handle).sort()).toEqual(records.map((r) => r.handle).sort());
        expectOrdered(all);
        const again = (await listAllRecent(await h.open())).items;
        expect(again.find((i) => i.handle === onFirst.handle)?.state).toBe('answered');
        expect(again.find((i) => i.handle === onNext.handle)?.state).toBe('completed');
        expect(again.map((i) => i.handle)).toEqual(all.map((i) => i.handle));
      }),
    );

    it(
      'never lists a start, a held start grant, a failed or ambiguous create or a blocked create, and shows none of their secrets',
      withHarness(async (_h, a) => {
        const intent = intentRecord(a.binding, 'recent-start-00000001');
        const admitted = admittedRecord(intentRecord(a.binding, 'recent-start-00000002'));
        const held = heldGrantRecord(a.binding);
        const hidden = [
          intent,
          admitted,
          held,
          recentCreateRecord(a.binding, recentTime(300), 'create_intent'),
          recentCreateRecord(a.binding, recentTime(301), 'create_unknown'),
          recentCreateRecord(a.binding, recentTime(302), 'blocked'),
        ];
        await saveAll(a, hidden);
        const shown = recentExchangeRecord(a.binding, recentTime(303));
        await saveAll(a, [shown]);
        const { items } = await listAllRecent(a);
        expect(items.map((i) => i.handle)).toEqual([shown.handle]);
        const text = JSON.stringify(items);
        for (const secret of [
          intent.start!.grantSecret!,
          intent.start!.requestId,
          admitted.start!.participantCredential!,
          held.startGrant!.secret,
          held.startGrant!.grantId,
        ])
          expect(text).not.toContain(secret);
      }),
    );

    it(
      'shows metadata only: no link, Session or Ask, answer, ETag or authority',
      withHarness(async (_h, a) => {
        const sentinel = `answer-sentinel-${randomBytes(8).toString('hex')}`;
        const records = [
          recentExchangeRecord(a.binding, recentTime(400), 'answered', { sentinel }),
          recentExchangeRecord(a.binding, recentTime(401), 'completed'),
          recentExchangeRecord(a.binding, recentTime(402), 'blocked', { blockedReason: 'LINK_EXPIRED' }),
          recentExchangeRecord(a.binding, recentTime(403)),
          recentGroupAskRecord(a.binding, recentTime(404)),
          recentGroupAskRecord(a.binding, recentTime(405), 'completed'),
        ];
        await saveAll(a, records);
        const { items } = await listAllRecent(a);
        expect(items).toHaveLength(records.length);
        const text = JSON.stringify(items);
        const { kind: _kind, ...authority } = a.binding as Binding & { kind?: string };
        const never = [sentinel, 'http', 'ses_', 'ask_', 'evt_', ...Object.values(authority)];
        for (const r of records) never.push(r.humanUrl!, r.requestDigest, ...(r.etag ? [r.etag] : []));
        for (const value of never) expect(text).not.toContain(value);
        for (const item of items) expect(Object.keys(item).sort()).toEqual(RECENT_WORK_FIELDS);
        const byHandle = new Map(items.map((i) => [i.handle, i]));
        expect(
          records.map((r) => [byHandle.get(r.handle)!.state, byHandle.get(r.handle)!.linkExpired]),
        ).toEqual([
          ['answered', false],
          ['completed', false],
          ['blocked', true],
          ['waiting', false],
          ['waiting', false],
          ['completed', false],
        ]);
      }),
    );

    it(
      "never lists another authority's records, and a position from its listing lists none of them",
      withHarness(async (h, a) => {
        const mine = [
          recentExchangeRecord(a.binding, recentTime(500)),
          recentGroupAskRecord(a.binding, recentTime(501)),
        ];
        await saveAll(a, mine);
        const b = await h.other();
        const theirs = [
          recentExchangeRecord(b.binding, recentTime(502)),
          recentExchangeRecord(b.binding, recentTime(503)),
        ];
        await saveAll(b, theirs);
        expect((await listAllRecent(a)).items.map((i) => i.handle)).toEqual(
          mine.map((r) => r.handle).reverse(),
        );
        const theirList = (await listAllRecent(b)).items;
        expect(theirList.map((i) => i.handle)).toEqual(theirs.map((r) => r.handle).reverse());
        // Their position only places a page among my own records.
        const borrowed = { createdAt: theirList[0]!.createdAt, handle: theirList[0]!.handle };
        const page = await a.list!({ before: borrowed });
        for (const item of page.items) expect(theirs.map((r) => r.handle)).not.toContain(item.handle);
        // A future position lists everything mine, none of theirs.
        const future = await a.list!({
          before: { createdAt: '2999-01-01T00:00:00.000Z', handle: generateHandle() },
        });
        expect(future.items.map((i) => i.handle).sort()).toEqual(mine.map((r) => r.handle).sort());
      }),
    );

    it(
      'never lists an earlier generation’s records to a later one, or a later one’s to the earlier',
      withHarness(async (h, a) => {
        if (!h.later) return;
        const before = [recentExchangeRecord(a.binding, recentTime(600))];
        await saveAll(a, before);
        const later = await h.later();
        expect((await listAllRecent(later)).items).toEqual([]);
        const after = [recentExchangeRecord(later.binding, recentTime(601))];
        await saveAll(later, after);
        expect((await listAllRecent(later)).items.map((i) => i.handle)).toEqual([after[0]!.handle]);
        expect((await listAllRecent(await h.open())).items.map((i) => i.handle)).toEqual([before[0]!.handle]);
      }),
    );

    it(
      'lists the same records for a restarted process',
      withHarness(async (h, a) => {
        const records = Array.from({ length: 4 }, (_, n) =>
          recentExchangeRecord(a.binding, recentTime(700 + n)),
        );
        await saveAll(a, records);
        const now = await listAllRecent(a);
        const restarted = await listAllRecent(await h.open());
        expect(restarted.items).toEqual(now.items);
      }),
    );

    it(
      'skips an unreadable record without an error and leaves it as it was',
      withHarness(async (h, a) => {
        if (!h.corrupt) return;
        const good = recentExchangeRecord(a.binding, recentTime(800));
        await saveAll(a, [good]);
        const unchanged = await h.corrupt();
        const { items } = await listAllRecent(a);
        expect(items.map((i) => i.handle)).toEqual([good.handle]);
        expect(await unchanged()).toBe(true);
      }),
    );

    it(
      'refuses a malformed position with INVALID_ARGUMENTS',
      withHarness(async (_h, a) => {
        for (const before of [
          { createdAt: 'yesterday', handle: generateHandle() },
          { createdAt: recentTime(1), handle: 'not-a-handle' },
          { createdAt: '2026-02-30T00:00:00.000Z', handle: generateHandle() },
        ]) {
          let code: unknown;
          try {
            await a.list!({ before });
          } catch (e) {
            code = codeOf(e);
          }
          expect(code).toBe('INVALID_ARGUMENTS');
        }
      }),
    );
  });
}
