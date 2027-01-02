// sess_answer's durable records: the read served per authority and link, and one intent per
// authority, link and revision.
//
// The link is never stored. Records are keyed by the authority's binding, the link's digest and the
// revision. An intent holds the round's fresh random secret (never derived from a grant or a key),
// its commitment, the exact canonical request, its state and whether a send may have begun. The
// secret never leaves the store except to Keep, on the link it was made for.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ANSWER_MESSAGES,
  PROPOSED_MESSAGES,
  STORE_FULL_MESSAGES,
  UNSIGNED_MESSAGES,
} from './answer-words.js';
import { AdapterError } from './errors.js';
import { canonicalJson } from './internal/shared.js';
import { assertBindingAccess, atomicWrite, checkBinding, syncDirectory, type Binding } from './store.js';
import type { JsonObject } from './validate.js';

/** The answer records' format version. Records of any other version stop before anything is sent. */
export const ANSWER_RECORD_SCHEMA = 1;
/** At most this many unresolved intents (pending, unknown, or accepted with no file returned yet). */
export const MAX_UNRESOLVED_ANSWERS = 100;
/** Resolved intents and reads older than this are removed when room is needed. */
export const ANSWER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The largest saved record. */
const MAX_ANSWER_RECORD_BYTES = 256 * 1024;
/**
 * The local store's bound on the answer records it keeps per profile (reads, intents, admission
 * facts and associations, every generation counted, so it errs towards full), named submissions
 * and calls without one alike. New work (a public card's new read, a new decision) is taken only
 * when every record it adds fits within `MAX_ANSWER_RECORDS - ANSWER_RECOVERY_HEADROOM` (the
 * admission threshold), and is refused before anything is sent otherwise; only a private link's new
 * read (a started exchange's included) may use the headroom, and never past the bound. A call that
 * adds no record (a repeat, a recovery) is never refused for room. Nothing is evicted to make room:
 * only records past their existing retention are removed first, and a public start's admission
 * fact at an inbox address never is.
 */
export const MAX_ANSWER_RECORDS = 20_000;
/** The part of `MAX_ANSWER_RECORDS` that only a private link's new read may use. */
export const ANSWER_RECOVERY_HEADROOM = 1_000;

export type AnswerIntentState = 'pending' | 'unknown' | 'accepted' | 'refused';
export const ANSWER_INTENT_STATES: readonly AnswerIntentState[] = [
  'pending',
  'unknown',
  'accepted',
  'refused',
];

/** What a server refusal before acceptance is reported as, saved on a `refused` intent. */
export type AnswerRefusal =
  'STALE_REVISION' | 'INVALID_ARGUMENTS' | 'NOT_ANSWERABLE' | 'NOT_FOUND' | 'RATE_LIMITED';
const REFUSALS: readonly string[] = [
  'STALE_REVISION',
  'INVALID_ARGUMENTS',
  'NOT_ANSWERABLE',
  'NOT_FOUND',
  'RATE_LIMITED',
];

/** The exact request of one decision, as sent: the revision read, an action and the typed data. */
export interface AnswerRequest {
  revision: number;
  action_id: string;
  data: JsonObject;
}

/** A request as an intent stores it: whole, or for a settled intent without its `data`. */
export type StoredAnswerRequest = Omit<AnswerRequest, 'data'> & { data?: JsonObject };

/** The verified file of an accepted intent: its digest, its round receipt's digest, and where it was saved. */
export interface AnswerFileRecord {
  /** `sha256:` and the hex digest of the file's bytes as Keep returned them. */
  sha256: string;
  /** `sha256:` and the hex digest of the round receipt that is this decision's. */
  receipt: string;
  /** Local store only: the saved file's path. */
  path?: string;
  /**
   * The verified file was larger than a result returns: its size and the bound, in bytes. Keep
   * serves the same file to every repeat, so a repeat answers from this and asks Keep nothing.
   */
  tooLarge?: { size: number; limit: number };
}

/** One intent per authority, link and revision (the design's §3a). */
export interface AnswerIntentRecord {
  schema: typeof ANSWER_RECORD_SCHEMA;
  type: 'sess.answer-intent';
  /** `answerKey(binding, linkDigest, revision)`. */
  key: string;
  binding: Binding;
  linkDigest: string;
  revision: number;
  /**
   * The round's fresh secret: 32 random bytes, base64url. Never shown, logged or returned. Dropped
   * once the intent is `settled` (refused, or accepted with its file saved or recorded too large):
   * it is never used again.
   */
  secret?: string;
  /** Its commitment (`kg-…`): the answer's `client_event_id`. */
  clientEventId: string;
  /**
   * The exact request. A settled intent keeps only its revision and action: its `data` (the answer)
   * is dropped with the secret, since nothing resends, keeps or checks it again.
   */
  request: StoredAnswerRequest;
  /** SHA-256 (hex) of the canonical request, the data included; kept when the data is dropped. */
  requestDigest: string;
  /** The digest of the question read (`sha256:` hex of its canonical JSON): what the receipt signs. */
  questionDigest: string;
  state: AnswerIntentState;
  /** Committed before the first byte is sent: true means the answer may have been sent. */
  sendBegun: boolean;
  /** With `accepted`: Sess's acknowledgment, or only a verified file that is this decision's. */
  acceptedBy?: 'acknowledgment' | 'file';
  /** With `refused`: how the refusal is reported. */
  refusal?: AnswerRefusal;
  file?: AnswerFileRecord;
  /** When the verified file was last saved (local) or returned to the host (hosted). */
  fileReturnedAt?: string;
  /**
   * The `readAt` of the read this intent was made on. A refused intent is replaced only on a later
   * read (reads of one link are saved with strictly increasing `readAt`).
   */
  readAt?: string;
  /**
   * `public`: the intent answers a public link (an Ask's link or an inbox's address), so its answer
   * is the start of the answerer's own exchange. Revision 1 only, but for `agent`.
   */
  door?: 'public';
  /**
   * With `door`: the public link is a connected agent's address, whose Start
   * card holds no question, and this intent is its start: action `start`, empty data, at the card's
   * revision (the agent's binding version, which may be past 1). Its acknowledgment carries a run
   * (`run`), never a private link; a start keeps no signed file.
   */
  agent?: true;
  /**
   * With `agent`, once Sess acknowledged the start: the run it admitted and its participant
   * credential, which reads the run until the agent's first question is ready (then `privateLink`
   * holds that question's private link). The credential is a secret like `secret`: a hosted store
   * seals it at rest; it is never shown, logged or returned, and never leaves the store except to
   * Sess's run read.
   */
  run?: AgentRun;
  /**
   * With `door`, once Sess acknowledged the start: the started exchange's private link, the
   * continuation every later read and answer on the public link goes to. A secret like `secret`:
   * a hosted store seals it at rest; it is never shown, logged or returned, and never leaves the
   * store except to Sess, on its own origin.
   */
  privateLink?: string;
  /**
   * `linkDigest(origin, path)` of the link exactly as it was given when this decision was
   * claimed (its wire origin and spelling), where `linkDigest` is the resolved one (the deployment
   * and the held address). The secret and the request are sent only there: identity never moves a
   * secret. Absent on a record whose `linkDigest` is that literal itself.
   */
  wire?: string;
  /**
   * A named submission's start only (`door` public, at an inbox address, with a `submission_id`):
   * `inbox`, the address's home (the key its unnamed read and decision live under), and
   * `occurrence`, the submission's keyed hash (`submissionOccurrence`, never the ID itself).
   * `linkDigest` is then `occurrenceDigest(inbox, occurrence)`. Both or neither.
   */
  inbox?: string;
  occurrence?: string;
  createdAt: string;
  updatedAt: string;
}

/** A connected agent's run, as its start's acknowledgment gave it. */
export interface AgentRun {
  /** The run's ID (`inv_…`). */
  invocationId: string;
  /** Its participant credential (`sess_pc_…`): a secret. */
  credential: string;
}

/** The forms of `AgentRun`'s members (Sess targets.ts InvocationId; the start's reply). */
export const INVOCATION_ID = /^inv_[0-9A-HJKMNP-TV-Z]{26}$/;
export const PARTICIPANT_CREDENTIAL = /^sess_pc_[A-Za-z0-9_-]{43}$/;

/**
 * True for a read of a connected agent's Start card: one saved with `agent` (Sess said so, and the
 * SDK classified it), a public card whose one action is `start`, with no fields. The shape is
 * checked as well, never instead: a read without `agent` is never one, whatever it looks like.
 */
export function agentCard(
  read: Pick<LinkReadRecord, 'door' | 'state' | 'actions' | 'fields'> & { agent?: unknown },
): boolean {
  const properties = read.fields?.properties;
  return (
    read.agent === true &&
    read.door === 'public' &&
    read.state === 'active' &&
    read.actions.length === 1 &&
    read.actions[0] === 'start' &&
    (properties === undefined ||
      (typeof properties === 'object' &&
        properties !== null &&
        !Array.isArray(properties) &&
        Object.keys(properties).length === 0))
  );
}

export type LinkReadState = 'active' | 'waiting' | 'completed';

/** The latest read this connector served, per authority and link (the design's §2). */
export interface LinkReadRecord {
  schema: typeof ANSWER_RECORD_SCHEMA;
  type: 'sess.answer-read';
  linkDigest: string;
  binding: Binding;
  state: LinkReadState;
  revision: number;
  /** While active: the question's digest, its action IDs and the answer's JSON Schema. */
  questionDigest?: string;
  actions: string[];
  fields?: JsonObject;
  readAt: string;
  /** `public`: a public link's card (its answer starts an exchange). Never on a private link's read. */
  door?: 'public';
  /**
   * A connected agent's Start card: the read said `address_kind: "agent"` and the SDK classified
   * it as a Start card. Only with `door`, and only on a Start card's shape. A read saved without it
   * (every inbox's, and every read an earlier version saved) is never answered as a start.
   */
  agent?: true;
  /**
   * Set by the store, in the same step that admitted the intent made on this read
   * (`claimIntent`). A consumed read admits nothing again: only a later read does. It is kept no
   * longer than any read (the retention, from `readAt`) and holds nothing of the answer.
   */
  consumed?: true;
  /**
   * An active read that said the page accepts no answer from here (`answering`): no answer is made on
   * it. A read saved without it, by an earlier version, is held to Sess's own refusal alone.
   */
  acceptsNoAnswer?: true;
  /**
   * The link was read and what it said could not be used, so no new answer is made here. The other
   * members are those of the read it was saved over, or, where there was none, a `waiting` read's at
   * revision 1, which says nothing of the link. Also set by the store on a read that a refusal it did
   * not observe stands against (`readSaveRecord`).
   */
  unusable?: true;
  /** A named submission's card read only: as on its start (`AnswerIntentRecord.inbox`). Both or neither. */
  inbox?: string;
  occurrence?: string;
}

/**
 * What a read saw of a stored read before it asked Sess: its `readAt` and whether it was consumed,
 * or null for none. Equal to the stored read's, it shows that the read began after that one was
 * saved, with no clock compared: a store never saves two reads of one key with one `readAt`.
 */
export type SeenRead = { readonly readAt: string; readonly consumed: boolean } | null;

/**
 * What `saveRead` takes of a read, so that one that began before an answer was admitted cannot put
 * the consumed read back, nor one that began before a refusal undo it (`readSaveAllowed`).
 * `{ first }`: the read's key was not known before it asked Sess (an inbox address read by a
 * spelling this authority has no association for yet, whose held address only the read names), so
 * nothing at that key was seen; `first` is what was seen at the spelling's own (`spellingToCheck`).
 */
export type ReadObservation = SeenRead | { readonly first: SeenRead };

