// The handle store's contract for sess_invoke's records (store.ts PendingStart and HeldStartGrant),
// for any HandleStore implementation: the local profile store, the test's hosted-style store, and
// the Sess runtime's hosted store (sealed). Run it with a harness that opens views for one
// authority (a second open is a restarted process's view of the same rows), another authority and,
// where the store has one, a later generation of the first. Exported as @sess.si/mcp/testing, at
// this package's version; no runtime entry imports it.
import { randomBytes } from 'node:crypto';
import { AdapterError } from '../errors.js';
import {
  MAX_ACTIVE_RECORDS,
  RECORD_SCHEMA,
  startDigest,
  startGrantDigest,
  startGrantHandle,
  startHandle,
  startState,
  type Binding,
  type HandleRecord,
  type HandleStore,
  type PendingStart,
} from '../store.js';
import type { TestApi } from './contract.js';
import { TEST_ORIGIN } from './fakes.js';

/** What the suite opens: views of one store. */
export interface StartStoreHarness {
  /** A view for the first authority; each call is a new view (a restarted process) of the same rows. */
  open(): Promise<HandleStore>;
  /** A view for another authority (another workspace, principal, client or grant). */
  other(): Promise<HandleStore>;
  /** The first authority at a later generation (re-consent), where the store has generations. */
  later?(): Promise<HandleStore>;
  cleanup(): void | Promise<void>;
}

const AT = '2026-12-18T12:00:00.000Z';
const LATER = '2026-12-19T11:00:00.000Z';
export const START_TEST_AGENT = `tgt_${'0'.repeat(25)}7`;
const GRANT = `tgr_${'0'.repeat(25)}8`;
const RUN = `inv_${'0'.repeat(25)}9`;
/** The connection's origin: the fake Sess host's, built at runtime. */
const ORIGIN = TEST_ORIGIN;
/** Synthetic secrets of the right shapes, made at run time (never a real credential). */
const secret = (prefix: 'gr' | 'pc') => `sess_${prefix}_${randomBytes(32).toString('base64url')}`;

/** A start saved before its first send: the grant, request ID and exact input it is sent with. */
export function intentRecord(binding: Binding, startId: string, input = { week: 51 }): HandleRecord {
  const start: PendingStart = {
    targetId: START_TEST_AGENT,
    grantId: GRANT,
    audience: ORIGIN,
    grantExpiresAt: LATER,
    status: 'intent',
    requestId: randomBytes(16).toString('base64url'),
    grantSecret: secret('gr'),
    input,
    sendBegun: true,
    uncertain: false,
  };
  return {
    schema: RECORD_SCHEMA,
    handle: startHandle(binding, startId),
    binding,
    state: startState(start),
    createdAt: AT,
    updatedAt: AT,
    requestDigest: startDigest(START_TEST_AGENT, input),
    revision: 1,
    processed: [],
    start,
  };
}

/** `intent` once Sess admitted it: the run and its credential kept, the grant and the input dropped. */
export function admittedRecord(
  intent: HandleRecord,
  status: 'admitted' | 'completed' = 'admitted',
): HandleRecord {
  const { grantSecret: _s, input: _i, ...rest } = intent.start!;
  const start: PendingStart = {
    ...rest,
    status: 'admitted',
    invocationId: RUN,
    ...(status === 'admitted' ? { participantCredential: secret('pc') } : {}),
    run: {
      status,
      reason: null,
      targetVersion: 1,
      createdAt: AT,
      expiresAt: LATER,
      finishedAt: status === 'completed' ? AT : null,
      result: status === 'completed' ? { summary: 'done' } : null,
    },
  };
  return { ...intent, state: startState(start), start };
}

/** A held start grant for `targetId`. */
export function heldGrantRecord(binding: Binding, targetId = START_TEST_AGENT): HandleRecord {
  return {
    schema: RECORD_SCHEMA,
    handle: startGrantHandle(binding, targetId),
    binding,
    state: 'completed',
    createdAt: AT,
    updatedAt: AT,
    requestDigest: startGrantDigest(targetId),
    revision: 1,
    processed: [],
    startGrant: {
      targetId,
      grantId: GRANT,
      secret: secret('gr'),
      audience: ORIGIN,
      targetVersion: 1,
      expiresAt: LATER,
      open: [],
    },
  };
}

