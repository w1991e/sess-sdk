// The hosted-style answer store of @sess.si/mcp/testing (re-exported by fakes.ts), built as a
// hosted operator builds one: every rule, decoder, key, limit and error comes from
// @sess.si/mcp/http, the entry such an operator imports, and nothing from the connector's
// internals; its lock and its reservation IDs are its own, as a hosted store's are. The contract
// suite and the scenarios run on it (tests/answer.test.ts, 'hosted-style store'), so they show that
// entry is enough. tests/http-exports.test.ts holds this file's imports to that.
import { randomBytes } from 'node:crypto';
import {
  AdapterError,
  AnswerAliasConflict,
  AnswerIntentStale,
  AnswerLockBusy,
  MAX_OWN_LINKS,
  MAX_UNRESOLVED_ANSWERS,
  OWN_LINK_RETENTION_MS,
  admissionOf,
  admissionReleased,
  aliasDecision,
  aliasHome,
  aliasKey,
  aliasOf,
  answerKey,
  assertBindingAccess,
  checkClaimable,
  claimDecision,
  decodeAdmission,
  decodeAlias,
  decodeAnswerIntent,
  decodeLinkRead,
  decodeOwnLink,
  mergeOwnMark,
  ownLinkExpired,
  parentAdmissionOf,
  ownLinkKey,
  readSaveAllowed,
  readSaveRecord,
  spellingToCheck,
  unresolved,
  updateAllowed,
  type AnswerAdmissionRecord,
  type AnswerAliasRecord,
  type AnswerIntentRecord,
  type AnswerSaveContext,
  type AnswerStore,
  type Binding,
  type LinkReadRecord,
  type OwnAddresses,
  type OwnLinkRecord,
  type ReadObservation,
} from '../http.js';

/** A reserved place, as `AnswerStore.reserveOwnLink` returns it (opaque to the connector). */
type OwnLinkReservation = Awaited<ReturnType<AnswerStore['reserveOwnLink']>>;

/** This store's own reservation IDs: random, opaque (the contract checks no form of them). */
const newReservation = (): OwnLinkReservation => ({ id: `sv_${randomBytes(32).toString('base64url')}` });

/**
 * This store's own per-key lock, one holder at a time: a waiter that does not get it within
 * `waitMs` gets `AnswerLockBusy` and its callback never runs; its turn passes at once to the next.
 */
class StoreLock {
  #tails = new Map<string, Promise<void>>();