const isFirst = (observed: ReadObservation): observed is { readonly first: SeenRead } =>
  observed !== null && 'first' in observed;

/** The observation of a stored read (or of none). */
export function observeRead(read: LinkReadRecord | undefined): SeenRead {
  return read === undefined ? null : { readAt: read.readAt, consumed: read.consumed === true };
}

/** Whether `seen` is `stored` as it is now: the read began after `stored` was saved. */
function beganOn(seen: SeenRead, stored: LinkReadRecord): boolean {
  return seen !== null && seen.readAt === stored.readAt && seen.consumed === (stored.consumed === true);
}

/** Whether a read refuses: it said that no answer is taken, or could not be used. */
export function refusesAnswer(read: LinkReadRecord): boolean {
  return read.state !== 'active' || read.acceptsNoAnswer === true || read.unusable === true;
}

/**
 * The one rule every store applies, inside the step that writes the read: a read may be
 * saved over `stored` (this authority's live read of the link, or undefined) when it is later than
 * it, and, if `stored` is consumed, only when the read observed that same consumed read before it
 * asked Sess (a deliberate read made after the answer, not one that began before it). A read that
 * began before an admission and returns after it, even after the intent was purged, is refused. In the
 * same way a read that refuses is replaced by one that does not only when that one observed it. A
 * read that could not be used is always saved, over whatever is there (`readSaveRecord`).
 */
export function readSaveAllowed(
  stored: LinkReadRecord | undefined,
  record: LinkReadRecord,
  observed: ReadObservation,
): boolean {
  // Only claimIntent consumes a read.
  if (record.consumed !== undefined) return false;
  if (stored === undefined || record.unusable === true) return true;
  if (!(Date.parse(record.readAt) > Date.parse(stored.readAt))) return false;
  if (stored.consumed !== true && (!refusesAnswer(stored) || refusesAnswer(record))) return true;
  // One whose key was not known is saved so that it admits nothing (readSaveRecord).
  return isFirst(observed) || beganOn(observed, stored);
}

/**
 * The digest whose read a store loads, in the same step, for `readSaveRecord`'s `spelled`, or none.
 * A read of a spelling that could not be used is kept at the spelling's own digest while its home is
 * not known, so the step that makes the home answerable looks there: for a `{ first }` read always,
 * and for another when it writes the association (`associated`, `aliasDecision`'s).
 */
export function spellingToCheck(
  record: Pick<LinkReadRecord, 'linkDigest' | 'inbox' | 'occurrence'>,
  observed: ReadObservation,
  alias: string | undefined,
  associated: 'write' | 'keep',
): string | undefined {
  if (alias === undefined || alias === aliasHome(record)) return undefined;
  if (associated !== 'write' && !isFirst(observed)) return undefined;
  return record.occurrence === undefined ? alias : occurrenceDigest(alias, record.occurrence);
}

/**
 * The record a store writes once `readSaveAllowed` holds.
 * - A read that could not be used is a mark on `stored`: the stored read, its consumption included,
 *   now unusable and later than it was, so that no read that saw it unmarked replaces it.
 * - A `{ first }` read over a consumed read stays consumed: a read whose key was unknown before it was
 *   made cannot show that it began after the admission, so it admits nothing the consumed read did not.
 * - A read that takes an answer is saved unusable when a refusal it did not observe stands: at its
 *   key (a `{ first }` read) or at its spelling, `spelled`: the read at `spellingToCheck`, or null when
 *   there is none or nothing to check. A `{ first }` read given no `spelled` was not checked, and is
 *   saved unusable too.
 */
export function readSaveRecord(
  stored: LinkReadRecord | undefined,
  record: LinkReadRecord,
  observed: ReadObservation,
  spelled?: LinkReadRecord | null,
): LinkReadRecord {
  if (record.unusable === true) {
    if (stored === undefined) return record;
    const readAt = new Date(Math.max(Date.parse(record.readAt), Date.parse(stored.readAt) + 1));
    return { ...stored, readAt: readAt.toISOString(), unusable: true };
  }
  const first = isFirst(observed);
  const refused =
    !refusesAnswer(record) &&
    ((first && stored !== undefined && refusesAnswer(stored)) ||
      (first && spelled === undefined) ||
      (!!spelled && refusesAnswer(spelled) && !(first && beganOn(observed.first, spelled))));
  return {
    ...record,
    ...(first && stored?.consumed === true ? { consumed: true as const } : {}),
    ...(refused ? { unusable: true as const } : {}),
  };
}

/**
 * The one decision every store makes in `claimIntent`, inside its admission
 * step, given this authority's live intent at the key, its live read of the link and (a public
 * start's key) whether it holds that start's admission fact (`AnswerAdmissionRecord`):
 * - a live intent that is not refused is the decision: `recover` it (nothing is written, the read
 *   is not consumed, and the caller resumes it, never its own record);
 * - a public start whose admission fact is held with no intent at its key (the child's intent was
 *   purged or aged out) was started once already: the claim throws `AnswerStartSpent` and nothing
 *   is written, whatever read, commitment or answer it brings (the public start rule: one initial
 *   public submission per authorized binding, entry and revision; a new read never authorizes
 *   another);
 * - otherwise `insert` the claimed record, which needs the matching unused read (the read the
 *   record was made on: same `readAt` and revision, not consumed) and, over a refused intent, a
 *   read later than the one the refused intent was made on. Without it the claim throws
 *   `AnswerReadSpent` and nothing is written. An insert of a public start writes its admission
 *   fact in the same step (and a named submission's start, its inbox's: `parentAdmissionOf`).
 * `admitted` is whether the fact is held, or the held fact itself. Over a refused intent a held fact
 * is a leftover of that proven refusal (its update removes it, a crash may leave it), unless it was
 * made after the refusal (a named submission's at its inbox, `parentAdmissionOf`): that one spends
 * the start as a held fact over no intent does. A store that passes only a boolean keeps the first
 * reading.
 */
export function claimDecision(
  storedIntent: AnswerIntentRecord | undefined,
  storedRead: LinkReadRecord | undefined,
  record: AnswerIntentRecord,
  admitted: boolean | AnswerAdmissionRecord = false,
): { kind: 'recover'; intent: AnswerIntentRecord } | { kind: 'insert' } {
  if (storedIntent !== undefined && storedIntent.state !== 'refused')
    return { kind: 'recover', intent: storedIntent };
  if (record.door === 'public' && admitted !== false) {
    if (storedIntent === undefined) throw new AnswerStartSpent();
    if (typeof admitted === 'object' && Date.parse(admitted.createdAt) > Date.parse(storedIntent.updatedAt))
      throw new AnswerStartSpent();
  }
  if (
    storedRead === undefined ||
    storedRead.consumed === true ||
    storedRead.readAt !== record.readAt ||
    storedRead.revision !== record.revision ||
    (storedIntent !== undefined &&
      !(Date.parse(record.readAt!) > Date.parse(storedIntent.readAt ?? storedIntent.updatedAt)))
  )
    throw new AnswerReadSpent();
  return { kind: 'insert' };
}

/** What a claimed record must be: a new decision, saved before anything is sent. */
export function checkClaimable(record: AnswerIntentRecord): void {
  if (
    record.state !== 'pending' ||
    record.sendBegun ||
    record.secret === undefined ||
    record.request.data === undefined ||
    record.readAt === undefined ||
    record.acceptedBy !== undefined ||
    record.refusal !== undefined ||
    record.file !== undefined ||
    record.fileReturnedAt !== undefined ||
    record.privateLink !== undefined ||
    record.run !== undefined
  )
    corrupt();
}

/**
 * The one rule every store applies in `updateIntent`, inside the step that writes it: the
 * update replaces `stored` (this authority's live intent at the key) only when it is the same
 * decision (the same commitment) at the version the writer last saw (`expectedUpdatedAt`), and the
 * update is later than it. A missing record (purged, aged out, another generation's) is never
 * inserted by an update, and a writer whose view is stale (its lock lost, another call moved on)
 * changes nothing.
 */
export function updateAllowed(
  stored: AnswerIntentRecord | undefined,
  record: AnswerIntentRecord,
  expectedUpdatedAt: string,
): boolean {
  return (
    stored !== undefined &&
    stored.clientEventId === record.clientEventId &&
    stored.updatedAt === expectedUpdatedAt &&
    Date.parse(record.updatedAt) > Date.parse(expectedUpdatedAt)
  );
}

/**
 * The public start rule: the one fact a public start leaves at its parent, so that "a child,
 * expiring read or prunable intent alone" is not what remembers it. Written by `claimIntent` in
 * the step that inserts a public start's intent, keyed by that intent's key (this authority and
 * generation, the public link's digest, revision 1). It holds nothing of the answer, the secret,
 * the commitment, the read or the link: no payload history. It is never renewed (a later read or
 * claim does not touch it) and is removed only by a proven refusal before acceptance (the
 * `updateIntent` that saves that start as `refused`), or once its parent can no longer be answered:
 * an Ask's after `OWN_LINK_RETENTION_MS` (its link's longest life), an inbox address's never.
 */
export interface AnswerAdmissionRecord {
  schema: typeof ANSWER_RECORD_SCHEMA;
  type: 'sess.answer-admission';
  /**
   * The public start's intent key: `answerKey(binding, linkDigest, revision)`, at revision 1 but for
   * a connected agent's start, which is at its Start card's revision.
   */
  key: string;
  binding: Binding;
  linkDigest: string;
  revision: number;
  /** What its parent is (`PublicLinkIdentity.kind`), which sets how long the fact is kept. */
  entry: 'address' | 'ask';
  createdAt: string;
}

/**
 * The admission fact of the public start `record` claims. `entry` from the save context's public
 * link; without one, `address` (the longer keeping, never the shorter).
 */
export function admissionOf(record: AnswerIntentRecord, context?: AnswerSaveContext): AnswerAdmissionRecord {
  return {
    schema: ANSWER_RECORD_SCHEMA,
    type: 'sess.answer-admission',
    key: record.key,
    binding: record.binding,
    linkDigest: record.linkDigest,
    revision: record.revision,
    entry: context?.publicLink?.kind === 'ask' ? 'ask' : 'address',
    createdAt: record.createdAt,
  };
}

/** True when an admission fact's parent can no longer be answered (an inbox address never). */
export function admissionExpired(record: AnswerAdmissionRecord, now: number): boolean {
  return record.entry === 'ask' && Date.parse(record.createdAt) < now - OWN_LINK_RETENTION_MS;
}

/**
 * True when `updateIntent`, saving `record` over `stored`, gives the public start's admission back:
 * a public start saved as `refused` (a refusal Sess proved before acceptance, on the first send) is
 * not a start, so its fact is removed in the same step.
 */
export function admissionReleased(stored: AnswerIntentRecord, record: AnswerIntentRecord): boolean {
  return record.door === 'public' && record.state === 'refused' && stored.state !== 'refused';
}

/**
 * The second fact the claim that inserts a named submission's start writes in the same step, when
 * none is held at its key: the admission fact of its inbox's unnamed start (`answerKey(binding,
 * inbox, 1)`, an address's: never aged). From then on a call without a `submission_id` starts
 * nothing at that inbox for this authority (`AnswerStartSpent`): a missing ID is never taken as a
 * new submission, nor as the retry of a named one. An unnamed start already decided there is still
 * recovered first (`claimDecision`). It is not released by the named start's refusal. Undefined for
 * any other record.
 */
export function parentAdmissionOf(record: AnswerIntentRecord): AnswerAdmissionRecord | undefined {
  if (record.door !== 'public' || record.inbox === undefined || record.occurrence === undefined)
    return undefined;
  return {
    schema: ANSWER_RECORD_SCHEMA,
    type: 'sess.answer-admission',
    key: answerKey(record.binding, record.inbox, 1),
    binding: record.binding,
    linkDigest: record.inbox,
    revision: 1,
    entry: 'address',
    createdAt: record.createdAt,
  };
}