const codeOf = (e: unknown) => (e instanceof Error ? (e as AdapterError).code : undefined);

export function startStoreContract(
  label: string,
  makeHarness: () => Promise<StartStoreHarness>,
  { describe, it, expect }: TestApi,
): void {
  describe(`start record contract: ${label}`, () => {
    const withHarness = (fn: (h: StartStoreHarness, a: HandleStore) => Promise<void>) => async () => {
      const h = await makeHarness();
      try {
        await fn(h, await h.open());
      } finally {
        await h.cleanup();
      }
    };
    /** The error code a call fails with (it must fail). */
    const refusal = async (call: () => Promise<unknown>) => {
      try {
        await call();
      } catch (e) {
        return codeOf(e);
      }
      throw new Error('expected a refusal');
    };

    it(
      'keeps a start saved before its send, with its grant, request ID and exact input, for a restarted process at the handle its start_id derives',
      withHarness(async (h, a) => {
        const intent = intentRecord(a.binding, 'start-one-0000000001');
        await a.withLock(intent.handle, () => a.save(intent));
        const restarted = await h.open();
        expect(startHandle(restarted.binding, 'start-one-0000000001')).toBe(intent.handle);
        const loaded = await restarted.load(intent.handle);
        expect(loaded.start).toEqual(intent.start);
        expect(loaded.state).toBe('create_intent');
        expect(loaded.requestDigest).toBe(intent.requestDigest);
        // An uncertain send is kept as such.
        const unsure = {
          ...loaded,
          state: 'create_unknown' as const,
          start: { ...loaded.start!, uncertain: true },
        };
        await restarted.save(unsure);
        expect((await (await h.open()).load(intent.handle)).start?.uncertain).toBe(true);
      }),
    );

    it(
      'keeps one authority’s starts and grants from another, and from a later generation',
      withHarness(async (h, a) => {
        const intent = intentRecord(a.binding, 'start-two-0000000002');
        const held = heldGrantRecord(a.binding);
        await a.save(intent);
        await a.save(held);
        const b = await h.other();
        // The same start_id names a different record under another authority.
        expect(startHandle(b.binding, 'start-two-0000000002')).not.toBe(intent.handle);
        expect(startGrantHandle(b.binding, START_TEST_AGENT)).not.toBe(held.handle);
        for (const handle of [intent.handle, held.handle])
          expect(['HANDLE_NOT_FOUND', 'BINDING_MISMATCH']).toContain(await refusal(() => b.load(handle)));
        if (h.later) {
          const later = await h.later();
          for (const handle of [intent.handle, held.handle])
            expect(['HANDLE_NOT_FOUND', 'BINDING_MISMATCH']).toContain(
              await refusal(() => later.load(handle)),
            );
        }
      }),
    );

    it(
      'refuses an inconsistent start or grant record before saving anything',
      withHarness(async (_h, a) => {
        const intent = intentRecord(a.binding, 'start-bad-0000000003');
        const s = intent.start!;
        const { grantSecret: _g, ...noSecret } = s;
        const { input: _i, ...noInput } = s;
        const admitted = admittedRecord(intent);
        const bad: HandleRecord[] = [
          // An intent without what an identical resend needs.
          { ...intent, start: noSecret as PendingStart },
          { ...intent, start: noInput as PendingStart },
          // A changed input under the same record.
          { ...intent, start: { ...s, input: { week: 52 } } },
          // A state that is not the start's own.
          { ...intent, state: 'waiting' },
          // Anything of an exchange beside it.
          { ...intent, sessionId: `ses_${'0'.repeat(26)}` },
          // An admitted start that still keeps the grant, or a run that ended keeping its credential.
          { ...admitted, start: { ...admitted.start!, grantSecret: s.grantSecret! } },
          {
            ...admittedRecord(intent, 'completed'),
            start: { ...admittedRecord(intent, 'completed').start!, participantCredential: secret('pc') },
          },
          // A refused start keeping a run.
          {
            ...admitted,
            state: 'completed',
            start: { ...admitted.start!, status: 'refused', refusal: 'NOT_FOUND' },
          },
          // A start and a grant in one record.
          { ...intent, startGrant: heldGrantRecord(a.binding).startGrant! },
          // A held grant that takes a place.
          { ...heldGrantRecord(a.binding), state: 'waiting' },
        ];
        for (const record of bad) {
          expect(await refusal(() => a.save(record))).toBe('STATE_STORE_ERROR');
          expect(await refusal(() => a.load(record.handle))).toBe('HANDLE_NOT_FOUND');
        }
      }),
    );

    it(
      'keeps no grant or input once a start is admitted, and no credential once its run has ended',
      withHarness(async (h, a) => {
        const intent = intentRecord(a.binding, 'start-run-0000000004');
        await a.save(intent);
        await a.save(admittedRecord(intent));
        let loaded = await (await h.open()).load(intent.handle);
        expect(loaded.state).toBe('waiting');
        expect(loaded.start?.grantSecret).toBeUndefined();
        expect(loaded.start?.input).toBeUndefined();
        expect(loaded.start?.participantCredential).toMatch(/^sess_pc_/);
        await a.save(admittedRecord(intent, 'completed'));
        loaded = await (await h.open()).load(intent.handle);
        expect(loaded.state).toBe('completed');
        expect(loaded.start?.participantCredential).toBeUndefined();
        expect(loaded.start?.run?.result).toEqual({ summary: 'done' });
        // The spent marker keeps what a repeat must match.
        expect(loaded.requestDigest).toBe(intent.requestDigest);
      }),
    );

    it(
      `admits a new start only within ${MAX_ACTIVE_RECORDS} unfinished records, never evicting one; a settled start and a held grant take no place`,
      withHarness(async (h, a) => {
        const kept: HandleRecord[] = [];
        for (let n = 0; n < MAX_ACTIVE_RECORDS; n++) {
          const r = intentRecord(a.binding, `start-full-${String(n).padStart(9, '0')}`);
          await a.save(r);
          kept.push(r);
        }
        const over = intentRecord(a.binding, 'start-full-overflow01');
        expect(await refusal(() => a.save(over))).toBe('STATE_STORE_FULL');
        expect(await refusal(() => a.load(over.handle))).toBe('HANDLE_NOT_FOUND');
        expect(await refusal(() => a.assertCapacity())).toBe('STATE_STORE_FULL');
        // Updating a kept one needs no place, and every kept one is still there after a restart.
        await a.save({
          ...kept[0]!,
          state: 'create_unknown',
          start: { ...kept[0]!.start!, uncertain: true },
        });
        const restarted = await h.open();
        for (const r of kept)
          expect((await restarted.load(r.handle)).start?.requestId).toBe(r.start!.requestId);
        // Settled records and a held grant are kept at capacity, taking no place.
        await a.save(heldGrantRecord(a.binding));
        await a.save(admittedRecord(kept[1]!, 'completed'));
        // The place it freed admits one new start, and only one.
        await a.save(over);
        expect(await refusal(() => a.save(intentRecord(a.binding, 'start-full-overflow02')))).toBe(
          'STATE_STORE_FULL',
        );
      }),
    );

    it(
      'keeps a held grant, with the unsettled starts listed on it, for a restarted process',
      withHarness(async (h, a) => {
        const held = heldGrantRecord(a.binding);
        const intent = intentRecord(a.binding, 'start-held-000000005');
        held.startGrant!.open = [intent.handle];
        await a.save(held);
        const loaded = await (await h.open()).load(held.handle);
        expect(loaded.startGrant).toEqual(held.startGrant);
        expect(loaded.state).toBe('completed');
        await a.discard(held.handle);
        expect(await refusal(async () => (await h.open()).load(held.handle))).toBe('HANDLE_NOT_FOUND');
      }),
    );
  });
}