  async run<T>(key: string, waitMs: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => mine);
    this.#tails.set(key, tail);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'busy'>((resolve) => {
      timer = setTimeout(() => resolve('busy'), Math.max(0, waitMs));
    });
    const got = await Promise.race([previous.then(() => 'ok' as const), timedOut]);
    clearTimeout(timer);
    if (got === 'busy') {
      release();
      void tail.then(() => {
        if (this.#tails.get(key) === tail) this.#tails.delete(key);
      });
      throw new AnswerLockBusy();
    }
    try {
      return await fn();
    } finally {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}

/**
 * A hosted-style answer store (test-only): one shared table, as a database would hold it, with
 * per-authority views and no disk for files. The durable hosted store lives in the Sess runtime;
 * this proves the seam's contract, and is never a substitute for running the contract against that
 * store.
 */
export class MemoryAnswerBackend {
  readonly intents = new Map<string, string>();
  readonly reads = new Map<string, string>();
  readonly own = new Map<string, string>();
  /**
   * Public starts' admission facts, by intent key: held at the parent (the Ask or inbox),
   * so a child's purge (`intents.delete`) leaves them. This test store models no retention.
   */
  readonly admitted = new Map<string, string>();
  /** Inbox addresses' associations, by `aliasKey`: kept across a child's purge. */
  readonly aliases = new Map<string, string>();
  /** Reserved places for own links, by authority and reservation ID: when each was made. */
  readonly reservations = new Map<string, number>();
  #lock = new StoreLock();
  #admission = new StoreLock();

  constructor(readonly ownCap = MAX_OWN_LINKS) {}

  view(binding: Binding): AnswerStore {
    const { intents, reads, own, ownCap, reservations, admitted, aliases } = this;
    const admittedNow = (key: string): AnswerAdmissionRecord | undefined => {
      const text = admitted.get(key);
      if (text === undefined) return undefined;
      const record = decodeAdmission(JSON.parse(text), key);
      assertBindingAccess(record.binding, binding);
      return record;
    };
    const lock = this.#lock;
    const admission = this.#admission;
    const authority = JSON.stringify(binding);
    const readKey = (digest: string) => `${JSON.stringify(binding)}\u0000${digest}`;
    const loadReadNow = (digest: string): LinkReadRecord | undefined => {
      const text = reads.get(readKey(digest));
      if (text === undefined) return undefined;
      const record = decodeLinkRead(JSON.parse(text), digest);
      assertBindingAccess(record.binding, binding);
      return record;
    };
    const loadAliasNow = (digest: string): AnswerAliasRecord | undefined => {
      const key = aliasKey(binding, digest);
      const text = aliases.get(key);
      if (text === undefined) return undefined;
      const record = decodeAlias(JSON.parse(text), key);
      assertBindingAccess(record.binding, binding);
      return record;
    };
    const loadIntentNow = (key: string): AnswerIntentRecord | undefined => {
      const text = intents.get(key);
      if (text === undefined) return undefined;
      const record = decodeAnswerIntent(JSON.parse(text), key);
      assertBindingAccess(record.binding, binding);
      return record;
    };
    /** Inside the admission step: a place is free for a new unresolved intent at `at`. */
    const room = async (at: string): Promise<void> => {
      let open = 0;
      for (const [key, text] of intents) {
        if (key === at) continue;
        const other = decodeAnswerIntent(JSON.parse(text), key);
        if (JSON.stringify(other.binding) === authority && unresolved(other)) open++;
      }
      await tick();
      if (open >= MAX_UNRESOLVED_ANSWERS)
        throw new AdapterError('STATE_STORE_FULL', 'Too many unresolved answers.');
    };
    return {
      binding,
      async loadRead(digest) {
        return loadReadNow(digest);
      },
      // A hosted store would resolve the save context to its Session; this one keeps nothing of it.
      // Every write below is one admission step per authority, with real waits inside it (as
      // database round trips would be): the admission lock, not the event loop, makes it atomic.
      async saveRead(
        record: LinkReadRecord,
        _context?: AnswerSaveContext,
        observed: ReadObservation = null,
        alias?: string,
      ) {
        const snapshot = decodeLinkRead(JSON.parse(JSON.stringify(record)), record.linkDigest);
        assertBindingAccess(snapshot.binding, binding);
        const home = aliasHome(snapshot);
        await admission.run(authority, 30_000, async () => {
          if (loadAliasNow(home) !== undefined) throw new AnswerAliasConflict();
          const stored = loadReadNow(snapshot.linkDigest);
          await tick();
          if (!readSaveAllowed(stored, snapshot, observed)) throw new AnswerIntentStale();
          let associated: 'write' | 'keep' = 'keep';
          if (alias !== undefined && alias !== home) {
            const at = loadIntentNow(answerKey(binding, alias, snapshot.revision));
            await tick();
            associated = aliasDecision(loadAliasNow(alias), home, at);
            if (associated === 'write') {
              const association = aliasOf(snapshot, alias, new Date());
              aliases.set(association.key, JSON.stringify(association));
            }
          }
          const spelling = spellingToCheck(snapshot, observed, alias, associated);
          const spelled = spelling === undefined ? undefined : loadReadNow(spelling);
          await tick();
          const written = readSaveRecord(stored, snapshot, observed, spelled ?? null);
          reads.set(readKey(snapshot.linkDigest), JSON.stringify(written));
        });
      },
      async loadAlias(digest) {
        return loadAliasNow(digest);
      },
      async loadIntent(key) {
        return loadIntentNow(key);
      },
      async claimIntent(record: AnswerIntentRecord, context?: AnswerSaveContext) {
        const snapshot = decodeAnswerIntent(JSON.parse(JSON.stringify(record)), record.key);
        assertBindingAccess(snapshot.binding, binding);
        checkClaimable(snapshot);
        return admission.run(authority, 30_000, async () => {
          const stored = loadIntentNow(snapshot.key);
          const read = loadReadNow(snapshot.linkDigest);
          const held = snapshot.door === 'public' ? admittedNow(snapshot.key) : undefined;
          await tick();
          const decision = claimDecision(stored, read, snapshot, held ?? false);
          if (decision.kind === 'recover') return decision.intent;
          await room(snapshot.key);
          intents.set(snapshot.key, JSON.stringify(snapshot));
          if (snapshot.door === 'public')
            admitted.set(snapshot.key, JSON.stringify(admissionOf(snapshot, context)));
          // A named submission's start: its inbox's unnamed fact too, unless one is held there.
          const parent = parentAdmissionOf(snapshot);
          if (parent !== undefined && admittedNow(parent.key) === undefined)
            admitted.set(parent.key, JSON.stringify(parent));
          reads.set(readKey(snapshot.linkDigest), JSON.stringify({ ...read!, consumed: true }));
          return decodeAnswerIntent(JSON.parse(JSON.stringify(snapshot)), snapshot.key);
        });
      },
      async updateIntent(
        record: AnswerIntentRecord,
        expectedUpdatedAt: string,
        _context?: AnswerSaveContext,
      ) {
        const snapshot = decodeAnswerIntent(JSON.parse(JSON.stringify(record)), record.key);
        assertBindingAccess(snapshot.binding, binding);
        await admission.run(authority, 30_000, async () => {
          const stored = loadIntentNow(snapshot.key);
          await tick();
          if (!updateAllowed(stored, snapshot, expectedUpdatedAt)) throw new AnswerIntentStale();
          if (unresolved(snapshot) && !unresolved(stored!)) await room(snapshot.key);
          intents.set(snapshot.key, JSON.stringify(snapshot));
          if (admissionReleased(stored!, snapshot)) admitted.delete(snapshot.key);
        });
      },
      withAnswerLock: (key, waitMs, fn) => lock.run(key, waitMs, fn),
      async markOwnLink(record: OwnLinkRecord, reservation?: OwnLinkReservation) {
        const snapshot = decodeOwnLink(JSON.parse(JSON.stringify(record)), record.key);
        assertBindingAccess(snapshot.binding, binding);
        await admission.run(`${authority}\u0000own`, 30_000, async () => {
          const reserved =
            reservation !== undefined && reservations.has(`${authority}\u0000${reservation.id}`);
          if (!reserved && !own.has(snapshot.key)) await ownRoom();
          const prior = own.get(snapshot.key);
          const existing = prior === undefined ? undefined : decodeOwnLink(JSON.parse(prior), snapshot.key);
          own.set(snapshot.key, JSON.stringify(mergeOwnMark(existing, snapshot)));
          if (reserved) reservations.delete(`${authority}\u0000${reservation.id}`);
        });
      },
      async reserveOwnLink() {
        return admission.run(`${authority}\u0000own`, 30_000, async () => {
          await ownRoom();
          const reservation = newReservation();
          reservations.set(`${authority}\u0000${reservation.id}`, Date.now());
          return reservation;
        });
      },
      async releaseOwnLink(reservation: OwnLinkReservation) {
        await admission.run(`${authority}\u0000own`, 30_000, async () => {
          reservations.delete(`${authority}\u0000${reservation.id}`);
        });
      },
      async ownAddresses(family: string) {
        const out: OwnAddresses = { marks: [], digestOnly: false };
        for (const [key, text] of own) {
          const record = decodeOwnLink(JSON.parse(text), key);
          if (JSON.stringify(record.binding) !== authority || record.kind !== 'address') continue;
          if (record.resolution === undefined) out.digestOnly = true;
          else if (record.resolution.family === family)
            out.marks.push({
              linkDigest: record.linkDigest,
              otherExact: record.resolution.otherExact,
              fallback: record.resolution.fallback,
            });
        }
        await tick();
        return out;
      },
      async hasOwnLink(digest) {
        const key = ownLinkKey(binding, digest);
        const text = own.get(key);
        if (text === undefined) return false;
        const record = decodeOwnLink(JSON.parse(text), key);
        assertBindingAccess(record.binding, binding);
        return !ownLinkExpired(record, Date.now());
      },
    };
    /** Inside the admission step: a place is free (marks and live reservations of this authority). */
    async function ownRoom(): Promise<void> {
      let kept = 0;
      for (const [key, text] of own) {
        const record = decodeOwnLink(JSON.parse(text), key);
        if (JSON.stringify(record.binding) !== authority) continue;
        if (ownLinkExpired(record, Date.now())) own.delete(key);
        else kept++;
      }
      for (const [key, at] of reservations) {
        if (!key.startsWith(`${authority}\u0000`)) continue;
        if (at < Date.now() - OWN_LINK_RETENTION_MS) reservations.delete(key);
        else kept++;
      }
      await tick();
      if (kept >= ownCap)
        throw new AdapterError('STATE_STORE_FULL', 'Too many own links. Nothing was created or changed.');
    }
  }
}

/** A real wait (a database round trip's place). */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