const LINK_DIGEST = /^ld_[A-Za-z0-9_-]{43}$/;
const ANSWER_KEY = /^sa_[A-Za-z0-9_-]{43}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const COMMITMENT = /^kg-[A-Za-z0-9_-]{43}$/;
const ACTION_ID = /^[a-z][a-z0-9_]{0,31}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEX = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** A private Sess link, whole: an origin and `/n/` or `/s/` with its code, nothing after it. */
const PRIVATE_LINK = /^https?:\/\/[^/?#\s]+\/(?:n\/[A-Za-z0-9_-]{22}|s\/[A-Za-z0-9_-]{43})$/;
/** The Keep grant's domain tag (Sess keep.ts): the commitment is SHA-256 over `<tag>\0<secret>`. */
const KEEP_GRANT_DOMAIN = 'sess.keep-grant/v1';

const b64 = (bytes: Buffer) => bytes.toString('base64url');
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest();

/**
 * A public link's identity, in the form Sess looks the link up by, kept apart from a private link's
 * token hash so the two can never be confused:
 * - `ask`: an Ask's link (`/n/<token>` whose read is a public card): the SHA-256 of its token over
 *   its UTF-8 bytes, 64 lowercase hex digits, the form Sess stores as `asks.link_token_hash`.
 * - `address`: an inbox's address (`/a/<name>`): the name as the link spells it. Sess keys an inbox
 *   by its held address name in the clear (`targets.share_name`) and opens a typed spelling by its
 *   look-alike rules, which a hash cannot pass through, so it is not hashed. It is public.
 */
export type PublicLinkIdentity =
  | { readonly kind: 'ask'; readonly tokenSha256: string }
  | { readonly kind: 'address'; readonly name: string };

/**
 * What a store may use to end a record with what it belongs to, and need not keep. It is never part
 * of the record: a store that keeps nothing of it (the local one) is as correct as one that resolves
 * it. Every save the connector makes carries exactly one of its two members. Neither is ever in a
 * result, a log, an error or a diagnostic, and never the token itself.
 */
export interface AnswerSaveContext {
  /**
   * For a record of a private link (`/n/` or `/s/`, a public start's continuation included): the
   * SHA-256 of the link's token over its UTF-8 bytes, as 64 lowercase hex digits. That is the form
   * Sess stores as `sessions.human_token_hash` (as bytes), so a hosted store can find the link's
   * Session and end the record with it.
   */
  readonly tokenSha256?: string;
  /**
   * For a public link's card read and its start's own intent (every save of it, before and after the
   * start is resolved): the public link's identity, so a hosted store can find the Ask or inbox and
   * end the record with it. The continuation's own records carry `tokenSha256` instead.
   */
  readonly publicLink?: PublicLinkIdentity;
}

/** The form of `AnswerSaveContext.tokenSha256` and of an Ask's `PublicLinkIdentity.tokenSha256`. */
export const TOKEN_SHA256 = /^[0-9a-f]{64}$/;

/** `AnswerSaveContext.publicLink` for a public link's path (`/n/<token>` or `/a/<name>`). */
export function publicLinkIdentity(path: string): PublicLinkIdentity {
  const name = /^\/a\/([A-Za-z0-9-]+)$/.exec(path)?.[1];
  if (name !== undefined) return { kind: 'address', name };
  const token = /^\/n\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
  if (token === undefined) throw new AdapterError('STATE_STORE_ERROR', 'Not a public link.');
  return { kind: 'ask', tokenSha256: createHash('sha256').update(token, 'utf8').digest('hex') };
}

/** `AnswerSaveContext.tokenSha256` for a private link's path (`/n/<token>` or `/s/<token>`). */
export function linkTokenSha256(path: string): string {
  const token = /^\/(?:n|s)\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
  if (token === undefined) throw new AdapterError('STATE_STORE_ERROR', 'Not a private link.');
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The digest a link is stored under: never the link itself. */
export function linkDigest(origin: string, path: string): string {
  return `ld_${b64(sha(`sess.answer-link/v1\u0000${origin}${path}`))}`;
}

/** The identity of an authority, as the answer keys bind it (its generation included). */
function authorityId(binding: Binding): string {
  return 'kind' in binding
    ? canonicalJson({ kind: 'grant', origin: binding.origin, generation: binding.credentialGeneration })
    : canonicalJson({
        kind: 'profile',
        profile: binding.profile,
        origin: binding.origin,
        generation: binding.credentialGeneration,
      });
}

/**
 * The key of the one intent per authority, link and revision. An authority's later generation (a
 * re-issued grant, a changed key) has other keys, so an earlier generation's intent is never resumed.
 */
export function answerKey(binding: Binding, digest: string, revision: number): string {
  return `sa_${b64(sha(`sess.answer-intent/v1\u0000${authorityId(binding)}\u0000${digest}\u0000${revision}`))}`;
}

/**
 * The key of an authority's read of a link: another authority, or a later generation, has another
 * key, so it never finds this read.
 */
export function readKey(binding: Binding, digest: string): string {
  return `sr_${b64(sha(`sess.answer-read/v1\u0000${authorityId(binding)}\u0000${digest}`))}`;
}

/**
 * A `submission_id` as sess_answer takes it: opaque, 1 to 64 characters of letters, digits and
 * `.`, `_`, `:` or `-`, starting with a letter or digit, compared exactly. It names one occurrence
 * that the agent's operator authorized; it grants nothing by itself.
 */
export const SUBMISSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const OCCURRENCE = /^sn_[A-Za-z0-9_-]{43}$/;

/**
 * The occurrence a `submission_id` names for this authority: an HMAC-SHA-256 of the ID keyed by the
 * authority (its generation included), so the same ID under another authority or generation is
 * another occurrence, and no record, log or result holds the ID itself. The key is the authority's
 * identity, not a secret: the hash keeps the ID out of the store, and an ID that must stay
 * unguessable to someone who can read the store must itself be unguessable.
 */
export function submissionOccurrence(binding: Binding, submissionId: string): string {
  if (!SUBMISSION_ID.test(submissionId))
    throw new AdapterError('INVALID_ARGUMENTS', 'submission_id: has an invalid format');
  const key = `sess.answer-submission/v1\u0000${authorityId(binding)}`;
  return `sn_${b64(createHmac('sha256', key).update(submissionId, 'utf8').digest())}`;
}

/**
 * The digest a named submission's records live under: its inbox's home and its occurrence. Its
 * reads, start, admission fact and Keep secret are this occurrence's alone; the inbox's spellings
 * stay associated with the inbox's home (`aliasHome`), shared by every occurrence.
 */
export function occurrenceDigest(inbox: string, occurrence: string): string {
  return `ld_${b64(sha(`sess.answer-occurrence/v1\u0000${inbox}\u0000${occurrence}`))}`;
}

/**
 * Checks a record's `inbox` and `occurrence`: both or neither, on a public card's record only, and
 * never a connected agent's (a named submission is an inbox's only): not an agent's start, and not
 * a read of its Start card.
 */
function checkOccurrence(r: Record<string, unknown>): void {
  if (r.inbox === undefined && r.occurrence === undefined) return;
  if (
    !str(r.inbox, LINK_DIGEST) ||
    !str(r.occurrence, OCCURRENCE) ||
    r.door !== 'public' ||
    r.agent !== undefined ||
    r.linkDigest !== occurrenceDigest(r.inbox, r.occurrence)
  )
    corrupt();
}

/** The commitment of a secret:`kg-` and SHA-256 under the Keep grant's domain (Sess keep.ts). */
export function commitment(secret: string): string {
  return `kg-${b64(createHash('sha256').update(`${KEEP_GRANT_DOMAIN}\u0000${secret}`, 'utf8').digest())}`;
}

/** A fresh round secret: 32 random bytes, made for this round only. */
export function freshSecret(): string {
  return b64(randomBytes(32));
}

/** SHA-256 (hex) of a request's canonical form. */
export function requestDigest(request: AnswerRequest): string {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

/** An unreadable or inconsistent answer record: the signed message, from its one source. */
function corrupt(): never {
  throw new AdapterError('STATE_STORE_ERROR', PROPOSED_MESSAGES.storeInconsistent);
}
function str(value: unknown, regex?: RegExp): value is string {
  return typeof value === 'string' && (!regex || regex.test(value));
}
function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) corrupt();
  return value as Record<string, unknown>;
}
function revisionOk(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 999_999_999;
}

/** Version-checked decode of a saved intent, before any answer is sent (a read may have come first). */
export function decodeAnswerIntent(raw: unknown, expectedKey: string): AnswerIntentRecord {
  const r = obj(raw);
  if (r.schema !== ANSWER_RECORD_SCHEMA || r.type !== 'sess.answer-intent')
    throw new AdapterError(
      'STATE_STORE_ERROR',
      'A saved answer record uses an unsupported format version. It was left unchanged and this call sent no answer.',
    );
  if (r.key !== expectedKey || !str(r.key, ANSWER_KEY)) corrupt();
  checkBinding(r.binding);
  if (!str(r.linkDigest, LINK_DIGEST) || !revisionOk(r.revision)) corrupt();
  if (r.key !== answerKey(r.binding as Binding, r.linkDigest, r.revision)) corrupt();
  if (r.secret === undefined) {
    // Saved without its secret: only a settled intent (see `settled`), which never needs it again.
    if (!str(r.clientEventId, COMMITMENT) || !settled(r as unknown as AnswerIntentRecord)) corrupt();
  } else if (!str(r.secret, SECRET) || r.clientEventId !== commitment(r.secret)) corrupt();
  const q = obj(r.request);
  if (q.revision !== r.revision || !str(q.action_id, ACTION_ID)) corrupt();
  if (q.data === undefined) {
    // Saved without its data: only a settled intent, which keeps its digest alone.
    if (Object.keys(q).length !== 2 || r.secret !== undefined || !str(r.requestDigest, HEX)) corrupt();
    if (!settled(r as unknown as AnswerIntentRecord)) corrupt();
  } else {
    if (Object.keys(q).length !== 3) corrupt();
    obj(q.data);
    let digest: string;
    try {
      digest = requestDigest(q as unknown as AnswerRequest);
    } catch {
      return corrupt();
    }
    if (r.requestDigest !== digest) corrupt();
  }
  if (!str(r.questionDigest, DIGEST)) corrupt();
  if (!ANSWER_INTENT_STATES.includes(r.state as AnswerIntentState) || typeof r.sendBegun !== 'boolean')
    corrupt();
  if (!str(r.createdAt, INSTANT) || !str(r.updatedAt, INSTANT)) corrupt();
  const state = r.state as AnswerIntentState;
  // A send has begun before anything is unknown or accepted.
  if ((state === 'unknown' || state === 'accepted') && !r.sendBegun) corrupt();
  if (
    state === 'accepted'
      ? r.acceptedBy !== 'acknowledgment' && r.acceptedBy !== 'file'
      : r.acceptedBy !== undefined
  )
    corrupt();
  if (state === 'refused' ? !REFUSALS.includes(r.refusal as string) : r.refusal !== undefined) corrupt();
  if (r.file !== undefined) {
    if (state !== 'accepted') corrupt();
    const f = obj(r.file);
    if (!str(f.sha256, DIGEST) || !str(f.receipt, DIGEST) || (f.path !== undefined && !str(f.path)))
      corrupt();
    // Too large: exactly its size and the bound, the size past the bound; never a saved or returned file.
    if (f.tooLarge !== undefined) {
      const t = obj(f.tooLarge);
      const whole = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
      if (
        Object.keys(t).length !== 2 ||
        !whole(t.size) ||
        !whole(t.limit) ||
        (t.size as number) <= (t.limit as number) ||
        f.path !== undefined ||
        r.fileReturnedAt !== undefined
      )
        corrupt();
    }
  }
  if (r.fileReturnedAt !== undefined && (r.file === undefined || !str(r.fileReturnedAt, INSTANT))) corrupt();
  if (r.readAt !== undefined && !str(r.readAt, INSTANT)) corrupt();
  if (r.wire !== undefined && (!str(r.wire, LINK_DIGEST) || r.wire === r.linkDigest)) corrupt();
  if (r.door !== undefined && (r.door !== 'public' || (r.revision !== 1 && r.agent !== true))) corrupt();
  // A connected agent's start: a public door's, its one action `start` and no data (none kept once
  // settled); no file, ever.
  if (
    r.agent !== undefined &&
    (r.agent !== true ||
      r.door !== 'public' ||
      q.action_id !== 'start' ||
      (q.data !== undefined && Object.keys(q.data as object).length !== 0) ||
      r.file !== undefined)
  )
    corrupt();
  // Its run only once it is accepted, in its exact forms.
  if (r.run !== undefined) {
    const run = obj(r.run);
    if (
      r.agent !== true ||
      state !== 'accepted' ||
      Object.keys(run).length !== 2 ||
      !str(run.invocationId, INVOCATION_ID) ||
      !str(run.credential, PARTICIPANT_CREDENTIAL)
    )
      corrupt();
  }
  // A continuation only on a public door's accepted start (an agent's only with its run), and only
  // a private link (never a public one).
  if (
    r.privateLink !== undefined &&
    (r.door !== 'public' ||
      state !== 'accepted' ||
      !str(r.privateLink, PRIVATE_LINK) ||
      (r.agent === true && r.run === undefined))
  )
    corrupt();
  checkOccurrence(r);
  return JSON.parse(JSON.stringify(r)) as AnswerIntentRecord;
}

/** Version-checked decode of a saved read. */
export function decodeLinkRead(raw: unknown, expectedDigest: string): LinkReadRecord {
  const r = obj(raw);
  if (r.schema !== ANSWER_RECORD_SCHEMA || r.type !== 'sess.answer-read') corrupt();
  if (r.linkDigest !== expectedDigest || !str(r.linkDigest, LINK_DIGEST)) corrupt();
  checkBinding(r.binding);
  if (!['active', 'waiting', 'completed'].includes(r.state as string) || !revisionOk(r.revision)) corrupt();
  if (!Array.isArray(r.actions) || !r.actions.every((a) => str(a, ACTION_ID))) corrupt();
  if (r.state === 'active') {
    if (!str(r.questionDigest, DIGEST) || r.actions.length < 1) corrupt();
    obj(r.fields);
  } else if (r.questionDigest !== undefined || r.fields !== undefined || r.actions.length !== 0) corrupt();
  if (!str(r.readAt, INSTANT)) corrupt();
  if (r.door !== undefined && r.door !== 'public') corrupt();
  // A connected agent's Start card only, as it was saved: `true`, on its shape.
  if (
    r.agent !== undefined &&
    !agentCard(r as unknown as Pick<LinkReadRecord, 'door' | 'state' | 'actions' | 'fields' | 'agent'>)
  )
    corrupt();
  if (r.consumed !== undefined && r.consumed !== true) corrupt();
  if (r.acceptsNoAnswer !== undefined && (r.acceptsNoAnswer !== true || r.state !== 'active')) corrupt();
  if (r.unusable !== undefined && r.unusable !== true) corrupt();
  checkOccurrence(r);
  return JSON.parse(JSON.stringify(r)) as LinkReadRecord;
}

/** Version-checked decode of a saved admission fact: exactly its members, nothing else. */
export function decodeAdmission(raw: unknown, expectedKey: string): AnswerAdmissionRecord {
  const r = obj(raw);
  if (r.schema !== ANSWER_RECORD_SCHEMA || r.type !== 'sess.answer-admission') corrupt();
  if (r.key !== expectedKey || !str(r.key, ANSWER_KEY)) corrupt();
  checkBinding(r.binding);
  if (!str(r.linkDigest, LINK_DIGEST) || !revisionOk(r.revision)) corrupt();
  if (r.key !== answerKey(r.binding as Binding, r.linkDigest, r.revision)) corrupt();
  if (r.entry !== 'address' && r.entry !== 'ask') corrupt();
  if (!str(r.createdAt, INSTANT)) corrupt();
  if (Object.keys(r).length !== 8) corrupt();
  return JSON.parse(JSON.stringify(r)) as AnswerAdmissionRecord;
}

/**
 * True for an intent whose secret and answer data are never used again, so it may be saved without
 * them (its requestDigest alone still tells a repeat from another answer): a refused one (a
 * new round on a later read gets a fresh secret), or an accepted one whose verified file this server
 * saved (`file.path`: a repeat returns that path, never asks Keep), or whose verified file was too
 * large to return (`file.tooLarge`: a repeat answers from that, never asks Keep; Keep would serve the
 * same file). Not an accepted one whose file is pending, nor one whose file was returned to a host,
 * which the identical call may need to fetch again: those keep the secret until they age out.
 */
export function settled(
  intent: Pick<AnswerIntentRecord, 'state' | 'door' | 'privateLink'> & {
    file?: { path?: string; tooLarge?: unknown } | undefined;
  },
): boolean {
  if (intent.state === 'refused') return true; // a refused start started no exchange: nothing to reach
  return (
    intent.state === 'accepted' &&
    (typeof intent.file?.path === 'string' || intent.file?.tooLarge !== undefined) &&
    // An accepted public start keeps its secret until its continuation is saved with it: the secret's
    // exact resend is the only other way back to the exchange.
    (intent.door !== 'public' || intent.privateLink !== undefined)
  );
}

/**
 * True for an intent that counts toward the bounded capacity. A connected agent's accepted start
 * has no file: it is resolved once its run is saved with it. An accepted intent whose file was
 * recorded too large is resolved too: nothing more is fetched for it, whether or not an earlier
 * call returned a smaller copy (so recording the outcome never needs a place).
 */
export function unresolved(
  intent: Pick<AnswerIntentRecord, 'state' | 'fileReturnedAt'> &
    Partial<Pick<AnswerIntentRecord, 'agent' | 'run' | 'file'>>,
): boolean {
  if (intent.state === 'accepted' && intent.agent === true) return intent.run === undefined;
  return (
    intent.state === 'pending' ||
    intent.state === 'unknown' ||
    (intent.state === 'accepted' &&
      intent.fileReturnedAt === undefined &&
      intent.file?.tooLarge === undefined)
  );
}

/** Raised by `withAnswerLock` when a live call still holds the lock after the bounded wait. */
export class AnswerLockBusy extends Error {
  constructor() {
    super('Another call is still working on this answer.');
    this.name = 'AnswerLockBusy';
  }
}

/**
 * Raised by `claimIntent` when the read the intent was made on is not there unused: it
 * was consumed by an earlier admission, replaced, aged out, or never saved. Nothing was written.
 */
export class AnswerReadSpent extends Error {
  constructor() {
    super('The read this answer was made on admits nothing now.');
    this.name = 'AnswerReadSpent';
  }
}

/**
 * Raised by `claimIntent` when a public start's admission fact is held with no intent at its key
 *: this authority started that public link once already, and nothing (a new read, a
 * restart, another commitment) starts it again. Nothing was written.
 */
export class AnswerStartSpent extends Error {
  constructor() {
    super('This public link was started once already.');
    this.name = 'AnswerStartSpent';
  }
}

/**
 * Raised by `saveRead` with an association that cannot be made without a second decision
 * or a rename: the digest to associate already holds a decision of its own, or is associated with
 * another key. Nothing was written.
 */
export class AnswerAliasConflict extends Error {
  constructor() {
    super('This spelling of the link holds another decision.');
    this.name = 'AnswerAliasConflict';
  }
}

/**
 * For one authority, an association of a link digest (`linkDigest` of an inbox address's
 * origin and path as given, or of its resolved key) with `home`, the key its read and decision live
 * under: the deployment (the configured API/apex pair) and the held address, or an older key that
 * already held a decision there. Written only by `saveRead`, in the step that saves a verified read,
 * so a later call with that spelling finds the decision and the read before any request (restart
 * included). Two digests only: nothing of the link, the answer or a secret. Never moved or overwritten.
 */
export interface AnswerAliasRecord {
  schema: typeof ANSWER_RECORD_SCHEMA;
  type: 'sess.answer-alias';
  /** `aliasKey(binding, digest)`. */
  key: string;
  binding: Binding;
  digest: string;
  home: string;
  createdAt: string;
}

/**
 * The rule every store applies in `saveRead(record, context, observed, alias)` before it
 * writes anything, in the same admission step, given the digest's existing association (if any)
 * and this authority's intent at the digest's own key for the read's revision: `write` the
 * association, `keep` the one already there, or throw `AnswerAliasConflict`. A digest that holds a
 * decision (any state) is its decision's home and is never associated elsewhere (no rename, no
 * second decision); one associated with another home is never re-pointed.
 */
export function aliasDecision(
  existing: AnswerAliasRecord | undefined,
  home: string,
  aliasIntent: AnswerIntentRecord | undefined,
): 'write' | 'keep' {
  if (aliasIntent !== undefined) throw new AnswerAliasConflict();
  if (existing !== undefined && existing.home !== home) throw new AnswerAliasConflict();
  return existing === undefined ? 'write' : 'keep';
}

const ALIAS_KEY = /^sl_[A-Za-z0-9_-]{43}$/;

/** The key of an authority's association of a digest: another authority or generation has another. */
export function aliasKey(binding: Binding, digest: string): string {
  return `sl_${b64(sha(`sess.answer-alias/v1\u0000${authorityId(binding)}\u0000${digest}`))}`;
}

/**
 * The home a read's association points to, and the digest checked as never itself associated: the
 * read's own key, or for a named submission's read its inbox's home (`LinkReadRecord.inbox`), which
 * every occurrence of that inbox shares. `aliasDecision` takes this as its `home`.
 */
export function aliasHome(record: Pick<LinkReadRecord, 'linkDigest' | 'inbox'>): string {
  return record.inbox ?? record.linkDigest;
}

/** The association a store writes for `aliasDecision`'s `write`: `digest` with `aliasHome(record)`. */
export function aliasOf(record: LinkReadRecord, digest: string, now: Date): AnswerAliasRecord {
  return {
    schema: ANSWER_RECORD_SCHEMA,
    type: 'sess.answer-alias',
    key: aliasKey(record.binding, digest),
    binding: record.binding,
    digest,
    home: aliasHome(record),
    createdAt: now.toISOString(),
  };
}

/** Version-checked decode of a saved association: exactly its members. */
export function decodeAlias(raw: unknown, expectedKey: string): AnswerAliasRecord {
  const r = obj(raw);
  if (r.schema !== ANSWER_RECORD_SCHEMA || r.type !== 'sess.answer-alias') corrupt();
  if (r.key !== expectedKey || !str(r.key, ALIAS_KEY)) corrupt();
  checkBinding(r.binding);
  if (!str(r.digest, LINK_DIGEST) || !str(r.home, LINK_DIGEST) || r.digest === r.home) corrupt();
  if (r.key !== aliasKey(r.binding as Binding, r.digest)) corrupt();
  if (!str(r.createdAt, INSTANT) || Object.keys(r).length !== 7) corrupt();
  return JSON.parse(JSON.stringify(r)) as AnswerAliasRecord;
}

/**
 * Raised by `updateIntent` and `saveRead` when the writer's view is stale: the
 * record is gone or another decision, another call has moved it on, or (a read) an answer was
 * admitted after the read began. Nothing was written.
 */
export class AnswerIntentStale extends Error {
  constructor() {
    super('The saved answer changed since this call read it.');
    this.name = 'AnswerIntentStale';
  }
}

/** True for one of the store's errors by name (a hosted store may bring its own copy of the class). */
export function isStoreError(
  error: unknown,
  name:
    'AnswerLockBusy' | 'AnswerReadSpent' | 'AnswerIntentStale' | 'AnswerStartSpent' | 'AnswerAliasConflict',
): boolean {
  return error instanceof Error && error.name === name;
}

/**
 * The answer store one authority's calls use (local: the profile directory; hosted: the Sess
 * runtime's sealed, grant-bound handle store). One instance is a view bound to `binding`; every
 * record it returns has passed the decoder above and belongs to that authority.
 *
 * Its contract, proven for any implementation by `answerStoreContract` (tests/answer-store-contract.ts):
 * - `loadIntent`/`loadRead` return undefined when there is none, and never another authority's
 *   record; a record of another authority under the same key is not disclosed.
 * - `claimIntent`/`updateIntent`/`saveRead` are durable before they return, whole or not at all; a
 *   failure is an AdapterError `STATE_STORE_ERROR`, and the caller sends nothing.
 * - One decision per key: `claimIntent(record)` is one atomic step under the authority's
 *   admission: it returns the live intent already decided at `record.key` (not refused) unchanged,
 *   or inserts `record` and returns it (`claimDecision`). Two claims for one key, live or stale, end with
 *   one durable commitment, and both callers get it: from any number of processes for a store whose
 *   admission spans them (a hosted store's transaction); within one server process per profile for
 *   the local store, whose admission lock is that process's (the supported boundary). Nothing
 *   else creates an intent: an update never inserts.
 * - One read, one admission: the claim that inserts consumes, in that same step, the read
 *   the record was made on (same `readAt` and revision, not yet consumed; over a refused intent, a
 *   later read than the refused one's), and refuses with `AnswerReadSpent`, writing nothing, when
 *   there is none. `saveRead(record, context, observed)` writes a read only by `readSaveAllowed`:
 *   later than the stored read, and over a consumed read only when `observed` (what the read saw
 *   before it asked Sess) is that consumed read; otherwise it throws `AnswerIntentStale` and writes
 *   nothing. So a read that began before an admission never re-arms it, also after the intent was
 *   purged while the read was kept. A consumed read is kept no longer than any read. A read that
 *   refuses is held to the same: only a read that observed it replaces it with one that takes an
 *   answer. One that could not be used (`unusable`) is always written, as a mark on what is there.
 * - One public start: the claim that inserts a public start (`door`
 *   `public`) writes its `AnswerAdmissionRecord` in that same step, at the parent (a hosted store
 *   ends it with the Ask or inbox of `context.publicLink`, never with the child Session, and keeps
 *   it as long as that parent can be answered or the authority lives, whichever ends first). While
 *   it is held with no intent at its key, every claim of that key throws `AnswerStartSpent` and
 *   writes nothing: no purge of the child's intent, read, later read, restart or commitment
 *   re-arms it. The `updateIntent` that saves the start as `refused` (a refusal Sess proved before
 *   acceptance) removes it in the same step (`admissionReleased`). A store that cannot keep it that
 *   long must refuse the start rather than let it lapse while the parent is still answerable.
 * - One home per inbox address: `saveRead(record, context, observed, alias)` writes the
 *   association of `alias` with `record.linkDigest` (`aliasOf`) and the read in one admission step,
 *   the association first, by `aliasDecision` checked inside that step (a digest holding an intent
 *   of its own, or associated elsewhere, throws `AnswerAliasConflict` and writes nothing).
 *   `loadAlias` finds it from then on, across restarts; it is never moved, replaced or removed
 *   while the store keeps the address's admission fact. A `{ first }` read over a consumed read
 *   stays consumed (`readSaveRecord`). That same step loads the read at `spellingToCheck` and gives
 *   it to `readSaveRecord` (null when there is none or nothing to check), so that a home is never
 *   answerable while a refusal kept at the spelling, and not observed, stands. The association's
 *   home, and the digest that must not itself
 *   be associated, is `aliasHome(record)`: a named submission's read associates spellings with its
 *   inbox's home, never with its own occurrence.
 * - Named submissions: a named submission's records are ordinary records under its occurrence's
 *   digest (`occurrenceDigest`), each with its inbox and occurrence (decoded together). The claim
 *   that inserts a named submission's start also writes, in that same step, its inbox's unnamed
 *   admission fact (`parentAdmissionOf`) when none is held at that key; it is never released by
 *   the named start's refusal, and it is kept as an address's fact is (never by age). A store
 *   passes the held fact (not only `true`) to `claimDecision`, so a refused unnamed start older
 *   than it is not started again.
 * - Own inbox addresses: a mark of kind `address` may carry its `resolution` (the family,
 *   the other exact holders and the fallback, from Sess-Inbox-Resolution). `markOwnLink` over an
 *   existing mark keeps a resolution the new record lacks (`mergeOwnMark`), in one step; a new
 *   resolution replaces it. `ownAddresses(family)` returns this authority's marks of that family
 *   and whether any address mark has no resolution.
 * - Fenced updates: `updateIntent(record, expectedUpdatedAt)` writes only by
 *   `updateAllowed`: the live intent at the key has the same commitment and exactly
 *   `expectedUpdatedAt`, and `record.updatedAt` is later; otherwise `AnswerIntentStale`, nothing
 *   written. A purged, aged-out or other generation's record is not recreated, and a writer whose
 *   lock was lost cannot overwrite the decision of the call that took over.
 * - Admission is atomic per authority (#115-1): a claim or update that would add an unresolved
 *   intent (none unresolved at its key yet) counts this authority's unresolved intents and writes
 *   the record as one step, so two claims for two different keys can never both take the last
 *   place. At `MAX_UNRESOLVED_ANSWERS` it refuses `STATE_STORE_FULL` and writes nothing (the read is
 *   not consumed); it never evicts an unresolved one. Updating an unresolved intent, or writing a
 *   resolved one, needs no place.
 * - Bounded records: settled decisions, admission facts and associations are not bounded by the
 *   unresolved count. A store bounds what it keeps in all (the local store: `MAX_ANSWER_RECORDS`
 *   per profile; a hosted store: its account's ceiling) and at its bound refuses new work
 *   (`STATE_STORE_FULL`, nothing written, before anything is sent) while recovery keeps room (the
 *   local store: `ANSWER_RECOVERY_HEADROOM`; updates never need room). It never evicts a record
 *   that would let a start be made twice.
 * - `withAnswerLock(key, waitMs, fn)` runs `fn` for `key` one holder at a time while the store can
 *   tell (a waiter that does not get it within `waitMs` gets `AnswerLockBusy`, and `fn` does not
 *   run). It serves liveness, not safety: a lock can be lost while `fn` is still alive (a hosted
 *   store's connection ends and another holder is admitted). Safety is the durable decision above,
 *   `claimIntent` and `updateIntent`, never the lifetime of `fn`. The connector writes through
 *   `updateIntent` before each request that could send an answer (its first send, the exact resend
 *   of unknown recovery, the continuation's rediscovery), so a holder that lost the decision sends
 *   nothing new. A request already sent cannot be recalled: what is required is one accepted
 *   effect (one commitment), not exactly one network attempt.
 * - Lock order: the per-intent `withAnswerLock` may be held while the store takes its per-authority
 *   admission step (inside `claimIntent`, `updateIntent`, `saveRead`, `markOwnLink`, `reserveOwnLink`, `releaseOwnLink`); that
 *   step takes no other lock and makes no request, so no cycle is possible.
 * - An intent's `secret` and `privateLink` (a public link's continuation) come back exactly as saved,
 *   and every other member too; a hosted store seals both at rest and never logs them. An intent
 *   saved without its secret (`settled`) comes back without it.
 * - The save context (`AnswerSaveContext`) is never part of a record: a load returns exactly the
 *   record saved, with nothing of the context in it. The connector gives exactly one identity with
 *   every save: `tokenSha256` for a private link's read or intent (a continuation's included), and
 *   `publicLink` for a public link's card read and its start's own intent. (An Ask's link whose first
 *   read could not be used is not known to be public: that mark carries `tokenSha256`.) A store may
 *   use it to end the record with that Session, Ask or inbox, and need not keep it.
 * - `saveFile` (local only) saves a verified file whole, owner-only, never replacing another file,
 *   and returns its path. A hosted store has none: the file is returned to the host.
 */
export interface AnswerStore {
  readonly binding: Binding;
  loadRead(linkDigest: string): Promise<LinkReadRecord | undefined>;
  /**
   * `context`: what the store may use to end the read with its Session (never part of the record).
   * `observed`: what the read saw of the stored read before it asked Sess (`observeRead`); absent
   * means null (none). Written only by `readSaveAllowed`, else `AnswerIntentStale`. Saved as
   * `readSaveRecord` says. `alias`: a digest to associate with `record.linkDigest` in the
   * same step, by `aliasDecision`, before the read is written; `AnswerAliasConflict` writes nothing.
   * A home is never itself associated: a read at a digest that holds an association (`loadAlias`)
   * throws `AnswerAliasConflict` in that same step and writes nothing (no chain), with no helper.
   */
  saveRead(
    record: LinkReadRecord,
    context?: AnswerSaveContext,
    observed?: ReadObservation,
    alias?: string,
  ): Promise<void>;
  /** The association of `digest` (`aliasKey(binding, digest)`), or undefined. */
  loadAlias(digest: string): Promise<AnswerAliasRecord | undefined>;
  loadIntent(key: string): Promise<AnswerIntentRecord | undefined>;
  /**
   * Creates the intent at `record.key`, or returns the one already decided there
   * (`claimDecision`), as one step with admission and the read's consumption (above). `record` is
   * a new decision (`checkClaimable`). `context`: as for `saveRead`.
   */
  claimIntent(record: AnswerIntentRecord, context?: AnswerSaveContext): Promise<AnswerIntentRecord>;
  /**
   * Replaces the live intent at `record.key` when it is the same decision at `expectedUpdatedAt`
   * (`updateAllowed`), else `AnswerIntentStale`; never inserts. `context`: as for `saveRead`.
   */
  updateIntent(
    record: AnswerIntentRecord,
    expectedUpdatedAt: string,
    context?: AnswerSaveContext,
  ): Promise<void>;
  withAnswerLock<T>(key: string, waitMs: number, fn: () => Promise<T>): Promise<T>;
  saveFile?(key: string, text: string): Promise<string>;
  /**
   * Its own links: a mark per link this authority created or was handed by this connector
   * (`ownLinkDigest`, never the link), keyed by `ownLinkKey(binding, digest)`. Durable before
   * return; another authority's or generation's mark is never found by `hasOwnLink`.
   *
   * Places are bounded by `MAX_OWN_LINKS` per authority, counting marks and live reservations,
   * after the ones past `OWN_LINK_RETENTION_MS` are removed (an inbox address never ages). With a
   * `reservation`, the mark settles it (the reserved place becomes the mark's). Without one, a new
   * mark is admitted atomically like an intent: at the bound it refuses `STATE_STORE_FULL` and
   * saves nothing; re-marking a link already marked needs no place.
   */
  markOwnLink(record: OwnLinkRecord, reservation?: OwnLinkReservation): Promise<void>;
  hasOwnLink(digest: string): Promise<boolean>;
  /**
   * This authority's inbox address marks whose resolution is of `family` (`ownLinkDigest` of
   * the family's path), and whether it holds any address mark with no resolution (a digest-only mark,
   * as 0.10 and a create with no `Sess-Inbox-Resolution` wrote it). Another authority's or
   * generation's marks are never counted.
   */
  ownAddresses(family: string): Promise<OwnAddresses>;
  /**
   * Reserves a place, atomically per authority, before a create is dispatched (#115-1): refuses
   * `STATE_STORE_FULL` when none is left, so a full store fails closed and nothing is created. The
   * caller settles it with `markOwnLink` once the create is known to have happened, or releases it
   * with `releaseOwnLink` once it is known not to have. An unknown outcome keeps the reservation: it
   * counts as a link that may exist, and it ages out like a link's mark (`OWN_LINK_RETENTION_MS`
   * after it was made), which is the only thing that releases it then.
   */
  reserveOwnLink(): Promise<OwnLinkReservation>;
  /** Releases a reservation whose create is known not to have happened. Releasing twice is harmless. */
  releaseOwnLink(reservation: OwnLinkReservation): Promise<void>;
}

/** A reserved place for an own link's mark: opaque, this authority's only. */
export interface OwnLinkReservation {
  readonly id: string;
}

/** The form of a reservation's ID. */
export const OWN_LINK_RESERVATION_ID = /^sv_[A-Za-z0-9_-]{43}$/;

/** A fresh reservation ID. */
export function newOwnLinkReservation(): OwnLinkReservation {
  return { id: `sv_${b64(randomBytes(32))}` };
}

/** At most this many marks of own links per authority. */
export const MAX_OWN_LINKS = 20_000;
/**
 * A private or Ask link's mark is kept this long: longer than a plan's link lifetime (30 days)
 * with every extension. An inbox address is permanent, and so is its mark.
 */
export const OWN_LINK_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

/** A link this authority created or was handed by this connector (its digest only). */
export interface OwnLinkRecord {
  schema: typeof ANSWER_RECORD_SCHEMA;
  type: 'sess.own-link';
  /** `ownLinkKey(binding, linkDigest)`. */
  key: string;
  binding: Binding;
  /** `ownLinkDigest(path)`: the link's path only, so either Sess host gives the same digest. */
  linkDigest: string;
  /** `link` (a private or Ask link, which ages out) or `address` (an inbox's or a shared agent's, which does not). */
  kind: 'link' | 'address';
  /**
   * An address only: how Sess's resolver holds it, from a checked Sess-Inbox-Resolution of
   * an owner operation on this inbox (create, retrieve, share, pause, retire); a shared agent's is
   * written by the connector (agents.ts), since Sess gives none. Absent: a digest-only mark, which
   * tells nothing about the other spellings of its family.
   */
  resolution?: OwnAddressResolution;
  createdAt: string;
}

/** An own address's resolution: digests only, never a name. */
export interface OwnAddressResolution {
  /** `ownLinkDigest` of the family's path (`/a/` and the held name without hyphens). */
  family: string;
  /** The digests of the family's other held spellings (retired holders included), sorted. */
  otherExact: string[];
  /** Whether a spelling of the family no exact holder has opens this inbox. */
  fallback: boolean;
}

/** `AnswerStore.ownAddresses`: one family's resolved own addresses, and the digest-only flag. */
export interface OwnAddresses {
  marks: { linkDigest: string; otherExact: readonly string[]; fallback: boolean }[];
  digestOnly: boolean;
}

/**
 * The selector every caller applies before any request to an inbox address whose own digest
 * is `digest` and whose family's own addresses are `own`, after `hasOwnLink(digest)` (an exact own
 * mark) found none: `own` when one of this authority's inboxes opens it (no exact holder of the
 * spelling is listed by a mark of the family, and that mark is the fallback winner); `uncertain`
 * when a digest-only mark could open it and nothing excludes it (the spelling's exact holder is
 * known, and it is not that mark, which `hasOwnLink` would have found); `clear` otherwise.
 */
export function ownAddressDecision(digest: string, own: OwnAddresses): 'own' | 'uncertain' | 'clear' {
  if (own.marks.some((m) => m.linkDigest === digest)) return 'own';
  const exactElsewhere = own.marks.some((m) => m.otherExact.includes(digest));
  if (!exactElsewhere && own.marks.some((m) => m.fallback)) return 'own';
  if (own.digestOnly && !exactElsewhere) return 'uncertain';
  return 'clear';
}

/**
 * The mark `markOwnLink` writes over `existing` (the same key's, if any): `record`, keeping the
 * existing resolution when `record` has none (a mark is never made less known), and the earlier
 * creation instant of an address.
 */
export function mergeOwnMark(existing: OwnLinkRecord | undefined, record: OwnLinkRecord): OwnLinkRecord {
  if (existing === undefined || existing.kind !== 'address' || record.kind !== 'address') return record;
  const resolution = record.resolution ?? existing.resolution;
  const { resolution: _drop, ...rest } = record;
  return {
    ...rest,
    ...(resolution ? { resolution } : {}),
    createdAt:
      Date.parse(existing.createdAt) < Date.parse(record.createdAt) ? existing.createdAt : record.createdAt,
  };
}

/** `ownLinkDigest` of an address name's family: its path with the name lowercased, without hyphens. */
export function ownFamilyDigest(name: string): string {
  return ownLinkDigest(`/a/${name.toLowerCase().replace(/-/g, '')}`);
}

const OWN_DIGEST = /^od_[A-Za-z0-9_-]{43}$/;
const OWN_KEY = /^so_[A-Za-z0-9_-]{43}$/;

/**
 * The digest of a link's path, the same for every Sess host it is served on. An inbox address's
 * path is compared without letter case; a code's is exact.
 */
export function ownLinkDigest(path: string): string {
  const normal = path.startsWith('/a/') ? path.toLowerCase() : path;
  return `od_${b64(sha(`sess.own-link/v1\u0000${normal}`))}`;
}

/** The key of an authority's mark of a link: another authority or generation has another key. */
export function ownLinkKey(binding: Binding, digest: string): string {
  return `so_${b64(sha(`sess.own-link-key/v1\u0000${authorityId(binding)}\u0000${digest}`))}`;
}

/** Version-checked decode of a saved mark. */
export function decodeOwnLink(raw: unknown, expectedKey: string): OwnLinkRecord {
  const r = obj(raw);
  if (r.schema !== ANSWER_RECORD_SCHEMA || r.type !== 'sess.own-link') corrupt();
  if (r.key !== expectedKey || !str(r.key, OWN_KEY)) corrupt();
  checkBinding(r.binding);
  if (!str(r.linkDigest, OWN_DIGEST) || r.key !== ownLinkKey(r.binding as Binding, r.linkDigest)) corrupt();
  if (r.kind !== 'link' && r.kind !== 'address') corrupt();
  if (!str(r.createdAt, INSTANT)) corrupt();
  if (r.resolution !== undefined) {
    const s = obj(r.resolution);
    const others = s.otherExact;
    if (
      r.kind !== 'address' ||
      Object.keys(s).length !== 3 ||
      !str(s.family, OWN_DIGEST) ||
      typeof s.fallback !== 'boolean' ||
      !Array.isArray(others) ||
      others.length > 256 ||
      !others.every((o) => str(o, OWN_DIGEST) && o !== r.linkDigest) ||
      new Set(others).size !== others.length
    )
      corrupt();
  }
  return JSON.parse(JSON.stringify(r)) as OwnLinkRecord;
}

/** True when a mark has aged out (an address never does). */
export function ownLinkExpired(record: OwnLinkRecord, now: number): boolean {
  return record.kind === 'link' && Date.parse(record.createdAt) < now - OWN_LINK_RETENTION_MS;
}

/**
 * A per-key, in-process lock with a bounded wait. A waiter that gives up never runs and never
 * breaks the queue: its turn passes at once to the next.
 */
export class KeyedLock {
  #tails = new Map<string, Promise<void>>();

  async run<T>(key: string, waitMs: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => mine);
    this.#tails.set(key, tail);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'busy'>((resolve) => {
      timer = setTimeout(() => resolve('busy'), Math.max(0, waitMs));
    });
    const got = await Promise.race([previous.then(() => 'ok' as const), timedOut]);
    clearTimeout(timer);
    if (got === 'busy') {
      // Its turn passes on; the queue still waits for the live holder before the next waiter.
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
 * The local store's per-authority admission step, keyed by its directory: shared by every view of a
 * profile in this process (one server process per profile is the supported boundary). It is taken
 * inside the per-intent answer lock and takes nothing else.
 */
const ADMISSION = new KeyedLock();
const ADMISSION_WAIT_MS = 30_000;

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? '';
}

