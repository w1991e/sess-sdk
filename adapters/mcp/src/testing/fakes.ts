// Test-only doubles for sess_answer: a fake Sess link (read, answer, Keep) behind the connector's
// LinkOperations seam, a fake signer and checker for its files, and a hosted-style answer store.
// No network, no real link, no real credential. The real verifier is not exercised here.
// Exported as @sess.si/mcp/testing; no runtime entry imports it.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { SessError } from '@sess.si/sdk';
import {
  KeyedLock,
  commitment,
  newOwnLinkReservation,
  type AnswerRequest,
  type PublicLinkIdentity,
  type OwnLinkReservation,
} from '../answer-store.js';
import type { ExpectedDecision, LinkOperations, LinkReadView } from '../answer.js';
// The hosted-style store's rules come only from @sess.si/mcp/http, the entry a hosted operator
// imports (L-1069): the contract suite run on this store shows that entry is enough. Its own lock
// and reservation IDs are its own, as a hosted store's are.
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
  ownLinkKey,
  readSaveAllowed,
  readSaveRecord,
  unresolved,
  updateAllowed,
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
import { canonicalJson } from '../internal/shared.js';
import type { JsonObject } from '../validate.js';

/** The fake Sess host (a reserved test name); every URL here is built from it at runtime. */
export const TEST_HOST = 'sess.test';
/** The fake API origin, the `api.` host of TEST_HOST. */
const API_HOST = `api.${TEST_HOST}`;
export const API_ORIGIN: string = `https://${API_HOST}`;
/** Another host, which a link must never be accepted from. */
const OTHER_HOST = `elsewhere.${TEST_HOST}`;
/** The fake Sess host's origin, where its links are served. */
export const TEST_ORIGIN: string = `https://${TEST_HOST}`;

/** A private link on the Sess host; its code is made at runtime, never a literal. */
export function newLink(): string {
  return `${TEST_ORIGIN}/n/${randomBytes(16).toString('base64url')}`;
}

