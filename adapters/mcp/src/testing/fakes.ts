// Test-only doubles for sess_answer: a fake Sess link (read, answer, Keep) behind the connector's
// LinkOperations seam, a fake signer and checker for its files, and a hosted-style answer store.
// No network, no real link, no real credential. The real verifier is not exercised here.
// Exported as @sess.si/mcp/testing; no runtime entry imports it.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { SessError } from '@sess.si/sdk';
import {
  AnswerLockBusy,
  commitment,
  type AgentRun,
  type AnswerIntentRecord,
  type AnswerRequest,
  type AnswerSaveContext,
  type AnswerStore,
  type LinkReadRecord,
  type PublicLinkIdentity,
} from '../answer-store.js';
import type { ExchangeView, ExpectedDecision, LinkOperations, LinkReadView } from '../answer.js';
import { AdapterError } from '../errors.js';
import { canonicalJson } from '../internal/shared.js';
// The hosted-style answer store has its own file, built from @sess.si/mcp/http alone.
export { MemoryAnswerBackend } from './hosted-store.js';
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
  /**
   * What a read says of the agent's result, as the SDK reads it; undefined: an SDK that does not
   * read it. Returned in every state as set, so a test can also play a faulty read.
   */
  agentResult: LinkReadView['agentResult'];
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
    const result = this.agentResult === undefined ? {} : { agentResult: structuredClone(this.agentResult) };
    if (this.state !== 'active') return { state: this.state, revision: this.revision, ...result };
    return {
      ...result,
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
          // An inbox address reads with the held address Sess read it by.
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

/** A run a start at a fake connected agent's address admitted. */
export interface FakeRun {
  id: string;
  credential: string;
  request: AnswerRequest;
  state: ExchangeView['state'];
  /** Its one Session, once the agent asks (a FakeLink, active at revision 1). */
  child?: FakeLink;
  /** The agent's final result, once it reports one (`report`); its run read says null before. */
  result?: Record<string, unknown>;
}

/**
 * A connected agent's address, as the server's tests show it: its read is a
 * Start card at the agent's binding version (`revision`, 3 here, past 1 on purpose) with one
 * action `start` and no fields, naming its start, and starts nothing. A start (that action, empty
 * data, a fresh commitment) admits one run per commitment and returns its ID and participant
 * credential, never a link; the exact same body returns the same run; another body under the same
 * commitment is 409; after revocation, 404. The run is read with its credential (`exchange`):
 * pending until the agent asks (`ask`), then ready with its Session's private link.
 */
export class FakeAgentAddress {
  readonly href = `${TEST_ORIGIN}/a/agent-${randomBytes(3).toString('hex')}`;
  revision = 3;
  /** Unshared: a new start is 404; an exact replay still recovers its run. */
  shared = true;
  /** A Sess that does not say its address is an agent's (no `address_kind`): version skew. */
  unsaid = false;
  readonly runs = new Map<string, FakeRun>();
  readonly revoked = new Set<string>();
  /** Every request that reached the address (reads and starts) and every run read. */
  reads = 0;
  starts = 0;
  runReads = 0;
  /** The next start: applied and its reply lost, acknowledged without its run, or refused. */
  nextStart:
    'drop_ack' | 'no_run' | 'with_link' | { status: number; code: string; retryAfterMs?: number } | undefined;
  /** Every run read fails at the network. */
  runUnreachable = false;
  readonly asked: { at: 'address' | 'private' | 'run'; op: 'read' | 'send' | 'keep' }[] = [];

  card(): JsonObject {
    return {
      title: 'Weekend planner',
      actions: [{ id: 'start', label: 'Start', intent: 'submit' }],
      source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Plans a weekend. Synthetic.' }] },
    };
  }

  /** The agent writes its first question in the run started with `run` (the latest by default). */
  ask(run: FakeRun = [...this.runs.values()].at(-1)!): FakeLink {
    const child = new FakeLink();
    run.child = child;
    run.state = 'ready';
    return child;
  }

  /** The run ends without a question (or after one), as the API reports it. */
  end(
    state: Exclude<ExchangeView['state'], 'pending' | 'ready'>,
    run: FakeRun = [...this.runs.values()].at(-1)!,
  ) {
    run.state = state;
    if (state === 'revoked') this.revoked.add(commitmentOfRun(this, run));
  }

  /** The agent reports its final result for the run (the latest by default), as Sess records it. */
  report(result: Record<string, unknown>, run: FakeRun = [...this.runs.values()].at(-1)!) {
    run.result = result;
  }

  #child(link: string): FakeLink {
    for (const run of this.runs.values()) if (run.child?.href === link) return run.child;
    throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
  }

  operations(): LinkOperations {
    return {
      read: async (link) => {
        if (link !== this.href) {
          this.asked.push({ at: 'private', op: 'read' });
          return this.#child(link).operations().read(link);
        }
        this.asked.push({ at: 'address', op: 'read' });
        this.reads++;
        if (!this.shared) throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
        const interaction = this.card();
        return {
          state: 'active',
          revision: this.revision,
          interaction,
          responseSchema: { type: 'object', properties: {}, additionalProperties: false },
          help: { what: 'An agent.', start: 'Here there is no question yet.' },
          questionDigest: digestOf(interaction),
          door: 'public',
          heldPath: new URL(this.href).pathname,
          // Sess's statement (`address_kind`) and the SDK's classification of it, unless a test
          // plays a Sess that does not say (`unsaid`).
          ...(this.unsaid ? {} : { addressKind: 'agent' as const, startCard: true as const }),
        };
      },
      send: async (link, request, secret) => {
        if (link !== this.href) {
          this.asked.push({ at: 'private', op: 'send' });
          return this.#child(link).operations().send(link, request, secret);
        }
        this.asked.push({ at: 'address', op: 'send' });
        return this.#start(request, secret);
      },
      keep: async (link, secret) => {
        if (link === this.href) {
          this.asked.push({ at: 'address', op: 'keep' });
          throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
        }
        this.asked.push({ at: 'private', op: 'keep' });
        return this.#child(link).operations().keep(link, secret);
      },
      check: async (_link, text, expected) => checkFile(text, expected),
      exchange: async (link, run) => {
        this.asked.push({ at: 'run', op: 'read' });
        this.runReads++;
        if (link !== this.href) throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
        if (this.runUnreachable) throw new SessError('transport', 'unreachable', {});
        const found = [...this.runs.values()].find((r) => r.id === run.invocationId);
        if (!found || found.credential !== run.credential)
          throw new SessError('api', 'Not found.', { status: 404, code: 'NOT_FOUND' });
        const result = found.result ?? null;
        if (found.state === 'ready')
          return { state: 'ready', link: found.child!.href, revision: found.child!.revision, result };
        return { state: found.state, result };
      },
    };
  }

  #start(request: AnswerRequest, secret: string): { revision: number; link?: string; run?: AgentRun } {
    const failure = this.nextStart;
    this.nextStart = undefined;
    this.starts++;
    if (typeof failure === 'object')
      throw api(failure.status, failure.code, 'rejected', failure.retryAfterMs);
    const id = commitment(secret);
    let run = this.runs.get(id);
    if (run) {
      if (this.revoked.has(id)) throw api(404, 'NOT_FOUND');
      if (canonicalJson(run.request) !== canonicalJson(request)) throw api(409, 'IDEMPOTENCY_CONFLICT');
    } else {
      if (!this.shared) throw api(404, 'NOT_FOUND');
      if (request.revision !== this.revision) throw api(409, 'SESSION_REVISION_CONFLICT');
      if (request.action_id !== 'start') throw api(400, 'ACTION_NOT_FOUND');
      if (Object.keys(request.data).length > 0) throw api(400, 'INVALID_SCHEMA');
      run = {
        id: `inv_${'0123456789ABCDEFGHJKMNPQRS'.slice(0, 25)}${this.runs.size}`,
        credential: `sess_pc_${randomBytes(32).toString('base64url')}`,
        request: structuredClone(request),
        state: 'pending',
      };
      this.runs.set(id, run);
    }
    if (failure === 'drop_ack') throw new SessError('unknown_outcome', 'lost', { outcome: 'unknown' });
    if (failure === 'no_run') return { revision: run.request.revision };
    const ack = { revision: run.request.revision, run: { invocationId: run.id, credential: run.credential } };
    if (failure === 'with_link') return { ...ack, link: `${TEST_ORIGIN}/n/${'L'.repeat(22)}` };
    return ack;
  }
}

function commitmentOfRun(address: FakeAgentAddress, run: FakeRun): string {
  for (const [id, r] of address.runs) if (r === run) return id;
  throw new Error('not a run of this address');
}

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

/**
 * Whether `read` is only the mark that a link was read and could not be used: no earlier read, and
 * nothing of what that one said.
 */
export function onlyRefused(read: LinkReadRecord | undefined, address: boolean): boolean {
  if (read === undefined) return false;
  const { schema, type, linkDigest, binding, readAt, ...rest } = read;
  const mark = { state: 'waiting', revision: 1, actions: [], unusable: true };
  return canonicalJson(rest) === canonicalJson(address ? { ...mark, door: 'public' } : mark);
}

export { AnswerLockBusy };