/**
 * The local store: `<stateDir>/profiles/<profile>/answers/`, owner-only, beside the handle records.
 * Owner-private, not encrypted (the design's §3). One server process per profile is the supported
 * boundary, as for handles: the lock is held in this process, so a process that stops holds nothing.
 */
export class ProfileAnswerStore implements AnswerStore {
  readonly binding: Binding;
  readonly #intents: string;
  readonly #reads: string;
  readonly #files: string;
  /** Public starts' admission facts, by intent key. */
  readonly #admitted: string;
  /** Inbox addresses' associations, by `aliasKey`. */
  readonly #aliases: string;
  /** Each authority's index of its inbox address marks. */
  readonly #addresses: string;
  readonly #lock = new KeyedLock();
  readonly #now: () => Date;

  readonly #own: string;
  #maxOwn = MAX_OWN_LINKS;
  #maxRecords = MAX_ANSWER_RECORDS;
  #headroom = ANSWER_RECOVERY_HEADROOM;

  private constructor(binding: Binding, root: string, now: () => Date) {
    this.binding = binding;
    this.#intents = join(root, 'intents');
    this.#reads = join(root, 'reads');
    this.#files = join(root, 'files');
    this.#own = join(root, 'own');
    this.#admitted = join(root, 'admitted');
    this.#aliases = join(root, 'aliases');
    this.#addresses = join(root, 'addresses');
    this.#now = now;
  }