const digestOf = (value: unknown) =>
  `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;

/** A round as the fake signs it: what a kept file's round commits to. */
export interface FakeRound {
  question: string;
  revision: number;
  action: string;
  data: JsonObject;
  commitment: string;
}

/** The fake issuer's key; a file signed with another key does not verify. */
const ISSUER_KEY = randomBytes(32);

export function signedFile(round: FakeRound, key: Buffer = ISSUER_KEY): string {
  const sig = createHmac('sha256', key).update(canonicalJson(round)).digest('base64url');
  return JSON.stringify({ type: 'fake.kept', round, sig });
}

/** The fake checker: signature first, then the round against the saved decision. */
export function checkFile(text: string, expected: ExpectedDecision): { receipt: string } | { why: string } {
  let file: { round?: FakeRound; sig?: string };
  try {
    file = JSON.parse(text) as typeof file;
  } catch {
    return { why: 'malformed' };
  }
  if (!file.round || typeof file.sig !== 'string') return { why: 'malformed' };
  const sig = createHmac('sha256', ISSUER_KEY).update(canonicalJson(file.round)).digest('base64url');
  if (sig !== file.sig) return { why: 'signature' };
  const r = file.round;
  if (
    r.commitment !== expected.clientEventId ||
    r.question !== expected.questionDigest ||
    r.revision !== expected.request.revision ||
    r.action !== expected.request.action_id ||
    canonicalJson(r.data) !== canonicalJson(expected.request.data)
  )
    return { why: 'other_answer' };
  return { receipt: digestOf({ sig }) };
}

const api = (
  status: number,
  code: string,
  outcome: 'rejected' | 'unknown' = 'rejected',
  retryAfterMs?: number,
) =>
  new SessError('api', 'The Sess API returned an error.', {
    status,
    code,
    outcome,
    operation: 'links.answer',
    attempts: 1,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });

/** A process ending in the middle of a call: not an error any code handles. */
export class Crash extends Error {}

/** One fake Sess link. */
export class FakeLink {
  readonly href = newLink();
  state: 'active' | 'waiting' | 'completed' = 'active';
  revision = 1;
  interaction: JsonObject = {
    title: 'Approve the refund?',
    actions: [
      { id: 'approve', label: 'Approve', intent: 'approve' },
      { id: 'reject', label: 'Reject', intent: 'reject' },
    ],
    source: {
      kind: 'sess_surface',
      components: [{ type: 'field', name: 'note', label: 'Note', schema: { type: 'string' } }],
    },
  };
  responseSchema: JsonObject = {
    type: 'object',
    additionalProperties: false,
    properties: { note: { type: 'string' } },
  };
  help: Record<string, string> = { what: 'A question for you.', future_member: 'ignored' };
  /** Accepted answer Events, by client event ID. */
  events: { commitment: string; request: AnswerRequest; question: string }[] = [];
  /** Every answer request that reached the fake, accepted or not. */
  sends = 0;
  keeps = 0;
  /** Every read that reached the fake. */
  reads = 0;
  /** The next send: applied and its acknowledgment lost, refused before applying, or lost before reaching Sess. */
  nextSend:
    | 'drop_ack'
    | 'network'
    | 'not_sent'
    | 'crash_after_apply'
    | { status: number; code: string; retryAfterMs?: number }
    | undefined;
  /** Every later send fails at the network (the link cannot be reached). */
  sendsUnreachable = false;
  /** Keep fails, or returns this text instead of the real file. */
  keepFails = false;
  keepSubstitute: ((real: FakeRound) => string) | undefined;
  /** Held before the next send applies, until released. */
  gate: { reached: Promise<void>; release: (how?: 'apply' | 'crash') => void } | undefined;

  question(): string {
    return digestOf(this.interaction);
  }

  holdNextSend(): void {
    let reached!: () => void;
    let release!: (how?: 'apply' | 'crash') => void;
    const reachedP = new Promise<void>((r) => (reached = r));
    const released = new Promise<'apply' | 'crash'>((r) => (release = (how = 'apply') => r(how)));
    this.gate = { reached: reachedP, release };
    this.#held = { reached, released };
  }
  #held: { reached: () => void; released: Promise<'apply' | 'crash'> } | undefined;

  /** The connector's seam over this fake. */
  operations(): LinkOperations {
    return {
      read: async (link) => this.#read(link),
      send: async (link, request, secret) => this.#send(link, request, secret),
      keep: async (link, secret) => this.#keep(link, secret),
      check: async (_link, text, expected) => checkFile(text, expected),
    };
  }

  #mine(link: string): void {
    if (link !== this.href) throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
  }

  #read(link: string): LinkReadView {
    this.reads++;
    this.#mine(link);
    if (this.state !== 'active') return { state: this.state, revision: this.revision };
    return {
      state: 'active',
      revision: this.revision,
      interaction: structuredClone(this.interaction),
      responseSchema: structuredClone(this.responseSchema),
      help: { ...this.help },
      questionDigest: this.question(),
    };
  }

  async #send(link: string, request: AnswerRequest, secret: string): Promise<{ revision: number }> {
    this.#mine(link);
    const held = this.#held;
    if (held) {
      this.#held = undefined;
      held.reached();
      if ((await held.released) === 'crash') throw new Crash('killed before the send applied');
    }
    if (this.sendsUnreachable)
      throw new SessError('unknown_outcome', 'unreachable', {
        outcome: 'unknown',
        operation: 'links.answer',
      });
    const failure = this.nextSend;
    this.nextSend = undefined;
    if (failure === 'not_sent') throw new SessError('transport', 'not sent', { outcome: 'not_sent' });
    if (failure === 'network') throw new SessError('unknown_outcome', 'lost', { outcome: 'unknown' });
    if (typeof failure === 'object') {
      this.sends++;
      throw api(failure.status, failure.code, 'rejected', failure.retryAfterMs);
    }
    this.sends++;
    const id = commitment(secret);
    const prior = this.events.find((e) => e.commitment === id);
    if (prior) {
      if (canonicalJson(prior.request) !== canonicalJson(request)) throw api(409, 'IDEMPOTENCY_CONFLICT');
      return { revision: prior.request.revision };
    }
    if (this.state === 'completed') throw api(409, 'SESSION_COMPLETED');
    if (this.state === 'waiting') throw api(409, 'SESSION_REVISION_CONFLICT');
    if (request.revision !== this.revision) throw api(409, 'SESSION_REVISION_CONFLICT');
    const actions = (this.interaction.actions as JsonObject[]).map((a) => a.id);
    if (!actions.includes(request.action_id)) throw api(400, 'ACTION_NOT_FOUND');
    this.events.push({ commitment: id, request: structuredClone(request), question: this.question() });
    this.state = 'waiting';
    if (failure === 'drop_ack') throw new SessError('unknown_outcome', 'lost', { outcome: 'unknown' });
    if (failure === 'crash_after_apply') throw new Crash('killed after the send applied');
    return { revision: request.revision };
  }

  #keep(link: string, secret: string): string {
    this.#mine(link);
    this.keeps++;
    if (this.keepFails)
      throw new SessError('api', 'Unavailable.', { status: 503, code: 'SERVICE_UNAVAILABLE' });
    const id = commitment(secret);
    const event = this.events.find((e) => e.commitment === id);
    if (!event) throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
    const round: FakeRound = {
      question: event.question,
      revision: event.request.revision,
      action: event.request.action_id,
      data: event.request.data,
      commitment: id,
    };
    return this.keepSubstitute ? this.keepSubstitute(round) : signedFile(round);
  }

  /** The sender asks again at a new revision. */
  askAgain(): void {
    this.state = 'active';
    this.revision += 1;
  }
}

/**
 * A public link (an Ask's link or an inbox's address), as Sess's public start serves it: its read
 * is a card at revision 1 that names its start and starts nothing; an answer is a Start that makes
 * one private exchange per commitment (a FakeLink, already answered at revision 1) and returns its
 * private link; the exact same body again returns the same one; Keep is a private link's only.
 */
export class FakePublicLink {
  readonly href: string;
  /** The card's question, as a FakeLink holds one. */
  readonly card = new FakeLink();
  /** The private exchanges, by commitment. */
  readonly children = new Map<string, FakeLink>();
  /** Every request that reached the public link: reads, starts, Keeps. */
  reads = 0;
  starts = 0;
  keeps = 0;
  /** The next start: applied and its acknowledgment lost, refused, or acknowledged with a bad link. */
  nextStart:
    | 'drop_ack'
    | 'no_link'
    | 'other_origin'
    | { status: number; code: string; retryAfterMs?: number }
    | undefined;

  constructor(kind: 'ask' | 'address') {
    this.href = kind === 'address' ? `${TEST_ORIGIN}/a/chem-${randomBytes(3).toString('hex')}` : newLink();
  }

  /** Every link a request reached, in order (to show the public link is never asked for a follow-up). */
  readonly asked: { at: 'public' | 'private'; op: 'read' | 'send' | 'keep' }[] = [];

  #child(link: string): FakeLink {
    for (const child of this.children.values()) if (child.href === link) return child;
    throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
  }

  operations(): LinkOperations {
    return {
      read: async (link) => {
        if (link !== this.href) {
          this.asked.push({ at: 'private', op: 'read' });
          return this.#child(link).operations().read(link);
        }
        this.asked.push({ at: 'public', op: 'read' });
        this.reads++;
        const view = await this.card.operations().read(this.card.href);
        return {
          ...view,
          help: { what: 'A question for you.', start: 'Answering starts your own exchange.' },
          door: 'public',
          // An inbox address reads with the held address Sess read it by (L-1030).
          ...(new URL(this.href).pathname.startsWith('/a/') ? { heldPath: new URL(this.href).pathname } : {}),
        };
      },
      send: async (link, request, secret) => {
        if (link !== this.href) {
          this.asked.push({ at: 'private', op: 'send' });
          return this.#child(link).operations().send(link, request, secret);
        }
        this.asked.push({ at: 'public', op: 'send' });
        return this.#start(request, secret);
      },
      keep: async (link, secret) => {
        if (link === this.href) {
          this.asked.push({ at: 'public', op: 'keep' });
          this.keeps++;
          throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
        }
        this.asked.push({ at: 'private', op: 'keep' });
        return this.#child(link).operations().keep(link, secret);
      },
      check: async (_link, text, expected) => checkFile(text, expected),
    };
  }

  #start(request: AnswerRequest, secret: string): { revision: number; link?: string } {
    const failure = this.nextStart;
    this.nextStart = undefined;
    this.starts++;
    if (typeof failure === 'object')
      throw api(failure.status, failure.code, 'rejected', failure.retryAfterMs);
    const id = commitment(secret);
    let child = this.children.get(id);
    if (child) {
      if (canonicalJson(child.events[0]!.request) !== canonicalJson(request))
        throw api(409, 'IDEMPOTENCY_CONFLICT');
    } else {
      if (request.revision !== 1) throw api(409, 'SESSION_REVISION_CONFLICT');
      const actions = (this.card.interaction.actions as JsonObject[]).map((a) => a.id);
      if (!actions.includes(request.action_id)) throw api(400, 'ACTION_NOT_FOUND');
      child = new FakeLink();
      child.interaction = structuredClone(this.card.interaction);
      child.events.push({
        commitment: id,
        request: structuredClone(request),
        question: this.card.question(),
      });
      child.state = 'waiting';
      this.children.set(id, child);
    }
    if (failure === 'drop_ack') throw new SessError('unknown_outcome', 'lost', { outcome: 'unknown' });
    if (failure === 'no_link') return { revision: 1 };
    if (failure === 'other_origin')
      return { revision: 1, link: child.href.replace(TEST_ORIGIN, `https://${OTHER_HOST}`) };
    return { revision: 1, link: child.href };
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
   * Public starts' admission facts (L-1031), by intent key: held at the parent (the Ask or inbox),
   * so a child's purge (`intents.delete`) leaves them. This test store models no retention.
   */
  readonly admitted = new Map<string, string>();
  /** Inbox addresses' associations (L-1030), by `aliasKey`: kept across a child's purge. */
  readonly aliases = new Map<string, string>();
  /** Reserved places for own links, by authority and reservation ID: when each was made. */
  readonly reservations = new Map<string, number>();
  #lock = new KeyedLock();
  #admission = new KeyedLock();

  constructor(readonly ownCap = MAX_OWN_LINKS) {}

  view(binding: Binding): AnswerStore {
    const { intents, reads, own, ownCap, reservations, admitted, aliases } = this;
    const admittedNow = (key: string): boolean => {
      const text = admitted.get(key);
      if (text === undefined) return false;
      const record = decodeAdmission(JSON.parse(text), key);
      assertBindingAccess(record.binding, binding);
      return true;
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
        await admission.run(authority, 30_000, async () => {
          if (loadAliasNow(snapshot.linkDigest) !== undefined) throw new AnswerAliasConflict();
          const stored = loadReadNow(snapshot.linkDigest);
          await tick();
          if (!readSaveAllowed(stored, snapshot, observed)) throw new AnswerIntentStale();
          if (alias !== undefined && alias !== snapshot.linkDigest) {
            const at = loadIntentNow(answerKey(binding, alias, snapshot.revision));
            await tick();
            if (aliasDecision(loadAliasNow(alias), snapshot.linkDigest, at) === 'write') {
              const association = aliasOf(snapshot, alias, new Date());
              aliases.set(association.key, JSON.stringify(association));
            }
          }
          reads.set(readKey(snapshot.linkDigest), JSON.stringify(readSaveRecord(stored, snapshot, observed)));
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
          const held = snapshot.door === 'public' && admittedNow(snapshot.key);
          await tick();
          const decision = claimDecision(stored, read, snapshot, held);
          if (decision.kind === 'recover') return decision.intent;
          await room(snapshot.key);
          intents.set(snapshot.key, JSON.stringify(snapshot));
          if (snapshot.door === 'public')
            admitted.set(snapshot.key, JSON.stringify(admissionOf(snapshot, context)));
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
          const reservation = newOwnLinkReservation();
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
        throw new AdapterError('STATE_STORE_FULL', 'Too many own links. Nothing was created.');
    }
  }
}

/** A real wait (a database round trip's place). */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

/** A store whose saves can be made to fail, to stage a failed save or a crash at a chosen point. */
export function faultyStore(
  inner: AnswerStore,
  plan: { failSave?: (record: AnswerIntentRecord, count: number) => 'fail' | 'crash' | undefined },
): AnswerStore {
  let count = 0;
  // An intent's save is its claim or one of its updates, counted together in order.
  const fault = (record: AnswerIntentRecord) => {
    count++;
    const what = plan.failSave?.(record, count);
    if (what === 'fail')
      throw new AdapterError('STATE_STORE_ERROR', 'The answer could not be saved durably.', true);
    if (what === 'crash') throw new Crash('killed while saving');
  };
  const wrapped: AnswerStore = {
    binding: inner.binding,
    loadRead: (d) => inner.loadRead(d),
    saveRead: (r, context, observed, alias) => inner.saveRead(r, context, observed, alias),
    loadAlias: (d) => inner.loadAlias(d),
    loadIntent: (k) => inner.loadIntent(k),
    async claimIntent(record, context) {
      fault(record);
      return inner.claimIntent(record, context);
    },
    async updateIntent(record, expected, context) {
      fault(record);
      return inner.updateIntent(record, expected, context);
    },
    withAnswerLock: (k, w, fn) => inner.withAnswerLock(k, w, fn),
    markOwnLink: (r, place) => inner.markOwnLink(r, place),
    hasOwnLink: (d) => inner.hasOwnLink(d),
    ownAddresses: (f) => inner.ownAddresses(f),
    reserveOwnLink: () => inner.reserveOwnLink(),
    releaseOwnLink: (place) => inner.releaseOwnLink(place),
  };
  if (inner.saveFile) wrapped.saveFile = (k, t) => inner.saveFile!(k, t);
  return wrapped;
}

/** One save as the store was asked for it: which record, and the save context it was given. */
export interface RecordedSave {
  kind: 'read' | 'intent';
  /** The read's link digest, or the intent's key. */
  key: string;
  /** The intent's door, if any (a read's: its record's). */
  door?: 'public';
  context?: AnswerSaveContext;
}

/** A store that passes every call through and records each save with its context, in order. */
export function recordingStore(inner: AnswerStore): { store: AnswerStore; saves: RecordedSave[] } {
  const saves: RecordedSave[] = [];
  const note = (
    kind: RecordedSave['kind'],
    key: string,
    door: 'public' | undefined,
    context?: AnswerSaveContext,
  ) =>
    saves.push({
      kind,
      key,
      ...(door ? { door } : {}),
      ...(context !== undefined ? { context: { ...context } } : {}),
    });
  const store: AnswerStore = {
    binding: inner.binding,
    loadRead: (d) => inner.loadRead(d),
    async saveRead(record, context, observed, alias) {
      note('read', record.linkDigest, record.door, context);
      return inner.saveRead(record, context, observed, alias);
    },
    loadAlias: (d) => inner.loadAlias(d),
    loadIntent: (k) => inner.loadIntent(k),
    async claimIntent(record, context) {
      note('intent', record.key, record.door, context);
      return inner.claimIntent(record, context);
    },
    async updateIntent(record, expected, context) {
      note('intent', record.key, record.door, context);
      return inner.updateIntent(record, expected, context);
    },
    withAnswerLock: (k, w, fn) => inner.withAnswerLock(k, w, fn),
    markOwnLink: (r, place) => inner.markOwnLink(r, place),
    hasOwnLink: (d) => inner.hasOwnLink(d),
    ownAddresses: (f) => inner.ownAddresses(f),
    reserveOwnLink: () => inner.reserveOwnLink(),
    releaseOwnLink: (place) => inner.releaseOwnLink(place),
  };
  if (inner.saveFile) store.saveFile = (k, t) => inner.saveFile!(k, t);
  return { store, saves };
}

/** `AnswerSaveContext.tokenSha256` of a link, computed apart from the connector's own helper. */
export function tokenSha256Of(href: string): string {
  const token = new URL(href).pathname.split('/').pop()!;
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** `AnswerSaveContext.publicLink` of a public link, computed apart from the connector's own helper. */
export function publicLinkOf(href: string): PublicLinkIdentity {
  const [, door, rest] = new URL(href).pathname.split('/');
  return door === 'a'
    ? { kind: 'address', name: rest! }
    : { kind: 'ask', tokenSha256: createHash('sha256').update(rest!, 'utf8').digest('hex') };
}

export { AnswerLockBusy };