  #admissionPath(key: string): string {
    return join(this.#admitted, `${key}.json`);
  }

  /** This authority's admission fact at `key`, if held (an aged-out one is not). */
  async #admission(key: string): Promise<AnswerAdmissionRecord | undefined> {
    if (!ANSWER_KEY.test(key)) return undefined;
    const raw = await this.#read(this.#admissionPath(key));
    if (raw === undefined) return undefined;
    const record = decodeAdmission(raw, key);
    assertBindingAccess(record.binding, this.binding);
    return admissionExpired(record, this.#now().getTime()) ? undefined : record;
  }

  async markOwnLink(record: OwnLinkRecord, reservation?: OwnLinkReservation): Promise<void> {
    const snapshot = decodeOwnLink(JSON.parse(JSON.stringify(record)), record.key);
    assertBindingAccess(snapshot.binding, this.binding);
    const path = join(this.#own, `${snapshot.key}.json`);
    await this.#admit(this.#own, async () => {
      const reserved =
        reservation !== undefined &&
        OWN_LINK_RESERVATION_ID.test(reservation.id) &&
        existsSync(join(this.#own, `${reservation.id}.json`));
      // A new mark takes a place: its reservation's, or a free one admitted here.
      if (!reserved && !existsSync(path)) await this.#ownRoom();
      let existing: OwnLinkRecord | undefined;
      try {
        const raw = await this.#read(path);
        existing = raw === undefined ? undefined : decodeOwnLink(raw, snapshot.key);
      } catch {
        existing = undefined; // an unreadable mark is replaced by this one, as before
      }
      // An address is listed in the authority's index before its mark is written, so the
      // index never lacks a mark (a listed digest with no mark is skipped when read).
      if (snapshot.kind === 'address') await this.#indexAddress(snapshot.linkDigest);
      await this.#write(this.#own, path, mergeOwnMark(existing, snapshot));
      if (reserved) await this.#unlink(join(this.#own, `${reservation.id}.json`));
    });
  }

  /** The authority's index of its address marks: `addresses/oi_<authority>.json`. */
  #indexPath(): string {
    return join(
      this.#addresses,
      `oi_${b64(sha(`sess.own-address-index/v1\u0000${authorityId(this.binding)}`))}.json`,
    );
  }

  /**
   * One mark file, as far as it can be read: gone; another authority's (its binding names another,
   * whether or not the rest decodes); this authority's address (its digest) or link; or unreadable
   * as this authority's, or as anyone's (it cannot be attributed).
   */
  async #classify(name: string): Promise<'gone' | 'other' | 'link' | 'unreadable' | { address: string }> {
    let text: string;
    try {
      text = await readFile(join(this.#own, name), 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT') return 'gone';
      return 'unreadable';
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return 'unreadable';
    }
    const binding = (raw as { binding?: unknown } | null)?.binding;
    try {
      checkBinding(binding);
      if (authorityId(binding as Binding) !== authorityId(this.binding)) return 'other';
    } catch {
      return 'unreadable';
    }
    try {
      const mark = decodeOwnLink(raw, name.slice(0, -'.json'.length));
      return mark.kind === 'address' ? { address: mark.linkDigest } : 'link';
    } catch {
      return 'unreadable';
    }
  }

  /**
   * Inside the own admission step: the authority's address digests, from its index, or (none yet:
   * marks written before the index existed) from one scan of the profile's marks, which then
   * writes the index.
   * Mark files that cannot be read are listed by name and rechecked on every call (never a saved
   * flag): one that names another authority is dropped, one that becomes readable is counted, and
   * one still unreadable is reported (`STATE_STORE_ERROR`), not guessed at.
   */
  async #addressIndex(): Promise<{ addresses: string[] }> {
    const raw = await this.#read(this.#indexPath()).catch(() => undefined);
    const r = raw as { type?: unknown; addresses?: unknown; unreadable?: unknown } | undefined;
    const NAME = /^so_[A-Za-z0-9_-]{43}\.json$/;
    let index: { addresses: string[]; unreadable: string[] };
    let changed = false;
    if (
      r?.type === 'sess.own-address-index' &&
      Array.isArray(r.addresses) &&
      r.addresses.every((d) => str(d, OWN_DIGEST)) &&
      Array.isArray(r.unreadable) &&
      r.unreadable.every((n) => str(n, NAME))
    )
      index = { addresses: r.addresses as string[], unreadable: r.unreadable as string[] };
    else {
      let names: string[];
      try {
        names = (await readdir(this.#own)).filter((n) => NAME.test(n));
      } catch {
        throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be read.', true);
      }
      index = { addresses: [], unreadable: names };
      changed = true;
    }
    const still: string[] = [];
    for (const name of index.unreadable) {
      const found = await this.#classify(name);
      if (found === 'unreadable') still.push(name);
      else if (typeof found === 'object' && !index.addresses.includes(found.address))
        index.addresses.push(found.address);
    }
    if (still.length !== index.unreadable.length) changed = true;
    index.unreadable = still;
    if (changed)
      await this.#write(this.#addresses, this.#indexPath(), { type: 'sess.own-address-index', ...index });
    if (still.length > 0) corrupt();
    return index;
  }

  async #indexAddress(digest: string): Promise<void> {
    let index: { addresses: string[] };
    try {
      index = await this.#addressIndex();
    } catch (error) {
      // An unreadable mark elsewhere never stops this mark from being written: listed with the rest.
      const raw = (await this.#read(this.#indexPath()).catch(() => undefined)) as
        { addresses?: unknown; unreadable?: unknown } | undefined;
      if (!Array.isArray(raw?.addresses) || !Array.isArray(raw?.unreadable)) throw error;
      index = raw as { addresses: string[] };
    }
    if (index.addresses.includes(digest)) return;
    index.addresses.push(digest);
    await this.#write(this.#addresses, this.#indexPath(), { type: 'sess.own-address-index', ...index });
  }

  async ownAddresses(family: string): Promise<OwnAddresses> {
    return this.#admit(this.#own, async () => {
      const index = await this.#addressIndex();
      const out: OwnAddresses = { marks: [], digestOnly: false };
      for (const digest of index.addresses) {
        const key = ownLinkKey(this.binding, digest);
        const raw = await this.#read(join(this.#own, `${key}.json`)); // unreadable: reported
        if (raw === undefined) continue; // listed before its mark was written, and never written
        const mark = decodeOwnLink(raw, key);
        if (mark.kind !== 'address') continue;
        if (mark.resolution === undefined) out.digestOnly = true;
        else if (mark.resolution.family === family)
          out.marks.push({
            linkDigest: mark.linkDigest,
            otherExact: mark.resolution.otherExact,
            fallback: mark.resolution.fallback,
          });
      }
      return out;
    });
  }

  async reserveOwnLink(): Promise<OwnLinkReservation> {
    return this.#admit(this.#own, async () => {
      await this.#ownRoom();
      const reservation = newOwnLinkReservation();
      await this.#write(this.#own, join(this.#own, `${reservation.id}.json`), {
        type: 'sess.own-link-reservation',
        createdAt: this.#now().toISOString(),
      });
      return reservation;
    });
  }

  async releaseOwnLink(reservation: OwnLinkReservation): Promise<void> {
    if (!OWN_LINK_RESERVATION_ID.test(reservation.id)) return;
    await this.#admit(this.#own, () => this.#unlink(join(this.#own, `${reservation.id}.json`)));
  }

  /** One admission step at a time per authority's directory, across every view in this process. */
  async #admit<T>(directory: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await ADMISSION.run(directory, ADMISSION_WAIT_MS, fn);
    } catch (error) {
      if (error instanceof AnswerLockBusy)
        throw new AdapterError('STATE_STORE_ERROR', 'The local state is busy. Try again.', true);
      throw error;
    }
  }

  async #unlink(path: string): Promise<void> {
    try {
      await rm(path, { force: true });
      await syncDirectory(dirname(path));
    } catch {
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be changed.', true);
    }
  }

  async hasOwnLink(digest: string): Promise<boolean> {
    if (!OWN_DIGEST.test(digest)) return false;
    const key = ownLinkKey(this.binding, digest);
    const raw = await this.#read(join(this.#own, `${key}.json`));
    if (raw === undefined) return false;
    const record = decodeOwnLink(raw, key);
    assertBindingAccess(record.binding, this.binding);
    return !ownLinkExpired(record, this.#now().getTime());
  }

  /**
   * Inside an admission step: a place is free. Counts the profile's marks and reservations by name
   * (every key generation's, so it errs towards full); reads and prunes the aged-out ones only when
   * the count is at the cap. A reservation ages out like a link's mark.
   */
  async #ownRoom(): Promise<void> {
    try {
      const names = (await readdir(this.#own)).filter((n) => /^s[ov]_[A-Za-z0-9_-]{43}\.json$/.test(n));
      if (names.length < this.#maxOwn) return;
      const now = this.#now().getTime();
      let kept = 0;
      for (const name of names) {
        const key = name.slice(0, -5);
        try {
          const raw = JSON.parse(await readFile(join(this.#own, name), 'utf8')) as { createdAt?: unknown };
          const expired = key.startsWith('sv_')
            ? !str(raw.createdAt, INSTANT) || Date.parse(raw.createdAt) < now - OWN_LINK_RETENTION_MS
            : ownLinkExpired(decodeOwnLink(raw, key), now);
          if (expired) await rm(join(this.#own, name), { force: true });
          else kept++;
        } catch {
          kept++; // an unreadable mark is kept for inspection and counts
        }
      }
      if (kept < this.#maxOwn) return;
    } catch {
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be read.', true);
    }
    throw new AdapterError('STATE_STORE_FULL', ANSWER_MESSAGES.ownLinksFull(this.#maxOwn));
  }

  /** Opens the answer store of the profile whose handle store has this binding. */
  static async open(
    stateDir: string,
    profile: string,
    binding: Binding,
    now: () => Date = () => new Date(),
    /** Test seam: the marks of own links kept in this profile (MAX_OWN_LINKS). */
    maxOwnLinks = MAX_OWN_LINKS,
    /** Test seam: the answer records kept in this profile and the recovery headroom among them. */
    records: { max: number; headroom: number } = {
      max: MAX_ANSWER_RECORDS,
      headroom: ANSWER_RECOVERY_HEADROOM,
    },
  ): Promise<ProfileAnswerStore> {
    const root = join(stateDir, 'profiles', profile, 'answers');
    const store = new ProfileAnswerStore(binding, root, now);
    store.#maxOwn = maxOwnLinks;
    store.#maxRecords = records.max;
    store.#headroom = records.headroom;
    try {
      for (const dir of [
        store.#intents,
        store.#reads,
        store.#files,
        store.#own,
        store.#admitted,
        store.#aliases,
        store.#addresses,
      ])
        await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch {
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be prepared.');
    }
    return store;
  }

  async #read(path: string): Promise<unknown | undefined> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT') return undefined;
      throw new AdapterError('STATE_STORE_ERROR', 'The saved answer could not be read.', true);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return corrupt();
    }
  }

  async #write(directory: string, path: string, value: unknown): Promise<void> {
    const content = JSON.stringify(value);
    if (Buffer.byteLength(content) > MAX_ANSWER_RECORD_BYTES)
      throw new AdapterError('STATE_STORE_ERROR', 'The answer record exceeds the local size limit.');
    try {
      await atomicWrite(path, directory, content);
    } catch {
      throw new AdapterError('STATE_STORE_ERROR', 'The answer could not be saved durably.', true);
    }
  }

  async loadRead(digest: string): Promise<LinkReadRecord | undefined> {
    if (!LINK_DIGEST.test(digest)) return undefined;
    const raw = await this.#read(join(this.#reads, `${readKey(this.binding, digest)}.json`));
    if (raw === undefined) return undefined;
    const record = decodeLinkRead(raw, digest);
    assertBindingAccess(record.binding, this.binding);
    return record;
  }

  // The save context is not kept: the local store has no Session to end a record with.
  async saveRead(
    record: LinkReadRecord,
    _context?: AnswerSaveContext,
    observed: ReadObservation = null,
    alias?: string,
  ): Promise<void> {
    const snapshot = decodeLinkRead(JSON.parse(JSON.stringify(record)), record.linkDigest);
    assertBindingAccess(snapshot.binding, this.binding);
    if (alias !== undefined && !LINK_DIGEST.test(alias)) corrupt();
    // In the admission step a claim consumes reads in, so the two never interleave; the
    // association is decided and written in the same step, before the read.
    const home = aliasHome(snapshot);
    await this.#admit(this.#intents, async () => {
      // A home is never itself associated (no chain): a read there would make a second home.
      if ((await this.loadAlias(home)) !== undefined) throw new AnswerAliasConflict();
      const stored = await this.loadRead(snapshot.linkDigest);
      if (!readSaveAllowed(stored, snapshot, observed)) throw new AnswerIntentStale();
      const associate =
        alias !== undefined && alias !== home
          ? aliasDecision(
              await this.loadAlias(alias),
              home,
              await this.loadIntent(answerKey(this.binding, alias, snapshot.revision)),
            )
          : 'keep';
      const spelling = spellingToCheck(snapshot, observed, alias, associate);
      const spelled = spelling === undefined ? undefined : await this.loadRead(spelling);
      // A new read or association is a new record: room first (a public card's read is new work).
      const grows = (stored === undefined ? 1 : 0) + (associate === 'write' ? 1 : 0);
      if (grows > 0) await this.#recordRoom(grows, snapshot.door === 'public');
      if (associate === 'write') {
        const association = aliasOf(snapshot, alias!, this.#now());
        await this.#write(this.#aliases, join(this.#aliases, `${association.key}.json`), association);
      }
      await this.#write(
        this.#reads,
        this.#readPath(snapshot.linkDigest),
        readSaveRecord(stored, snapshot, observed, spelled ?? null),
      );
    });
  }

  async loadAlias(digest: string): Promise<AnswerAliasRecord | undefined> {
    if (!LINK_DIGEST.test(digest)) return undefined;
    const key = aliasKey(this.binding, digest);
    const raw = await this.#read(join(this.#aliases, `${key}.json`));
    if (raw === undefined) return undefined;
    const record = decodeAlias(raw, key);
    assertBindingAccess(record.binding, this.binding);
    return record;
  }

  #readPath(digest: string): string {
    return join(this.#reads, `${readKey(this.binding, digest)}.json`);
  }

  async loadIntent(key: string): Promise<AnswerIntentRecord | undefined> {
    if (!ANSWER_KEY.test(key)) return undefined;
    const raw = await this.#read(join(this.#intents, `${key}.json`));
    if (raw === undefined) return undefined;
    const record = decodeAnswerIntent(raw, key);
    assertBindingAccess(record.binding, this.binding);
    return record;
  }

  /**
   * One admission step per authority: the decision at the key, the room,
   * the intent and its read's consumption. A file system has no transaction: the intent is written
   * first and put back as it was if the read cannot be consumed, so a failed claim leaves neither.
   * (A crash between the two leaves the intent with its read unconsumed: the intent is found first
   * by every later call, and a resolved intent is pruned no sooner than the read it was made on.)
   */
  async claimIntent(record: AnswerIntentRecord, context?: AnswerSaveContext): Promise<AnswerIntentRecord> {
    const snapshot = decodeAnswerIntent(JSON.parse(JSON.stringify(record)), record.key);
    assertBindingAccess(snapshot.binding, this.binding);
    checkClaimable(snapshot);
    const path = join(this.#intents, `${snapshot.key}.json`);
    const publicStart = snapshot.door === 'public';
    const parent = parentAdmissionOf(snapshot);
    return this.#admit(this.#intents, async () => {
      const stored = await this.loadIntent(snapshot.key);
      const read = await this.loadRead(snapshot.linkDigest);
      const held = publicStart ? await this.#admission(snapshot.key) : undefined;
      const decision = claimDecision(stored, read, snapshot, held ?? false);
      if (decision.kind === 'recover') return decision.intent;
      await this.#intentRoom(snapshot.key); // over none or a refused one: a new place
      // A named start's inbox fact, unless one is held there already.
      const parentNew = parent !== undefined && (await this.#admission(parent.key)) === undefined;
      // New records: the intent (over none), its admission fact, and its inbox's (new work).
      await this.#recordRoom((stored ? 0 : 1) + (publicStart && !held ? 1 : 0) + (parentNew ? 1 : 0), true);
      // The intent first, then (a public start) its admission fact and a named start's inbox
      // fact, then the read's consumption; a failure puts back what was written. A crash after the
      // intent leaves an intent every later call finds first, and whose prune keeps its facts (#prune).
      await this.#write(this.#intents, path, snapshot);
      const admission = this.#admissionPath(snapshot.key);
      try {
        if (publicStart) await this.#write(this.#admitted, admission, admissionOf(snapshot, context));
        if (parentNew) await this.#write(this.#admitted, this.#admissionPath(parent.key), parent);
        await this.#write(this.#reads, this.#readPath(snapshot.linkDigest), { ...read!, consumed: true });
      } catch (error) {
        if (parentNew) await this.#unlink(this.#admissionPath(parent.key)).catch(() => undefined);
        if (publicStart)
          await (held ? this.#write(this.#admitted, admission, held) : this.#unlink(admission)).catch(
            () => undefined,
          );
        await (stored ? this.#write(this.#intents, path, stored) : this.#unlink(path)).catch(() => undefined);
        throw error;
      }
      return decodeAnswerIntent(JSON.parse(JSON.stringify(snapshot)), snapshot.key);
    });
  }

  async updateIntent(
    record: AnswerIntentRecord,
    expectedUpdatedAt: string,
    _context?: AnswerSaveContext,
  ): Promise<void> {
    const snapshot = decodeAnswerIntent(JSON.parse(JSON.stringify(record)), record.key);
    assertBindingAccess(snapshot.binding, this.binding);
    const path = join(this.#intents, `${snapshot.key}.json`);
    await this.#admit(this.#intents, async () => {
      const stored = await this.loadIntent(snapshot.key);
      if (!updateAllowed(stored, snapshot, expectedUpdatedAt)) throw new AnswerIntentStale();
      if (unresolved(snapshot) && !unresolved(stored!)) await this.#intentRoom(snapshot.key);
      await this.#write(this.#intents, path, snapshot);
      // A proven refusal gives the public start back (after the refused intent is durable, so a
      // crash between leaves the fact beside a refused intent, which does not block: claimDecision).
      if (admissionReleased(stored!, snapshot)) await this.#unlink(this.#admissionPath(snapshot.key));
    });
  }

  /**
   * Inside an admission step: a place is free for a new unresolved intent at `key`. Counts the other
   * unresolved intents; removes resolved ones and reads past the retention first.
   */
  async #intentRoom(key: string): Promise<void> {
    const open = await this.#prune(key);
    if (open >= MAX_UNRESOLVED_ANSWERS)
      throw new AdapterError(
        'STATE_STORE_FULL',
        `At most ${MAX_UNRESOLVED_ANSWERS} unresolved answers are kept per profile. Resolve one first. This call sent no answer.`,
      );
  }

  /** The answer records this profile keeps (every generation's), by name: never their contents. */
  async #records(): Promise<number> {
    let n = 0;
    try {
      for (const [dir, form] of [
        [this.#intents, /^sa_[A-Za-z0-9_-]{43}\.json$/],
        [this.#reads, /^sr_[A-Za-z0-9_-]{43}\.json$/],
        [this.#admitted, /^sa_[A-Za-z0-9_-]{43}\.json$/],
        [this.#aliases, /^sl_[A-Za-z0-9_-]{43}\.json$/],
      ] as const)
        n += (await readdir(dir)).filter((name) => form.test(name)).length;
    } catch {
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be read.', true);
    }
    return n;
  }

  /**
   * Inside an admission step: room for `grows` new records under the bound (`MAX_ANSWER_RECORDS`,
   * less `ANSWER_RECOVERY_HEADROOM` for new work). At the bound, the records past their retention
   * are removed first (#prune); nothing else is. Refused `STATE_STORE_FULL`, nothing written.
   */
  async #recordRoom(grows: number, newWork: boolean): Promise<void> {
    const limit = newWork ? this.#maxRecords - this.#headroom : this.#maxRecords;
    if ((await this.#records()) + grows <= limit) return;
    await this.#prune();
    if ((await this.#records()) + grows <= limit) return;
    throw new AdapterError(
      'STATE_STORE_FULL',
      newWork
        ? STORE_FULL_MESSAGES.answerRecordsFull(limit, this.#maxRecords)
        : STORE_FULL_MESSAGES.answerRecordsCeiling(this.#maxRecords),
    );
  }

  /**
   * Inside an admission step: removes the resolved intents, reads and Ask admission facts past their
   * retention (an inbox address's admission fact never), and returns how many intents other than at
   * `key` are unresolved.
   */
  async #prune(key?: string): Promise<number> {
    const cutoff = this.#now().getTime() - ANSWER_RETENTION_MS;
    let open = 0;
    try {
      for (const name of await readdir(this.#intents)) {
        const match = /^(sa_[A-Za-z0-9_-]{43})\.json$/.exec(name);
        if (!match || match[1] === key) continue;
        let intent: AnswerIntentRecord;
        try {
          intent = decodeAnswerIntent(
            JSON.parse(await readFile(join(this.#intents, name), 'utf8')),
            match[1]!,
          );
        } catch {
          open++; // an unreadable record is kept for inspection and counts
          continue;
        }
        if (unresolved(intent)) open++;
        else if (Date.parse(intent.updatedAt) < cutoff) {
          // A public start's intent ages out; the fact that it started does not. One saved
          // before the fact existed gets it now (its parent's kind unknown: kept as an address's,
          // the longer). A refused one was no start: its fact, if a crash left one, goes with it.
          if (intent.door === 'public') {
            const admission = this.#admissionPath(intent.key);
            const parent = parentAdmissionOf(intent);
            // The facts it lacks (a crash left one or both) are written before the intent goes, so
            // for a moment the profile holds them and the intent together: never past the bound,
            // even if a crash stops it there. Without that room the intent is kept, as it is,
            // until there is room.
            if (intent.state !== 'refused') {
              const missing =
                (existsSync(admission) ? 0 : 1) +
                (parent !== undefined && !existsSync(this.#admissionPath(parent.key)) ? 1 : 0);
              if (missing > 0 && (await this.#records()) + missing > this.#maxRecords) continue;
            }
            if (intent.state === 'refused') await rm(admission, { force: true });
            else if (!existsSync(admission)) {
              await atomicWrite(admission, this.#admitted, JSON.stringify(admissionOf(intent)));
            }
            // A named start's inbox fact, written with its claim, is never removed (here or anywhere).
            if (parent && !existsSync(this.#admissionPath(parent.key)))
              await atomicWrite(this.#admissionPath(parent.key), this.#admitted, JSON.stringify(parent));
          }
          await rm(join(this.#intents, name), { force: true });
        }
      }
      // An Ask's start is kept as long as an Ask link can live, then removed (an address's never).
      const now = this.#now().getTime();
      for (const name of await readdir(this.#admitted)) {
        const match = /^(sa_[A-Za-z0-9_-]{43})\.json$/.exec(name);
        if (!match) continue;
        try {
          const fact = decodeAdmission(
            JSON.parse(await readFile(join(this.#admitted, name), 'utf8')),
            match[1]!,
          );
          if (admissionExpired(fact, now)) await rm(join(this.#admitted, name), { force: true });
        } catch {
          /* left for inspection */
        }
      }
      for (const name of await readdir(this.#reads)) {
        if (!/^sr_[A-Za-z0-9_-]{43}\.json$/.test(name)) continue;
        try {
          const raw = JSON.parse(await readFile(join(this.#reads, name), 'utf8')) as { linkDigest?: unknown };
          const read = decodeLinkRead(raw, String(raw.linkDigest));
          if (Date.parse(read.readAt) < cutoff) await rm(join(this.#reads, name), { force: true });
        } catch {
          /* left for inspection */
        }
      }
    } catch {
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be read.', true);
    }
    return open;
  }

  withAnswerLock<T>(key: string, waitMs: number, fn: () => Promise<T>): Promise<T> {
    return this.#lock.run(key, waitMs, fn);
  }

  /**
   * Saves the verified file at `files/<key>.json`, owner-only, whole or not at all, never replacing
   * another file: the same bytes already there are this file; anything else there is refused.
   */
  async saveFile(key: string, text: string): Promise<string> {
    if (!ANSWER_KEY.test(key))
      throw new AdapterError('STATE_STORE_ERROR', 'The answer file could not be saved.');
    const path = join(this.#files, `${key}.json`);
    const temporary = join(this.#files, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, text, { mode: 0o600, flag: 'wx', flush: true });
      try {
        await link(temporary, path);
        await syncDirectory(this.#files);
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw error;
        if ((await readFile(path, 'utf8')) !== text)
          throw new AdapterError(
            'STATE_STORE_ERROR',
            'Another file is where the answer file would be saved.',
          );
      }
      return path;
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError('STATE_STORE_ERROR', 'The answer file could not be saved.', true);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
