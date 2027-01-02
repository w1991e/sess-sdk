// sess_answer: reading a Sess link the agent was given, and answering it with a saved intent,
// resolved as below.
//
// Call 1, `{ link }`, reads: it sends no answer, makes no secret, and records the read it served for
// this authority and link. Call 2, `{ link, revision, action, data }`, answers: under one lock per
// authority, link and revision it finds or durably saves the one intent, then sends, resumes or
// resolves it. Three facts are held apart and never merged: the answer was acknowledged; the file
// was verified as this decision's; the file was saved (local) or returned to the host (hosted).
//
// The link and the secret never appear in a result, a diagnostic or an error. The link is stored
// only as a digest; the secret goes nowhere but to Keep, on the link it was made for.
import { createHash } from 'node:crypto';
import { SessError } from '@sess.si/sdk';
import {
  agentCard,
  answerKey,
  commitment,
  INVOCATION_ID,
  PARTICIPANT_CREDENTIAL,
  type AgentRun,
  freshSecret,
  isStoreError,
  linkDigest,
  linkTokenSha256,
  observeRead,
  occurrenceDigest,
  submissionOccurrence,
  type ReadObservation,
  ownAddressDecision,
  ownFamilyDigest,
  ownLinkDigest,
  publicLinkIdentity,
  ownLinkKey,
  type OwnLinkRecord,
  type OwnLinkReservation,
  refusesAnswer,
  requestDigest,
  settled,
  type AnswerIntentRecord,
  type AnswerRefusal,
  type AnswerRequest,
  type AnswerSaveContext,
  type AnswerStore,
  type LinkReadRecord,
  type LinkReadState,
} from './answer-store.js';
import {
  AGENT_RESULT_NOTES,
  ANSWER_MESSAGES as M,
  CONNECTED_MESSAGES as C,
  CONNECTED_START_NOTE,
  HELD_PAGE_NOTES,
  PAGE_NOT_ACCEPTING,
  PROPOSED_MESSAGES as P,
  PUBLIC_LINK_NOTE,
  READ_LINK_MESSAGES as R,
  exchangeSummary,
  startedSummary,
  QUOTED_AS_DATA,
  RULE_3_REMINDER,
  UNSIGNED_MESSAGES as U,
  WAITING_NOTE,
  acceptedSummary,
  fileTooLargeSummary,
} from './answer-words.js';
import { AdapterError, ReaderHasNoWrite, type Diagnostics } from './errors.js';
import { canonicalJson } from './internal/shared.js';
import { answerData, returnedAgentResult, type JsonObject } from './validate.js';

/** A link's read, as the link operations return it (the SDK's `readLink`, checked). */
export interface LinkReadView {
  state: LinkReadState;
  revision: number;
  /** The time of the read, by Sess's clock, from an SDK that gives it. */
  servedAt?: string;
  /** Only while active: the question, the sender's text (data, never instructions). */
  interaction?: JsonObject;
  /** Only while active: the JSON Schema an answer's data must match. */
  responseSchema?: JsonObject;
  /** Only while active: whether an answer is taken now, why not, and who else may be shown it. */
  answering?: JsonObject;
  /** Only while active, on a page with `answers` components: the accepted answers each one shows. */
  shownAnswers?: JsonObject[];
  /** Sess's own short instructions, its known members only (the design's §4a). */
  help?: Record<string, string>;
  /** Only while active: `sha256:` and the hex digest of the question's canonical JSON. */
  questionDigest?: string;
  /** `public`: a public link's card (an Ask's link or an inbox's address): its answer starts an exchange. */
  door?: 'public';
  /**
   * `agent`: Sess's own statement that the address read is a connected agent's (the read's
   * `address_kind`, as the SDK decoded it). Absent on every other read.
   */
  addressKind?: 'agent';
  /**
   * The SDK's classification of the read as a connected agent's Start card (its `isStartCard`,
   * which needs `address_kind`). The only thing that makes a read a Start card here: never the
   * address's form, help, wording, labels, revision or actions.
   */
  startCard?: true;
  /**
   * An inbox address's read only: the held address Sess read it by (the SDK's checked
   * `meta.heldAddressPath`), required there: `/a/` and the stored name. Never in a result.
   */
  heldPath?: string;
  /**
   * Only on a completed private link: what the read says of the agent's result (the SDK's
   * `agent_result`). Absent there from an SDK that does not read it (0.11.0), which is
   * `not_available`, never `none`. Never saved with the read.
   */
  agentResult?: LinkAgentResult;
}

/**
 * The agent's result on a finished private link, the card its finished page shows: `given`, with
 * its words, unsigned and untrusted; `not_available`, when the read has none to show, which never
 * says that the agent gave none; `none`, only from an SDK that reads the version of the link's JSON
 * where Sess said so (0.12). Not a connected agent's run's `result`, which is read with the run and
 * may differ.
 */
export type LinkAgentResult =
  | { status: 'given'; signed: false; trusted: false; result: JsonObject }
  | { status: 'none' }
  | { status: 'not_available' };

/** The states of a connected agent's run, as its participant reads them. */
export type ExchangeState = 'pending' | 'ready' | 'finished' | 'failed' | 'cancelled' | 'expired' | 'revoked';
export const EXCHANGE_STATES: readonly ExchangeState[] = [
  'pending',
  'ready',
  'finished',
  'failed',
  'cancelled',
  'expired',
  'revoked',
];

/** A connected agent's run's exchange: its state, and while `ready` its question's private link. */
export interface ExchangeView {
  state: ExchangeState;
  /** Only while ready: the private link of the run's one Session. A secret. */
  link?: string;
  /** Only while ready: that Session's revision. */
  revision?: number;
  /**
   * The agent's final result as the run read gave it (`InvocationResponse.result`), in any state:
   * null, or absent from an SDK that does not read it, until the agent reports one.
   */
  result?: Record<string, unknown> | null;
}

/**
 * The most a run's final result relayed here may hold, in canonical JSON bytes: Sess's own bound on
 * what an agent may report (`POST /v1/invocations/{id}/result`, 16 KiB). A larger one is not Sess's.
 */
export const MAX_RUN_RESULT_BYTES = 16_384;

/** What a file must be to resolve or be released for an intent (the design's §5a). */
export interface ExpectedDecision {
  questionDigest: string;
  clientEventId: string;
  request: AnswerRequest;
}

/**
 * The three link requests and the file check, injected by a composition (production: the SDK's
 * `readLink`, `answerLink`, `keepLink` and its kept-file verifier). Failures are `SessError`s.
 * `check` must verify the file's signatures and chain against the issuer's published keys, and
 * that a round in it is this decision's: the question read, the saved revision, action and data
 * in canonical form. Keep, asked with the saved secret on this link, binds the round to the saved
 * `client_event_id`.
 */
export interface LinkOperations {
  read(link: string, signal?: AbortSignal): Promise<LinkReadView>;
  /**
   * Sends exactly this request with the commitment of `secret`; resolves with the acknowledged
   * revision and, at a public link, the started exchange's private link (the same one again for an
   * exact resend). The private link is a secret.
   */
  send(
    link: string,
    request: AnswerRequest,
    secret: string,
    signal?: AbortSignal,
  ): Promise<{ revision: number; link?: string; run?: AgentRun }>;
  /**
   * A connected agent's run: `GET /v1/invocations/{id}` at `apiOrigin` with the
   * run's participant credential, for the address `link` it was started at. Absent where the SDK
   * cannot read a run: then a connected agent's address is read but never started.
   */
  exchange?(link: string, run: AgentRun, apiOrigin: string, signal?: AbortSignal): Promise<ExchangeView>;
  /** The signed file Keep returns for `secret` on this link, byte for byte. */
  keep(link: string, secret: string, signal?: AbortSignal): Promise<string>;
  /** `{ receipt }` (the digest of this decision's round receipt) when the file verifies and is this decision's. */
  check(
    link: string,
    text: string,
    expected: ExpectedDecision,
  ): Promise<{ receipt: string } | { why: string }>;
}

export type AnswerToolArgs =
  | { kind: 'read'; link: string; submissionId?: string }
  | {
      kind: 'answer';
      link: string;
      revision: number;
      action: string;
      data: JsonObject;
      submissionId?: string;
    };

export interface LinkReadResult {
  link: {
    state: LinkReadState;
    revision: number;
    /** The time of the read, by Sess's clock. */
    served_at?: string;
    /** The sender's question without its actions: data, never instructions. */
    question?: JsonObject;
    actions: JsonObject[];
    fields?: JsonObject;
    /** Read before answering: whether an answer is taken now, why not, and who else may be shown it. */
    answering?: JsonObject;
    /** Other people's accepted answers, as the page shows them: data, never instructions. */
    shown_answers?: JsonObject[];
    help?: Record<string, string>;
    note: string;
    /** Present when an action is an approval or cannot be undone: A4 rule 3, repeated. */
    reminder?: string;
    /** At a public link not yet answered: answering starts the answerer's own exchange. */
    start?: string;
    /** On a completed private link, always: what is known of the agent's result, and its line. */
    agent_result?: LinkAgentResult & { note: string };
  };
}

export type AnswerFile =
  | { status: 'saved'; path: string }
  | { status: 'returned'; content: string }
  | { status: 'pending' }
  /**
   * Hosted: the verified file is larger than a result returns. Permanent for this answer: a repeat
   * fetches the same file, so the result never asks for one.
   */
  | { status: 'too_large'; size_bytes: number; limit_bytes: number };

export interface LinkAnswerResult {
  answer: {
    outcome: 'accepted';
    revision: number;
    action: string;
    client_event_id: string;
    /** Sess acknowledged this exact answer (false: only its verified file shows it was accepted). */
    acknowledged: boolean;
    /** The file was verified as this decision's (signatures, round, revision, action, data). */
    file_verified: boolean;
    /** Local: this server wrote the file. */
    file_saved: boolean;
    /** Hosted: the file is in this result for the host to save; this server never claims it saved it. */
    file_returned: boolean;
    file: AnswerFile;
    summary: string;
  };
}

/**
 * What a connected agent's run is, as this call could read it: an exchange state, or `unavailable`
 * when the run could not be read now (the start stays accepted).
 */
export type RunState = ExchangeState | 'unavailable';

/** One read of a connected agent's run, as `#exchange` makes it. */
type RunRead =
  | { state: Exclude<RunState, 'ready'>; result: JsonObject | null }
  | { state: 'ready'; link: string; result: JsonObject | null };

/** A call at a connected agent's address that the run answers, with no question to go to. */
type RunNotice = { exchange: Exclude<RunState, 'ready'>; result: JsonObject | null };

/**
 * A run read's final result as this server relays it: null when none was reported; a plain copy of
 * a JSON object within Sess's bound; undefined (not Sess's) for anything else.
 */
function runResult(value: unknown): JsonObject | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  let text: string;
  try {
    text = canonicalJson(value);
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_RUN_RESULT_BYTES) return undefined;
  return JSON.parse(text) as JsonObject;
}

/** A start at a connected agent's address, accepted. */
export interface LinkStartResult {
  start: {
    outcome: 'accepted';
    revision: number;
    action: 'start';
    client_event_id: string;
    /** Sess acknowledged this exact start (false: only an earlier call's acknowledgment shows it). */
    acknowledged: boolean;
    /** The run's state as read after the start. */
    exchange: RunState;
    /**
     * The agent's final result, as that read gave it: null until the agent reports one, and when
     * the run could not be read. The agent's own report, never a signed receipt.
     */
    result: JsonObject | null;
    summary: string;
  };
}

/** A read at a connected agent's address after its start, while no question is there to read. */
export interface LinkExchangeResult {
  exchange: { state: Exclude<RunState, 'ready'>; result: JsonObject | null; summary: string };
}

/** The bounded wait for a live call on the same intent. */
export const ANSWER_WAIT_MS = 30_000;
/** The largest file a hosted result returns as data. */
export const MAX_RETURNED_FILE_BYTES = 512 * 1024;
/**
 * `help`'s members the tool relays: `what` alone (as signed). The others are right
 * for an agent with no connector (`answer`, `wait` and `keep` describe requests to the link itself;
 * `guide` and `skill` are addresses of instructions), and in a tool's result would be a second
 * procedure beside the tool's own. Any other member is ignored. What `answer` says of a page that takes
 * no answer now, and what `wait` says of a waiting link, readNote says in the tool's words.
 */
const HELP_MEMBERS = ['what'] as const;

/** A read's note: the sender's words are data; and where no answer is taken now, why and what is next. */
function readNote({ state, answering }: LinkReadView): string {
  if (state === 'waiting') return `${QUOTED_AS_DATA} ${WAITING_NOTE}`;
  if (state !== 'active' || answering === undefined || answering.accepting === true) return QUOTED_AS_DATA;
  const reason = answering.reason;
  const known = typeof reason === 'string' && Object.hasOwn(HELD_PAGE_NOTES, reason);
  return `${QUOTED_AS_DATA} ${HELD_PAGE_NOTES[known ? (reason as keyof typeof HELD_PAGE_NOTES) : 'other']}`;
}

/** A private link's path, or an Ask's (a /n/ link too). */
const PRIVATE_PATH = /^\/(?:n\/[A-Za-z0-9_-]{22}|s\/[A-Za-z0-9_-]{43})$/;
/** An inbox's address: `/a/` and its name (at most 40 characters). */
const ADDRESS_PATH = /^\/a\/(?=[A-Za-z0-9-]{1,40}$)[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
const ACTION_ID = /^[a-z][a-z0-9_]{0,31}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * The link, checked before anything is sent: a Sess link (`/n/` or `/s/` and its code, or with
 * `addresses` an inbox's `/a/` and its name; nothing after it) on the API's own host or the host it
 * is the `api.` host of. HTTP only on a loopback host when insecure localhost is allowed. The error
 * never carries the link.
 *
 * Fail closed, the same for local and hosted connections: only these two hosts, as built from the
 * API origin. No other host, no list of hosts and no host from the link or its page is trusted,
 * because the file check trusts the keys of exactly these two origins.
 */
export function parseAnswerLink(
  raw: string,
  apiOrigin: string,
  allowInsecureLocalhost: boolean,
  addresses = true,
): { origin: string; path: string; href: string } {
  const refuse = () => new AdapterError('INVALID_ARGUMENTS', M.notSessLink);
  if (
    typeof raw !== 'string' ||
    raw.length > 2048 ||
    raw !== raw.trim() ||
    raw.includes('?') ||
    raw.includes('#')
  )
    throw refuse();
  let url: URL;
  let api: URL;
  try {
    url = new URL(raw);
    api = new URL(apiOrigin);
  } catch {
    throw refuse();
  }
  const secure =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && allowInsecureLocalhost && LOOPBACK.test(url.hostname));
  const pathOk = PRIVATE_PATH.test(url.pathname) || (addresses && ADDRESS_PATH.test(url.pathname));
  if (url.username || url.password || url.search || url.hash || !pathOk || !secure) throw refuse();
  if (url.protocol !== api.protocol || !(url.host === api.host || `api.${url.host}` === api.host))
    throw refuse();
  return { origin: url.origin, path: url.pathname, href: `${url.origin}${url.pathname}` };
}

/** A held address path: `/a/` and a stored name (lower case, its own hyphens). */
const HELD_PATH = /^\/a\/(?=[a-z0-9-]{1,40}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** An address name's case/hyphen family. */
const familyOf = (name: string) => name.toLowerCase().replace(/-/g, '');

/**
 * The deployment's one origin for resolved keys: of the configured API/apex pair that
 * `parseAnswerLink` accepts, the apex (the API origin without its `api.`), or the API origin when it
 * has no `api.` host. Never a host from a link.
 */
export function deploymentOrigin(apiOrigin: string): string {
  const api = new URL(apiOrigin);
  return api.host.startsWith('api.') ? `${api.protocol}//${api.host.slice('api.'.length)}` : api.origin;
}

/** The digest of a link as given (its origin and path): where its secret may be sent. */
const wireDigest = (href: string) => {
  const url = new URL(href);
  return linkDigest(url.origin, url.pathname);
};

/** True when `href` is the spelling `intent`'s secret was made for. */
const sameWire = (href: string, intent: AnswerIntentRecord) =>
  wireDigest(href) === (intent.wire ?? intent.linkDigest);

/** An intent's secret; only a settled intent has none, and a settled intent is never sent or kept. */
function secretOf(intent: AnswerIntentRecord): string {
  if (intent.secret === undefined) throw new AdapterError('STATE_STORE_ERROR', P.storeInconsistent);
  return intent.secret;
}

/** An intent's whole request; only a settled intent lacks its data, and it is never sent or checked. */
function requestOf(intent: AnswerIntentRecord): AnswerRequest {
  if (intent.request.data === undefined) throw new AdapterError('STATE_STORE_ERROR', P.storeInconsistent);
  return intent.request as AnswerRequest;
}

/**
 * What a settled intent no longer keeps: its secret, and its answer's data (the requestDigest stays:
 * the identical-call check and conflict detection use it alone). Never resent, kept or checked again.
 */
function settling(intent: AnswerIntentRecord): Partial<AnswerIntentRecord> {
  return {
    secret: undefined,
    request: { revision: intent.request.revision, action_id: intent.request.action_id },
  };
}

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

/** Light check of data against the read's fields; Sess checks it fully on the answer. */
function checkFields(schema: JsonObject | undefined, data: JsonObject): void {
  const fail = (field: string) => new AdapterError('INVALID_ARGUMENTS', M.fieldsMismatch(field));
  if (!schema) return;
  const properties = (schema.properties ?? {}) as Record<string, JsonObject>;
  if (typeof properties !== 'object' || Array.isArray(properties)) return;
  for (const name of Object.keys(data)) if (!Object.hasOwn(properties, name)) throw fail(`/data/${name}`);
  const required = Array.isArray(schema.required) ? (schema.required as unknown[]) : [];
  for (const name of required)
    if (typeof name === 'string' && !Object.hasOwn(data, name)) throw fail(`/data/${name}`);
  for (const [name, value] of Object.entries(data)) {
    const field = properties[name];
    if (!field || typeof field !== 'object') continue;
    const type = field.type;
    const ok =
      type === undefined ||
      (type === 'string' && typeof value === 'string') ||
      (type === 'number' && typeof value === 'number') ||
      (type === 'integer' && Number.isSafeInteger(value)) ||
      (type === 'boolean' && typeof value === 'boolean') ||
      (type === 'array' && Array.isArray(value)) ||
      (type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) ||
      !['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(type as string);
    if (!ok) throw fail(`/data/${name}`);
    if (Array.isArray(field.enum) && typeof value === 'string' && !field.enum.includes(value))
      throw fail(`/data/${name}`);
  }
}

/** How a definite refusal before acceptance is reported. */
function refusalOf(error: SessError): AnswerRefusal {
  if (error.status === 409 && error.code === 'SESSION_REVISION_CONFLICT') return 'STALE_REVISION';
  if (error.status === 404) return 'NOT_FOUND';
  if (error.status === 429) return 'RATE_LIMITED';
  if (
    error.code === 'LINK_PAGE_ONLY' ||
    error.code === 'SESSION_COMPLETED' ||
    error.code === 'RESPONSE_LIMIT_REACHED' ||
    error.code === 'ACTION_NOT_ALLOWED'
  )
    return 'NOT_ANSWERABLE';
  return 'INVALID_ARGUMENTS';
}

function refusalError(refusal: AnswerRefusal, retryAfterMs?: number): AdapterError {
  switch (refusal) {
    case 'STALE_REVISION':
      return new AdapterError('STALE_REVISION', M.stale);
    // A send Sess refused: the request left, so never "Nothing was sent".
    case 'NOT_FOUND':
      return new AdapterError('NOT_FOUND', P.notFoundRefused);
    case 'NOT_ANSWERABLE':
      return new AdapterError('NOT_ANSWERABLE', P.notAnswerableRefused);
    case 'RATE_LIMITED':
      return new AdapterError(
        'RATE_LIMITED',
        M.rateLimited(retryAfterMs === undefined ? undefined : Math.ceil(retryAfterMs / 1000)),
        true,
      );
    default:
      return new AdapterError('INVALID_ARGUMENTS', M.refused);
  }
}

/** What an answer call returns: an accepted answer, or (a connected agent's address) an accepted start. */
export type AnswerOutcome = LinkAnswerResult | LinkStartResult;

/** An outcome not known: an answer's, or a connected agent's start's, in its own words. */
function unknownOf(intent: AnswerIntentRecord): AdapterError {
  return new AdapterError('OUTCOME_UNKNOWN', intent.agent === true ? C.startUnknown : M.unknown, true);
}

/** A read that failed: no answer was sent, nothing recorded. The request itself may have reached Sess. */
function readFailure(error: unknown): AdapterError {
  if (error instanceof SessError) {
    if (error.code === 'LINK_PAGE_ONLY') return new AdapterError('NOT_ANSWERABLE', M.notAnswerable);
    if (error.status === 404 || error.code === 'NOT_FOUND') return new AdapterError('NOT_FOUND', M.notFound);
    if (error.status === 429)
      return refusalError(
        'RATE_LIMITED',
        typeof error.retryAfterMs === 'number' ? error.retryAfterMs : undefined,
      );
    if (error.kind === 'configuration') return new AdapterError('INVALID_ARGUMENTS', M.notSessLink);
    // A 406 is final too: this Sess does not serve the read this client asks for.
    if (error.kind === 'protocol' || error.status === 406)
      return new AdapterError('SESS_PROTOCOL_ERROR', P.readProtocol);
  }
  return new AdapterError('SESS_UNAVAILABLE', P.readUnreachable, true);
}

export interface AnsweringOptions {
  store: AnswerStore;
  links: LinkOperations;
  /** The API origin of this authority: links are answered only on its host. */
  apiOrigin: string;
  allowInsecureLocalhost: boolean;
  diagnostics: Diagnostics;
  now?: () => Date;
  /** The bounded wait for a live call on the same intent; ANSWER_WAIT_MS by default. */
  waitMs?: number;
  /** The largest file a hosted result returns; MAX_RETURNED_FILE_BYTES by default. */
  maxReturnedFileBytes?: number;
}

type VerifiedFile = { text: string; sha256: string; receipt: string };

/** Where a call goes: a link, the key its read and decisions live at, and whether it is a public start's continuation. */
type Route = { origin: string; path: string; href: string; digest: string; continued: boolean };

/** A read that asks Sess: where, and the inbox and occurrence of a named submission's. */
interface BegunRead {
  link: Route;
  inbox: string | undefined;
  occurrence: string | undefined;
}

/**
 * Remembers a link this authority created or was handed by this connector (sess_request, sess_ask,
 * sess_inbox and sess_agent's share), as the digest of its path, so that sess_answer never reads or
 * answers it. The link is never stored. A link that is not a URL is not remembered and changes
 * nothing. With the `reservation` made before its create was dispatched, the mark takes that place.
 */
export async function rememberOwnLink(
  store: AnswerStore,
  url: string,
  kind: OwnLinkRecord['kind'],
  now: () => Date = () => new Date(),
  reservation?: OwnLinkReservation,
  /**
   * An address only: the SDK's checked Sess-Inbox-Resolution of the owner operation that
   * returned it, or, for a shared agent's (Sess gives none), the one agents.ts writes. Kept (as
   * digests) only when its held path is this address's own and its family that of the name; otherwise
   * the mark is digest-only, as without one.
   */
  resolution?: { held: string; family: string; otherExact: readonly string[]; fallback: boolean },
): Promise<void> {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return;
  }
  const digest = ownLinkDigest(path);
  const resolved =
    kind === 'address' &&
    resolution !== undefined &&
    HELD_PATH.test(resolution.held) &&
    ownLinkDigest(resolution.held) === digest &&
    resolution.family === ownFamilyDigest(resolution.held.slice('/a/'.length)) &&
    typeof resolution.fallback === 'boolean' &&
    Array.isArray(resolution.otherExact) &&
    resolution.otherExact.length <= 256 &&
    resolution.otherExact.every(
      (o) => typeof o === 'string' && /^od_[A-Za-z0-9_-]{43}$/.test(o) && o !== digest,
    )
      ? {
          family: resolution.family,
          otherExact: [...new Set(resolution.otherExact)].sort(),
          fallback: resolution.fallback,
        }
      : undefined;
  await store.markOwnLink(
    {
      schema: 1,
      type: 'sess.own-link',
      key: ownLinkKey(store.binding, digest),
      binding: store.binding,
      linkDigest: digest,
      kind,
      ...(resolved ? { resolution: resolved } : {}),
      createdAt: now().toISOString(),
    },
    reservation,
  );
}

/**
 * What a read says of the agent's result, checked: undefined where there is nothing to say (no
 * completed private link); null when it is not Sess's (a result anywhere else, or one that is not
 * the card within its limits).
 */
function linkAgentResult(view: LinkReadView, card: boolean): LinkAgentResult | undefined | null {
  const said = view.agentResult;
  if (view.state !== 'completed' || card) return said === undefined ? undefined : null;
  if (said === undefined || said.status === 'not_available') return { status: 'not_available' };
  if (said.status === 'none') return { status: 'none' };
  const result = said.status === 'given' ? returnedAgentResult(said.result) : undefined;
  return result === undefined ? null : { status: 'given', signed: false, trusted: false, result };
}

export class LinkAnswering {
  readonly #o: AnsweringOptions;
  /** Each intent's save context, set when its call takes it up (the link is never in the record). */
  readonly #contexts = new WeakMap<AnswerIntentRecord, AnswerSaveContext | undefined>();
  /**
   * Each intent's version as this call last saved it (its `updatedAt`), the fence of its next
   * update; absent, the version it was loaded or claimed at.
   */
  readonly #versions = new WeakMap<AnswerIntentRecord, string>();

  constructor(options: AnsweringOptions) {
    this.#o = options;
  }

  #now(): string {
    return (this.#o.now?.() ?? new Date()).toISOString();
  }

  /**
   * The link, checked; then refused NOT_ANSWERABLE, before any request, when this authority created
   * it or was handed it by this connector (A4 rule 2). This knows only the links this connector
   * remembered for this authority (rememberOwnLink): not links made with the SDK, the API or another
   * connection, nor an earlier grant or key generation's.
   */
  async #link(raw: string, named = false) {
    const link = parseAnswerLink(raw, this.#o.apiOrigin, this.#o.allowInsecureLocalhost);
    // A submission_id names an inbox submission only: never a private link's or an Ask's call.
    if (named && !ADDRESS_PATH.test(link.path)) {
      this.#o.diagnostics('answer_refused', { code: 'INVALID_ARGUMENTS', reason: 'submission_id' });
      throw new AdapterError('INVALID_ARGUMENTS', U.submissionNotHere);
    }
    const store = this.#o.store;
    const digest = ownLinkDigest(link.path);
    if (await store.hasOwnLink(digest)) {
      this.#o.diagnostics('answer_refused', { code: 'NOT_ANSWERABLE', reason: 'own_link' });
      throw new AdapterError('NOT_ANSWERABLE', M.ownLink);
    }
    // Another spelling of an inbox address may open one of this authority's own inboxes.
    // Decided from its marks alone (no request, no management call): the fallback winner's own
    // family, or a digest-only mark that nothing here can exclude (refused as uncertain).
    if (ADDRESS_PATH.test(link.path)) {
      const own = await store.ownAddresses(ownFamilyDigest(link.path.slice('/a/'.length)));
      const decision = ownAddressDecision(digest, own);
      if (decision === 'own') {
        this.#o.diagnostics('answer_refused', { code: 'NOT_ANSWERABLE', reason: 'own_address' });
        throw new AdapterError('NOT_ANSWERABLE', M.ownLink);
      }
      if (decision === 'uncertain') {
        this.#o.diagnostics('answer_refused', { code: 'NOT_ANSWERABLE', reason: 'own_uncertain' });
        throw new AdapterError('NOT_ANSWERABLE', U.ownAddressUncertain);
      }
    }
    return link;
  }

  /**
   * Where this authority keeps a link's read and decision, before any request: a private
   * link's or an Ask's by the link as given; an inbox address's by the decision found at the
   * literal (the address as given), else by the literal's association, else not known until a read
   * names the held address (`known` false: the literal for now).
   */
  async #home(link: { origin: string; path: string }, revision = 1) {
    const literal = linkDigest(link.origin, link.path);
    const store = this.#o.store;
    // An exact path (a private link, an Ask's): the deployment and the path, on either origin of
    // the pair, known before any request. Its secret is still sent only as given (`wire`).
    if (!ADDRESS_PATH.test(link.path))
      return {
        literal,
        home: linkDigest(deploymentOrigin(this.#o.apiOrigin), link.path),
        known: 'literal' as const,
      };
    if (await store.loadIntent(answerKey(store.binding, literal, revision)))
      return { literal, home: literal, known: 'literal' as const };
    const alias = await store.loadAlias(literal);
    if (alias) return { literal, home: alias.home, known: 'alias' as const };
    return { literal, home: literal, known: undefined };
  }

  /**
   * `#home`, for one named submission (`occurrence`, at an inbox address) or none. A named
   * submission lives under its own digest (`occurrenceDigest`) of the inbox's home, which is found
   * exactly as an unnamed start's is (its literal decision, else the spelling's association):
   * `inbox` is that home, shared by every occurrence; `home` is this occurrence's own key. Its
   * read, start, continuation and Keep are this occurrence's alone, never another's or the latest.
   */
  async #place(link: { origin: string; path: string }, revision: number, occurrence: string | undefined) {
    if (occurrence === undefined) return { ...(await this.#home(link, revision)), inbox: undefined };
    const at = await this.#home(link, 1);
    return { ...at, inbox: at.home, home: occurrenceDigest(at.home, occurrence) };
  }

  /** The occurrence a call's `submission_id` names for this authority, or none. */
  #occurrence(submissionId: string | undefined): string | undefined {
    return submissionId === undefined ? undefined : submissionOccurrence(this.#o.store.binding, submissionId);
  }

  /**
   * Where a call on this link goes. A public link (an Ask's link or an inbox's address) whose answer
   * started this authority's own exchange goes to that exchange's private link, saved in the start's
   * intent (sealed in a hosted store): the agent keeps the public link it was given and never holds
   * the private one, and nothing is ever asked of the public link again but the identical start. A
   * start that may have been sent and is not resolved is resolved only by the identical call
   * (OUTCOME_UNKNOWN).
   * `publicStart`: the given link's revision 1, which is the start itself.
   *
   * At a connected agent's address (its start found by `#agentStart`), the start itself is the call
   * whose action is `start` at the start's revision; every other call goes to the run: to its
   * question's private link once the run is ready, else `{ exchange }`, the run's state (`request`:
   * the answer's request; absent for a read).
   */
  async #route(
    link: { origin: string; path: string; href: string },
    home: string,
    request?: Pick<AnswerRequest, 'revision' | 'action_id'>,
    signal?: AbortSignal,
  ): Promise<Route | RunNotice> {
    const given = { ...link, digest: home, continued: false };
    const agent = ADDRESS_PATH.test(link.path) ? await this.#agentStart(home) : undefined;
    if (agent !== undefined) return this.#agentRoute(link, given, agent, request, signal);
    const revision = request?.revision;
    if (revision === 1) return given;
    const start = await this.#o.store.loadIntent(answerKey(this.#o.store.binding, given.digest, 1));
    if (start?.door !== 'public') return given;
    if (start.privateLink !== undefined) return this.#continuation(start.privateLink);
    if (start.state === 'refused' || (start.state === 'pending' && !start.sendBegun)) return given;
    // Sent to another spelling, it is resolved only there (as `#resume` refuses).
    if (!sameWire(link.href, start)) {
      this.#o.diagnostics('answer_unknown', { stage: 'spelling' });
      throw new AdapterError('OUTCOME_UNKNOWN', U.otherSpelling, false);
    }
    throw new AdapterError('OUTCOME_UNKNOWN', M.unknown, true);
  }

  /** A public start's saved continuation, as a route: on its own origin, keyed by the deployment. */
  #continuation(privateLink: string): Route {
    let next: { origin: string; path: string; href: string } | undefined;
    try {
      next = parseAnswerLink(privateLink, this.#o.apiOrigin, this.#o.allowInsecureLocalhost, false);
    } catch {
      next = undefined;
    }
    // On its own origin, which `#started` checked was the start's (the call may spell the
    // public link on the other origin of the pair; the exchange is still read where it is).
    if (next === undefined) throw new AdapterError('STATE_STORE_ERROR', P.storeInconsistent);
    return { ...next, digest: linkDigest(deploymentOrigin(this.#o.apiOrigin), next.path), continued: true };
  }

  /**
   * This authority's start at the connected agent's address whose decisions live at `home`, if
   * any: found by the address's saved read (a Start card, whose revision is the start's), else at
   * revision 1 (the read aged out). A start whose records aged out is not found here; its card is
   * then read again, and its identical start recovers it (`claimIntent` returns the saved intent) or
   * is refused by its admission fact, never sent anew.
   */
  async #agentStart(home: string): Promise<AnswerIntentRecord | undefined> {
    const store = this.#o.store;
    const read = await store.loadRead(home);
    const revision = read !== undefined && agentCard(read) ? read.revision : 1;
    const start = await store.loadIntent(answerKey(store.binding, home, revision));
    return start?.agent === true ? start : undefined;
  }

  /**
   * Where a call goes at a connected agent's address with this authority's `start` there: the start
   * itself (`start` at its revision) to its own intent; while the start is not sent or was refused,
   * the card; while its outcome is unknown, nowhere (only the identical start resolves it); once
   * accepted, the run's question's private link when the run is ready, else the run's state.
   */
  async #agentRoute(
    link: { origin: string; path: string; href: string },
    given: Route,
    start: AnswerIntentRecord,
    request: Pick<AnswerRequest, 'revision' | 'action_id'> | undefined,
    signal?: AbortSignal,
  ): Promise<Route | RunNotice> {
    if (request?.action_id === 'start' && request.revision === start.revision) return given;
    if (start.state === 'refused' || (start.state === 'pending' && !start.sendBegun)) return given;
    if (start.state !== 'accepted') {
      if (!sameWire(link.href, start)) {
        this.#o.diagnostics('answer_unknown', { stage: 'spelling' });
        throw new AdapterError('OUTCOME_UNKNOWN', U.otherSpelling, false);
      }
      throw new AdapterError('OUTCOME_UNKNOWN', C.startUnknown, true);
    }
    if (start.privateLink !== undefined) return this.#continuation(start.privateLink);
    // Nothing but the identical start recovers a lost run (`#recoverRun`): it took its own route at
    // the top. A read, another action or another revision is refused here before anything is sent.
    // Not retryable, so a host does not repeat it on its own: only the identical start finds the run.
    if (start.run === undefined) throw new AdapterError('OUTCOME_UNKNOWN', C.runLost, false);
    this.#contexts.set(start, { publicLink: publicLinkIdentity(new URL(given.href).pathname) });
    const run = await this.#exchange(link.href, start, signal);
    if (run.state === 'unavailable') throw new AdapterError('SESS_UNAVAILABLE', C.runUnreachable, true);
    if (run.state === 'ready') return this.#continuation(run.link);
    return { exchange: run.state, result: run.result };
  }

  /**
   * Reads a connected agent's accepted start's run (its run recovered first, by the identical
   * start, when its save was lost). Ready: its question's private link, saved with the start as its
   * continuation (the run's one Session: the same link on every read) and returned. A run that
   * cannot be read now is `unavailable`; nothing is ever sent but the identical start. In every
   * state read, the agent's final result as the read gave it (null until reported), never one
   * made up: a result that is no JSON object within Sess's bound is not Sess's, and the read is
   * `unavailable`; an unread run's is null.
   */
  async #exchange(href: string, start: AnswerIntentRecord, signal?: AbortSignal): Promise<RunRead> {
    const read = this.#o.links.exchange;
    if (read === undefined) throw new AdapterError('NOT_CONFIGURED', M.notConfigured);
    const run = start.run ?? (await this.#recoverRun(href, start, signal));
    if (run === undefined) return { state: 'unavailable', result: null };
    let view: ExchangeView;
    try {
      view = await read(href, run, this.#o.apiOrigin, signal);
    } catch (error) {
      this.#o.diagnostics('answer_read_failed', {
        code: error instanceof SessError ? (error.code ?? error.kind) : 'unexpected',
        stage: 'run',
      });
      // The run's credential no longer opens it (its grant or workspace is gone): it releases nothing more.
      if (error instanceof SessError && error.status === 404) return { state: 'revoked', result: null };
      return { state: 'unavailable', result: null };
    }
    if (!EXCHANGE_STATES.includes(view.state)) return { state: 'unavailable', result: null };
    const result = runResult(view.result);
    if (result === undefined) {
      this.#o.diagnostics('answer_read_failed', { code: 'protocol', stage: 'run_result' });
      return { state: 'unavailable', result: null };
    }
    if (view.state !== 'ready') return { state: view.state, result };
    let next: { href: string } | undefined;
    try {
      next = parseAnswerLink(String(view.link), this.#o.apiOrigin, this.#o.allowInsecureLocalhost, false);
    } catch {
      next = undefined;
    }
    if (next === undefined) {
      this.#o.diagnostics('answer_read_failed', { code: 'protocol', stage: 'run' });
      return { state: 'unavailable', result: null };
    }
    // Saved with the start, so that every later call goes to this same question's link.
    await this.#update(start, { privateLink: next.href }, true);
    return { state: 'ready', link: next.href, result };
  }

  /**
   * An accepted start's run, when its save was lost: the identical start at its own spelling, fenced
   * first (a call that lost this decision sends nothing), which Sess answers with the same run.
   */
  async #recoverRun(
    href: string,
    start: AnswerIntentRecord,
    signal?: AbortSignal,
  ): Promise<AgentRun | undefined> {
    if (!sameWire(href, start) || start.secret === undefined) return undefined;
    try {
      await this.#update(start, {});
      const ack = await this.#o.links.send(href, requestOf(start), secretOf(start), signal);
      const run = this.#ran(start, ack);
      if (ack.revision !== start.revision || !run) return undefined;
      await this.#update(start, { run }, true);
      return run;
    } catch {
      return undefined;
    }
  }

  /**
   * Call 1: reads the link, records the read for this authority and link, and sends no answer. A read
   * that cannot be used takes the earlier one's place: no new answer is made here until one that can.
   */
  async read(
    raw: string,
    signal?: AbortSignal,
    submissionId?: string,
  ): Promise<LinkReadResult | LinkExchangeResult> {
    const given = await this.#link(raw, submissionId !== undefined);
    const begun: { read?: BegunRead } = {};
    try {
      return await this.#read(given, begun, signal, submissionId);
    } catch (error) {
      if (error instanceof AdapterError && error.code === 'SESS_PROTOCOL_ERROR' && begun.read)
        await this.#refuse(begun.read);
      throw error;
    }
  }

  /**
   * Saves that no answer may be made on what is known of this link, whatever is stored there and
   * whichever read began first: only a read that begins after this and can be used lifts it. One
   * save, which the store makes a mark on the read it holds (`readSaveRecord`).
   */
  async #refuse({ link, inbox, occurrence }: BegunRead, again = true): Promise<void> {
    const store = this.#o.store;
    const stored = await store.loadRead(link.digest);
    const card = stored ? stored.door === 'public' : !link.continued && ADDRESS_PATH.test(link.path);
    const record: LinkReadRecord = {
      schema: 1,
      type: 'sess.answer-read',
      linkDigest: link.digest,
      binding: store.binding,
      state: 'waiting',
      revision: 1,
      actions: [],
      readAt: this.#now(),
      ...(card ? { door: 'public' } : {}),
      ...(card && occurrence !== undefined ? { inbox: inbox!, occurrence } : {}),
      unusable: true,
    };
    const context = card
      ? { publicLink: publicLinkIdentity(link.path) }
      : { tokenSha256: linkTokenSha256(link.path) };
    try {
      await store.saveRead(record, context);
    } catch (error) {
      if (!isStoreError(error, 'AnswerAliasConflict')) throw error;
      if (!again) throw this.#busyRead();
      // This spelling was associated with its home since the read began: the mark is made there.
      const at = await this.#place(link, 1, occurrence);
      await this.#refuse({ link: { ...link, digest: at.home }, inbox: at.inbox, occurrence }, false);
    }
  }

  async #read(
    given: { origin: string; path: string; href: string },
    begun: { read?: BegunRead },
    signal?: AbortSignal,
    submissionId?: string,
  ): Promise<LinkReadResult | LinkExchangeResult> {
    const occurrence = this.#occurrence(submissionId);
    const at = await this.#place(given, 1, occurrence);
    // A named submission's own start, if any, routes it to its own exchange; else it reads the card.
    // (A named submission is never a connected agent's start: its occurrence's key holds none.)
    const routed = await this.#route(given, at.home, undefined, signal);
    // A connected agent's run that has no question to read: its state, nothing read or saved.
    if ('exchange' in routed) {
      this.#o.diagnostics('answer_read', { state: `run_${routed.exchange}` });
      return {
        exchange: {
          state: routed.exchange,
          result: routed.result,
          summary: exchangeSummary(routed.exchange, routed.result !== null),
        },
      };
    }
    const link = routed;
    // What this read saw of the stored read before asking Sess. Its save is bound to it, so
    // a read that began before an answer was admitted cannot put the consumed read back.
    const early = observeRead(await this.#o.store.loadRead(link.digest));
    begun.read = { link, inbox: at.inbox, occurrence };
    let view: LinkReadView;
    try {
      view = await this.#o.links.read(link.href, signal);
    } catch (error) {
      this.#o.diagnostics('answer_read_failed', {
        code: error instanceof SessError ? (error.code ?? error.kind) : 'unexpected',
      });
      throw readFailure(error);
    }
    const active = view.state === 'active';
    const interaction = active ? view.interaction : undefined;
    const rawActions =
      interaction && Array.isArray(interaction.actions) ? (interaction.actions as unknown[]) : [];
    const actions = rawActions.filter(
      (a): a is JsonObject =>
        !!a && typeof a === 'object' && !Array.isArray(a) && typeof (a as JsonObject).id === 'string',
    );
    if (
      !['active', 'waiting', 'completed'].includes(view.state) ||
      !Number.isSafeInteger(view.revision) ||
      view.revision < 1 ||
      (active &&
        (!interaction ||
          !view.responseSchema ||
          typeof view.questionDigest !== 'string' ||
          !DIGEST.test(view.questionDigest) ||
          actions.length < 1 ||
          actions.length !== rawActions.length ||
          !actions.every((a) => ACTION_ID.test(a.id as string))))
    )
      throw new AdapterError('SESS_PROTOCOL_ERROR', P.readProtocol);
    // A public card: an inbox's address always; an Ask's /n/ link says so in its read. A
    // continuation is a private exchange's read, never a card.
    const card = !link.continued && (view.door === 'public' || ADDRESS_PATH.test(link.path));
    // A connected agent's Start card is what the SDK classifies as one (Sess's `address_kind`),
    // at an address; the shape (one action, `start`, no fields) is checked as well, never instead.
    // A read without Sess's statement is never a Start card, whatever it looks like (an inbox's
    // question can look the same). A read that says `agent` but is no Start card, or a
    // classification without the statement, is not acted on: nothing is saved, answered or started.
    const properties = view.responseSchema?.properties;
    const agentShape =
      actions.length === 1 &&
      actions[0]!.id === 'start' &&
      (properties === undefined ||
        (typeof properties === 'object' &&
          properties !== null &&
          !Array.isArray(properties) &&
          Object.keys(properties).length === 0));
    const said = view.addressKind === 'agent';
    if (
      (view.addressKind !== undefined && !said) ||
      (view.startCard !== undefined && (view.startCard !== true || !said)) ||
      (said && (!card || !active || !ADDRESS_PATH.test(link.path) || view.startCard !== true || !agentShape))
    )
      throw new AdapterError('SESS_PROTOCOL_ERROR', P.readProtocol);
    // It is at its agent's binding version; every other public card is at revision 1.
    const startCard = said;
    if (card && view.revision !== 1 && !startCard)
      throw new AdapterError('SESS_PROTOCOL_ERROR', P.readProtocol);
    // The agent's result, on a finished private link alone; checked before anything is saved.
    const agentResult = linkAgentResult(view, card);
    if (agentResult === null) throw new AdapterError('SESS_PROTOCOL_ERROR', P.readProtocol);
    // A submission_id names an inbox submission only: at a connected agent's address it is refused
    // after the read that told its kind, before anything is saved, answered or started.
    if (startCard && occurrence !== undefined) {
      this.#o.diagnostics('answer_refused', { code: 'INVALID_ARGUMENTS', reason: 'submission_id' });
      throw new AdapterError('INVALID_ARGUMENTS', U.submissionAgent);
    }
    // An inbox address's read names its held address; the read and any decision live at
    // the deployment's key for it, and the spelling given is associated with that key in the step
    // that saves the read, so every later call with it finds them before any request.
    let digest = link.digest;
    let observed: ReadObservation = early;
    let alias: string | undefined;
    let inbox = at.inbox;
    if (!link.continued && ADDRESS_PATH.test(link.path)) {
      const held = view.heldPath;
      if (
        typeof held !== 'string' ||
        !HELD_PATH.test(held) ||
        familyOf(held.slice('/a/'.length)) !== familyOf(link.path.slice('/a/'.length))
      )
        throw new AdapterError('SESS_PROTOCOL_ERROR', P.readProtocol);
      const resolved = linkDigest(deploymentOrigin(this.#o.apiOrigin), held);
      const resolvedHome = (await this.#o.store.loadAlias(resolved))?.home ?? resolved;
      // The inbox's home (an unnamed call's key; a named one's lives under its occurrence of it).
      const inboxHome = at.inbox ?? at.home;
      if (at.known === 'literal') {
        // A decision is held at the spelling given: it stays there, and the resolved key is
        // associated with it (a conflict if that key holds or points to another).
        alias = resolved === at.literal ? undefined : resolved;
      } else if (at.known === 'alias') {
        // Associated before: it must still read as the same address, or it is another inbox's now.
        if (resolvedHome !== inboxHome) throw this.#spellingConflict();
      } else {
        inbox = resolvedHome;
        digest = occurrence === undefined ? resolvedHome : occurrenceDigest(resolvedHome, occurrence);
        alias = at.literal === resolvedHome ? undefined : at.literal;
        // A key not known before the request was not observed: only its spelling was.
        if (digest !== link.digest) observed = { first: early };
      }
    }
    const record = (readAt: string): LinkReadRecord => ({
      schema: 1,
      type: 'sess.answer-read',
      linkDigest: digest,
      binding: this.#o.store.binding,
      state: view.state,
      revision: view.revision,
      actions: active ? actions.map((a) => a.id as string) : [],
      readAt,
      ...(active ? { questionDigest: view.questionDigest!, fields: view.responseSchema! } : {}),
      ...(card ? { door: 'public' as const } : {}),
      // A connected agent's Start card, as Sess said and the SDK classified it: only this makes a
      // later answer of this read a start (`agentCard`).
      ...(startCard ? { agent: true as const } : {}),
      // Kept, so that an answer on this read is refused before anything is sent.
      ...(active && view.answering && view.answering.accepting !== true
        ? { acceptsNoAnswer: true as const }
        : {}),
      // A named submission's card read: its inbox and occurrence (never the ID).
      ...(card && occurrence !== undefined ? { inbox: inbox!, occurrence } : {}),
    });
    // Exactly one identity for the store: a private link's read (a continuation included) carries
    // its Session's token hash; a public card carries its Ask's or inbox's identity.
    const context = card
      ? { publicLink: publicLinkIdentity(link.path) }
      : { tokenSha256: linkTokenSha256(link.path) };
    try {
      await this.#saveRead(digest, record, context, observed, alias);
    } catch (error) {
      // A read that takes no answer is never lost to what it crossed.
      if (refusesAnswer(record(this.#now())))
        await this.#refuse({ link: { ...link, digest }, inbox, occurrence });
      throw error;
    }
    // The step that found this spelling's home may have saved the read so that it admits nothing: a
    // refusal of it that this read did not see stands (readSaveRecord). The same read may be repeated.
    if (alias !== undefined && !refusesAnswer(record(this.#now()))) {
      const saved = await this.#o.store.loadRead(digest);
      if (saved?.unusable === true) throw this.#busyRead();
    }
    this.#o.diagnostics('answer_read', { state: view.state });
    const help: Record<string, string> = {};
    for (const name of HELP_MEMBERS) if (typeof view.help?.[name] === 'string') help[name] = view.help[name]!;
    const question = interaction
      ? (answerData(
          Object.fromEntries(Object.entries(interaction).filter(([k]) => k !== 'actions')),
        ) as JsonObject)
      : undefined;
    const irreversible = actions.some((a) => a.destructive === true || a.intent === 'approve');
    return {
      link: {
        state: view.state,
        revision: view.revision,
        ...(view.servedAt !== undefined ? { served_at: view.servedAt } : {}),
        ...(question ? { question } : {}),
        actions: actions.map((a) => answerData(a) as JsonObject),
        ...(active ? { fields: answerData(view.responseSchema) as JsonObject } : {}),
        ...(active && view.answering ? { answering: answerData(view.answering) as JsonObject } : {}),
        ...(active && view.shownAnswers
          ? { shown_answers: answerData(view.shownAnswers) as JsonObject[] }
          : {}),
        ...(Object.keys(help).length ? { help } : {}),
        note: readNote(view),
        ...(irreversible ? { reminder: RULE_3_REMINDER } : {}),
        ...(card && active ? { start: startCard ? CONNECTED_START_NOTE : PUBLIC_LINK_NOTE } : {}),
        // Returned, never saved: it is there only as long as Sess shows it.
        ...(agentResult
          ? { agent_result: { ...agentResult, note: AGENT_RESULT_NOTES[agentResult.status] } }
          : {}),
      },
    };
  }

  /**
   * Saves a read bound to what it observed. Reads of one link are saved with strictly
   * increasing readAt, so "a later read" is never a tie. A read that crossed another read is saved
   * again after it, once; one that crossed an answer's admission (the stored read is now consumed,
   * and was not when this read began) is not saved: the identical call reads again.
   */
  async #saveRead(
    digest: string,
    record: (readAt: string) => LinkReadRecord,
    context: AnswerSaveContext,
    observed: ReadObservation,
    alias?: string,
  ): Promise<void> {
    const store = this.#o.store;
    let seen = observed;
    let floor = observed !== null && 'readAt' in observed ? observed.readAt : undefined;
    const refuses = refusesAnswer(record(this.#now()));
    for (let attempt = 0; ; attempt++) {
      const now = Date.parse(this.#now());
      const readAt = new Date(floor ? Math.max(now, Date.parse(floor) + 1) : now).toISOString();
      try {
        return await store.saveRead(record(readAt), context, seen, alias);
      } catch (error) {
        if (isStoreError(error, 'AnswerAliasConflict')) throw this.#spellingConflict();
        if (!isStoreError(error, 'AnswerIntentStale')) throw error;
      }
      const stored = await store.loadRead(digest);
      const current = observeRead(stored);
      floor = current?.readAt;
      if (seen !== null && 'first' in seen) {
        // Refused only for not being later than a read saved meanwhile: once more, after it.
        if (attempt >= 1) throw this.#busyRead();
        continue;
      }
      // An answer this read saw, on a read marked since as one that could not be used, is not crossed.
      const crossedAdmission =
        current?.consumed === true &&
        !(seen?.consumed === true && (seen.readAt === current.readAt || stored!.unusable === true));
      if (crossedAdmission) {
        // Not retryable: the store cannot tell a host's automatic re-read from the agent's
        // deliberate one. (No later read re-arms the answer: at a private link the revision moved
        // on, and at a public link the start's admission fact stays at the parent.)
        this.#o.diagnostics('answer_read_failed', { code: 'crossed_answer' });
        throw new AdapterError('NOT_ANSWERABLE', U.readCrossedAnswer, false);
      }
      // Crossed only other reads, twice, or one that refuses, which this one did not see: nothing was
      // admitted, and the same read may be repeated.
      if (attempt >= 1 || (!refuses && stored && refusesAnswer(stored))) throw this.#busyRead();
      seen = current;
    }
  }

  #busyRead(): AdapterError {
    this.#o.diagnostics('answer_read_failed', { code: 'crossed' });
    return new AdapterError('OUTCOME_UNKNOWN', U.readCrossedRead, true);
  }

  /**
   * This spelling of an inbox address cannot be associated with where it reads now without
   * a second decision or a move (it holds a decision of its own, or was associated with another
   * inbox). Nothing is saved, so it starts nothing; the spelling first used keeps its recovery.
   */
  #spellingConflict(): AdapterError {
    this.#o.diagnostics('answer_refused', { code: 'NOT_ANSWERABLE', reason: 'spelling_conflict' });
    return new AdapterError('NOT_ANSWERABLE', U.spellingConflict, false);
  }

  /** Call 2: answers the revision read, through the one saved intent for it. */
  async answer(
    args: { link: string; revision: number; action: string; data: JsonObject; submissionId?: string },
    signal?: AbortSignal,
  ): Promise<LinkAnswerResult | LinkStartResult> {
    const given = await this.#link(args.link, args.submissionId !== undefined);
    const request: AnswerRequest = { revision: args.revision, action_id: args.action, data: args.data };
    // The literal's decision, else its association, before any request; a spelling with
    // neither finds no read, and nothing is sent (a miss is not proof that nothing was decided).
    // A named submission: its own occurrence of that home, its own start and continuation.
    const at = await this.#place(given, args.revision, this.#occurrence(args.submissionId));
    const link = await this.#route(given, at.home, request, signal);
    // A connected agent's run with no question to answer: nothing is sent.
    if ('exchange' in link) {
      this.#o.diagnostics('answer_refused', { code: 'NOT_ANSWERABLE', reason: `run_${link.exchange}` });
      throw new AdapterError(
        'NOT_ANSWERABLE',
        link.exchange === 'pending' ? C.notAskedYet : C.runEnded(link.exchange),
        link.exchange === 'pending',
      );
    }
    const digest = link.digest;
    const key = answerKey(this.#o.store.binding, digest, args.revision);
    try {
      return await this.#o.store.withAnswerLock(key, this.#o.waitMs ?? ANSWER_WAIT_MS, () =>
        this.#locked(link.href, digest, key, request, signal),
      );
    } catch (error) {
      if (isStoreError(error, 'AnswerLockBusy')) throw new AdapterError('OUTCOME_UNKNOWN', M.busy, true);
      throw error;
    }
  }

  /** Under the lock: no other live call works on this intent, so a `pending` one found here is orphaned. */
  async #locked(
    href: string,
    digest: string,
    key: string,
    request: AnswerRequest,
    signal?: AbortSignal,
  ): Promise<AnswerOutcome> {
    const store = this.#o.store;
    const wanted = requestDigest(request);
    // Exactly one identity for the store: a private link's intent (a continuation's included)
    // carries its Session's token hash; a public start's own intent carries its Ask's or inbox's
    // identity, with every save (before its continuation is known, and after).
    const context = (door: AnswerIntentRecord['door']): AnswerSaveContext => {
      const path = new URL(href).pathname;
      return door === 'public'
        ? { publicLink: publicLinkIdentity(path) }
        : { tokenSha256: linkTokenSha256(path) };
    };
    const intent = await store.loadIntent(key);
    if (intent) this.#contexts.set(intent, context(intent.door));
    // First, a matching saved intent: before any state or read check (the design's §5).
    if (intent && intent.state !== 'refused') {
      if (intent.requestDigest !== wanted) throw new AdapterError('ANSWER_CONFLICT', M.conflict);
      return this.#resume(href, intent, signal);
    }
    // Only with no matching intent: the ordinary checks.
    const read = await store.loadRead(digest);
    // Fail closed: an answer with no read recorded by this authority is the caller's mistake
    // (INVALID_ARGUMENTS), never a read made on its behalf; nothing is read or sent.
    if (!read || read.unusable === true) throw new AdapterError('INVALID_ARGUMENTS', M.noRead);
    // A refused round is replaced only by a new round on a later read than the one it was made on.
    // A refusal is about that send, not the answer: a 429 (RATE_LIMITED) included, after its delay
    // and a new read the answer can be sent again; a blind retry sends nothing and says read again.
    if (intent && !(Date.parse(read.readAt) > Date.parse(intent.readAt ?? intent.updatedAt)))
      throw refusalError(intent.refusal!);
    if (read.revision !== request.revision) throw new AdapterError('STALE_REVISION', M.staleRead);
    if (read.state !== 'active') throw new AdapterError('NOT_ANSWERABLE', M.notAnswerable);
    if (read.acceptsNoAnswer === true) throw new AdapterError('NOT_ANSWERABLE', PAGE_NOT_ACCEPTING);
    if (!read.actions.includes(request.action_id))
      throw new AdapterError('INVALID_ARGUMENTS', M.noSuchAction);
    checkFields(read.fields, request.data);
    // A connected agent's Start card: its answer starts the agent's run, which only an SDK that can
    // read a run may send (an older one cannot take the start's reply). Nothing is sent otherwise.
    const agent = agentCard(read) && ADDRESS_PATH.test(new URL(href).pathname);
    // A named submission is an inbox's only: never a connected agent's start (its read refuses
    // that before saving; a read that says otherwise is refused here too, and nothing is sent).
    if (agent && read.occurrence !== undefined) {
      this.#o.diagnostics('answer_refused', { code: 'INVALID_ARGUMENTS', reason: 'submission_id' });
      throw new AdapterError('INVALID_ARGUMENTS', U.submissionAgent);
    }
    if (agent && this.#o.links.exchange === undefined) {
      this.#o.diagnostics('answer_refused', { code: 'NOT_CONFIGURED', reason: 'agent_start' });
      throw new AdapterError('NOT_CONFIGURED', M.notConfigured);
    }
    // A named submission's first answer (its read names its inbox and occurrence): while this
    // inbox's answer made without a submission_id is unfinished (it may have been sent), that one
    // is reconciled first, never followed by another write that could repeat it.
    if (read.inbox !== undefined) {
      const unnamed = await store.loadIntent(answerKey(store.binding, read.inbox, 1));
      if (unnamed !== undefined && (unnamed.state === 'pending' || unnamed.state === 'unknown')) {
        this.#o.diagnostics('answer_refused', { code: 'OUTCOME_UNKNOWN', reason: 'unnamed_unfinished' });
        throw new AdapterError('OUTCOME_UNKNOWN', U.unnamedUnfinished, false);
      }
    }
    const secret = freshSecret();
    const now = this.#now();
    const fresh: AnswerIntentRecord = {
      schema: 1,
      type: 'sess.answer-intent',
      key,
      binding: store.binding,
      linkDigest: digest,
      revision: request.revision,
      secret,
      clientEventId: commitment(secret),
      request,
      requestDigest: wanted,
      questionDigest: read.questionDigest!,
      readAt: read.readAt,
      // At a public card the answer is the start of an exchange; its intent is saved before the start.
      ...(read.door === 'public' ? { door: 'public' as const } : {}),
      // At a connected agent's Start card the answer starts the agent's run.
      ...(agent ? { agent: true as const } : {}),
      // The spelling its secret is sent to, when the decision lives under another key.
      ...(wireDigest(href) !== digest ? { wire: wireDigest(href) } : {}),
      // A named submission's start: bound to its inbox and occurrence, as its read was.
      ...(read.inbox !== undefined && read.occurrence !== undefined
        ? { inbox: read.inbox, occurrence: read.occurrence }
        : {}),
      state: 'pending',
      sendBegun: false,
      createdAt: now,
      updatedAt: now,
    };
    // Nothing is sent unless the intent is claimed: saved and admitted in one step per authority
    // with its read's consumption (the store refuses STATE_STORE_FULL at the bound, and a read
    // already spent): a failure here throws before any send.
    this.#contexts.set(fresh, context(fresh.door));
    let decided: AnswerIntentRecord;
    try {
      decided = await store.claimIntent(fresh, this.#contexts.get(fresh));
    } catch (error) {
      // The public start rule: a public link whose one start this authority reserved (its
      // admission fact; whether that start was sent or accepted is not known here). Its intent is
      // gone (purged or aged out), and neither a new read nor a restart authorizes another start:
      // nothing is sent, and the refusal is not retryable.
      if (isStoreError(error, 'AnswerStartSpent')) {
        // A named submission's own start: that ID starts nothing again, whatever the answer. A
        // connected agent's start: this connection never starts that agent again from that address.
        const named = fresh.occurrence !== undefined;
        this.#o.diagnostics('answer_refused', {
          code: 'NOT_ANSWERABLE',
          reason: named ? 'submission_spent' : agent ? 'agent_start' : 'public_start',
        });
        throw new AdapterError(
          'NOT_ANSWERABLE',
          named ? U.submissionSpent : agent ? C.startSpent : U.publicStartSpent,
          false,
        );
      }
      // The read was consumed by an earlier admission (whose intent may since be gone), or
      // replaced: it admits nothing again. (At a private link a deliberate new read does, for the
      // link's next revision; at a public link nothing does, above.)
      if (isStoreError(error, 'AnswerReadSpent')) throw new AdapterError('INVALID_ARGUMENTS', M.noRead);
      if (error instanceof AdapterError && error.code === 'STATE_STORE_FULL') throw error;
      if (error instanceof AdapterError) throw new AdapterError('STATE_STORE_ERROR', M.notSaved, true);
      throw error;
    }
    if (decided.clientEventId === fresh.clientEventId) return this.#send(href, fresh, signal);
    // Another call decided this intent first (one whose lock this call's took over, or that
    // took over this call's): that decision is the one, and this call only resumes it.
    this.#contexts.set(decided, context(decided.door));
    if (decided.requestDigest !== wanted) throw new AdapterError('ANSWER_CONFLICT', M.conflict);
    return this.#resume(href, decided, signal);
  }

  async #resume(href: string, intent: AnswerIntentRecord, signal?: AbortSignal): Promise<AnswerOutcome> {
    if (intent.state === 'accepted') return this.#accepted(href, intent, signal);
    // A secret is sent only to the spelling it was made for, never moved to another.
    if (!sameWire(href, intent)) {
      this.#o.diagnostics('answer_unknown', { stage: 'spelling' });
      throw new AdapterError('OUTCOME_UNKNOWN', U.otherSpelling, false);
    }
    if (intent.state === 'pending' && !intent.sendBegun) return this.#send(href, intent, signal);
    if (intent.state === 'pending') {
      // A send may have begun: never assume nothing was sent.
      await this.#update(intent, { state: 'unknown' });
    }
    return this.#resolveUnknown(href, intent, signal);
  }

  /**
   * Saves a change, fenced: only over the version this call last saved or loaded, of
   * this same decision; a stale one (the record gone, or moved on by a call that took over) writes
   * nothing and is reported as a live call (M.busy). A failure is reported unless `quiet`, and
   * nothing is assumed about what is saved. `updatedAt` is strictly increasing, so a version is
   * never a tie. Resolves false only for a `quiet` save that was stale.
   */
  async #update(
    intent: AnswerIntentRecord,
    change: Partial<AnswerIntentRecord>,
    quiet = false,
  ): Promise<boolean> {
    const expected = this.#versions.get(intent) ?? intent.updatedAt;
    this.#versions.set(intent, expected); // the fence stays until a save succeeds
    const now = Date.parse(this.#now());
    const updatedAt = new Date(Math.max(now, Date.parse(intent.updatedAt) + 1, Date.parse(expected) + 1));
    Object.assign(intent, change, { updatedAt: updatedAt.toISOString() });
    try {
      await this.#o.store.updateIntent(intent, expected, this.#contexts.get(intent));
      this.#versions.set(intent, intent.updatedAt);
      return true;
    } catch (error) {
      const stale = isStoreError(error, 'AnswerIntentStale');
      if (quiet) return !stale;
      if (stale) throw new AdapterError('OUTCOME_UNKNOWN', M.busy, true);
      throw error;
    }
  }

  /** The send of a saved intent: the may-have-been-sent mark is durable before the first byte. */
  async #send(href: string, intent: AnswerIntentRecord, signal?: AbortSignal): Promise<AnswerOutcome> {
    const first = !intent.sendBegun;
    if (first) await this.#update(intent, { sendBegun: true });
    let ack: { revision: number; link?: string; run?: AgentRun };
    try {
      ack = await this.#o.links.send(href, requestOf(intent), secretOf(intent), signal);
    } catch (error) {
      if (
        first &&
        error instanceof SessError &&
        (error.outcome === 'not_sent' || error.kind === 'configuration')
      ) {
        // Nothing left this computer: the intent stays saved, never sent.
        await this.#update(intent, { sendBegun: false }, true);
        throw error.kind === 'configuration'
          ? new AdapterError('NOT_CONFIGURED', M.notConfigured)
          : new AdapterError('SESS_UNAVAILABLE', P.unreachable, true);
      }
      if (first && error instanceof SessError && error.outcome === 'rejected') {
        const refusal = refusalOf(error);
        // Settled: a later round gets a fresh secret and request, so this one's secret and data are
        // dropped (never stored again); its requestDigest still tells a repeat from another answer.
        // A stale save: another call took this decision over and may have had it accepted, which this
        // send's refusal says nothing of; or the record is gone (purged, or its inbox or Ask is).
        // The two are not told apart, so a true 404 there reads as unknown: safe, but less exact.
        if (!(await this.#update(intent, { state: 'refused', refusal, ...settling(intent) }, true))) {
          this.#o.diagnostics('answer_unknown', { stage: 'send' });
          throw unknownOf(intent);
        }
        this.#o.diagnostics('answer_refused', { code: refusal });
        throw refusalError(refusal, typeof error.retryAfterMs === 'number' ? error.retryAfterMs : undefined);
      }
      await this.#update(intent, { state: 'unknown' }, true);
      this.#o.diagnostics('answer_unknown', { stage: 'send' });
      throw unknownOf(intent);
    }
    const started = this.#started(href, intent, ack);
    const run = this.#ran(intent, ack);
    if (ack.revision !== intent.revision || started === null || run === null) {
      await this.#update(intent, { state: 'unknown' }, true);
      this.#o.diagnostics('answer_unknown', { stage: 'send' });
      throw unknownOf(intent);
    }
    // The acceptance is known for this call even if it cannot be saved.
    await this.#update(
      intent,
      {
        state: 'accepted',
        acceptedBy: 'acknowledgment',
        ...(started ? { privateLink: started } : {}),
        ...(run ? { run } : {}),
      },
      true,
    );
    return this.#accepted(href, intent, signal);
  }

  /**
   * A connected agent's start's run from its acknowledgment: undefined for any other intent (which
   * must carry none); null when a start's acknowledgment has none in its exact forms (then nothing
   * is known of the run, and the start is resolved only by the identical call).
   */
  #ran(intent: AnswerIntentRecord, ack: { run?: AgentRun }): AgentRun | null | undefined {
    if (intent.agent !== true) return ack.run === undefined ? undefined : null;
    const run = ack.run;
    if (
      run === undefined ||
      typeof run.invocationId !== 'string' ||
      !INVOCATION_ID.test(run.invocationId) ||
      typeof run.credential !== 'string' ||
      !PARTICIPANT_CREDENTIAL.test(run.credential)
    )
      return null;
    return { invocationId: run.invocationId, credential: run.credential };
  }

  /**
   * A public start's private link from its acknowledgment: undefined for any other intent; null when
   * a start's acknowledgment has none that is a private link on the public link's own origin (then
   * nothing is known of the exchange, and the start is resolved only by the identical call). A
   * connected agent's start carries a run instead, never a link.
   */
  #started(href: string, intent: AnswerIntentRecord, ack: { link?: string }): string | null | undefined {
    if (intent.door !== 'public') return undefined;
    if (intent.agent === true) return ack.link === undefined ? undefined : null;
    if (typeof ack.link !== 'string') return null;
    try {
      const next = parseAnswerLink(ack.link, this.#o.apiOrigin, this.#o.allowInsecureLocalhost, false);
      return next.origin === new URL(href).origin ? next.href : null;
    } catch {
      return null;
    }
  }

  /**
   * Where Keep is asked for this intent's file: its link, or a public start's private link. A start
   * whose private link was not saved (its save failed after the acknowledgment) learns it again only
   * by the identical start, which returns the same exchange and never starts a second.
   */
  async #keepAt(href: string, intent: AnswerIntentRecord, signal?: AbortSignal): Promise<string | undefined> {
    // Keep is asked with the secret only at the spelling it was made for.
    if (intent.door !== 'public') return sameWire(href, intent) ? href : undefined;
    if (intent.privateLink !== undefined) return intent.privateLink;
    if (!sameWire(href, intent)) return undefined; // only the identical start, at its own spelling
    try {
      // Fenced before the resend, so a call that lost this decision sends nothing.
      await this.#update(intent, {});
      const ack = await this.#o.links.send(href, requestOf(intent), secretOf(intent), signal);
      const started = this.#started(href, intent, ack);
      if (ack.revision !== intent.revision || !started) return undefined;
      await this.#update(intent, { privateLink: started }, true);
      return started;
    } catch {
      return undefined;
    }
  }

  /** `unknown`: Keep first, a file only as §5a says; then only the exact saved request, read strictly. */
  async #resolveUnknown(
    href: string,
    intent: AnswerIntentRecord,
    signal?: AbortSignal,
  ): Promise<AnswerOutcome> {
    // A public start has no exchange to ask Keep in yet: only the identical start resolves it.
    const file = intent.door === 'public' ? undefined : await this.#verifiedFile(href, intent, signal);
    if (file) {
      await this.#update(intent, { state: 'accepted', acceptedBy: 'file' }, true);
      return this.#deliver(intent, file);
    }
    // Fenced before the exact resend, so a call that lost this decision sends nothing (a
    // stale one is a live call's: M.busy). Outside the catch below, which reads only Sess's reply.
    await this.#update(intent, {});
    try {
      const ack = await this.#o.links.send(href, requestOf(intent), secretOf(intent), signal);
      const started = this.#started(href, intent, ack);
      const run = this.#ran(intent, ack);
      if (ack.revision === intent.revision && started !== null && run !== null) {
        await this.#update(
          intent,
          {
            state: 'accepted',
            acceptedBy: 'acknowledgment',
            ...(started ? { privateLink: started } : {}),
            ...(run ? { run } : {}),
          },
          true,
        );
        return this.#accepted(href, intent, signal);
      }
    } catch {
      // A closed link, a later stale or state refusal, or a failure is not evidence of a refusal.
    }
    this.#o.diagnostics('answer_unknown', { stage: 'resolve' });
    throw unknownOf(intent);
  }

  /**
   * A connected agent's accepted start: its run read once (never waited on), and saved with it once
   * its question is ready, so the next call on the address reads that question. Nothing is sent but,
   * when the run's save was lost, the identical start (`#recoverRun`). The identical start repeated
   * later is answered the same way, from the saved start with a fresh run read: so a start whose
   * reply was lost reads the agent's final result once it reports one, without a second start.
   */
  async #startResult(
    href: string,
    intent: AnswerIntentRecord,
    signal?: AbortSignal,
  ): Promise<LinkStartResult> {
    let run: Pick<RunRead, 'state' | 'result'>;
    try {
      run = await this.#exchange(href, intent, signal);
    } catch {
      run = { state: 'unavailable', result: null };
    }
    const { state, result } = run;
    this.#o.diagnostics('answer_accepted', { file: 'none', run: state, result: result !== null });
    return {
      start: {
        outcome: 'accepted',
        revision: intent.revision,
        action: 'start',
        client_event_id: intent.clientEventId,
        acknowledged: intent.acceptedBy === 'acknowledgment',
        exchange: state,
        result,
        summary: startedSummary(state, result !== null),
      },
    };
  }

  /** `accepted`: file recovery asks Keep only, and sends no further answer. */
  async #accepted(href: string, intent: AnswerIntentRecord, signal?: AbortSignal): Promise<AnswerOutcome> {
    // A connected agent's start keeps no file: its result is its run's state.
    if (intent.agent === true) return this.#startResult(href, intent, signal);
    // Settled: its file was saved here and its secret dropped; a repeat returns that file, asks nothing.
    if (intent.secret === undefined && typeof intent.file?.path === 'string')
      return this.#result(intent, { status: 'saved', path: intent.file.path }, true);
    // Too large to return: Keep would serve the same file, so a repeat answers from the record and
    // asks Keep nothing.
    const tooLarge = intent.file?.tooLarge;
    if (tooLarge !== undefined)
      return this.#result(
        intent,
        { status: 'too_large', size_bytes: tooLarge.size, limit_bytes: tooLarge.limit },
        true,
      );
    const at = await this.#keepAt(href, intent, signal);
    const file = at === undefined ? undefined : await this.#verifiedFile(at, intent, signal);
    if (!file) return this.#result(intent, { status: 'pending' }, false);
    return this.#deliver(intent, file);
  }

  /** A file from Keep that verifies and is this decision's, or nothing (the design's §5a). */
  async #verifiedFile(
    href: string,
    intent: AnswerIntentRecord,
    signal?: AbortSignal,
  ): Promise<VerifiedFile | undefined> {
    let text: string;
    try {
      text = await this.#o.links.keep(href, secretOf(intent), signal);
    } catch {
      return undefined;
    }
    let checked: { receipt: string } | { why: string };
    try {
      checked = await this.#o.links.check(href, text, {
        questionDigest: intent.questionDigest,
        clientEventId: intent.clientEventId,
        request: requestOf(intent),
      });
    } catch {
      return undefined;
    }
    if (!('receipt' in checked) || typeof checked.receipt !== 'string' || !DIGEST.test(checked.receipt)) {
      this.#o.diagnostics('answer_file_rejected', {});
      return undefined;
    }
    return { text, sha256: sha256(text), receipt: checked.receipt };
  }

  async #deliver(intent: AnswerIntentRecord, file: VerifiedFile): Promise<LinkAnswerResult> {
    const store = this.#o.store;
    if (store.saveFile) {
      let path: string;
      try {
        path = await store.saveFile(intent.key, file.text);
      } catch {
        await this.#update(intent, { file: { sha256: file.sha256, receipt: file.receipt } }, true);
        return this.#result(intent, { status: 'pending' }, true);
      }
      await this.#update(
        intent,
        // Settled: the file is saved here, so its secret and its answer's data are dropped (a repeat
        // returns this path, and its requestDigest still tells it from another answer). A public
        // start drops them only with its continuation on this same record (see `settled`).
        {
          file: { sha256: file.sha256, receipt: file.receipt, path },
          fileReturnedAt: this.#now(),
          ...(settled({ ...intent, file: { path } }) ? settling(intent) : {}),
        },
        true,
      );
      return this.#result(intent, { status: 'saved', path }, true);
    }
    // Larger than a result returns: the answer stands and its file verified, but Keep serves the
    // same file to every repeat, so this is reported as permanent and never as pending, and recorded:
    // a repeat answers from the record (`#accepted`) and never fetches it again.
    const size = Buffer.byteLength(file.text, 'utf8');
    const limit = this.#o.maxReturnedFileBytes ?? MAX_RETURNED_FILE_BYTES;
    if (size > limit) {
      const record = { sha256: file.sha256, receipt: file.receipt, tooLarge: { size, limit } };
      // Settled: a repeat answers from this record and never asks Keep, so the secret and the
      // answer's data are dropped as for a saved file (a public start's only with its continuation).
      // An earlier call may have returned a smaller copy (Keep assembles each copy afresh, and a
      // later one can carry more, such as a closing receipt): its return time goes with it, since
      // a recorded outcome is never a returned file, and the intent stays resolved (`unresolved`).
      await this.#update(
        intent,
        {
          file: record,
          fileReturnedAt: undefined,
          ...(settled({ ...intent, file: record }) ? settling(intent) : {}),
        },
        true,
      );
      return this.#result(intent, { status: 'too_large', size_bytes: size, limit_bytes: limit }, true);
    }
    await this.#update(
      intent,
      { file: { sha256: file.sha256, receipt: file.receipt }, fileReturnedAt: this.#now() },
      true,
    );
    return this.#result(intent, { status: 'returned', content: file.text }, true);
  }

  #result(intent: AnswerIntentRecord, file: AnswerFile, verified: boolean): LinkAnswerResult {
    this.#o.diagnostics(file.status === 'pending' ? 'answer_file_pending' : 'answer_accepted', {
      file: file.status,
    });
    return {
      answer: {
        outcome: 'accepted',
        revision: intent.revision,
        action: intent.request.action_id,
        client_event_id: intent.clientEventId,
        acknowledged: intent.acceptedBy === 'acknowledgment',
        file_verified: verified,
        file_saved: file.status === 'saved',
        file_returned: file.status === 'returned',
        file,
        summary:
          file.status === 'too_large'
            ? fileTooLargeSummary(
                intent.request.action_id,
                intent.revision,
                file.size_bytes,
                file.limit_bytes,
              )
            : acceptedSummary(intent.request.action_id, intent.revision, file.status),
      },
    };
  }
}

/**
 * What sess_read_link is given of the link client: its two reads, and no send, Keep or check. A
 * reader is built only from this, so nothing it does can answer, start, resend a start
 * (`#recoverRun`) or ask Keep for a file (`#keepAt`).
 */
export type LinkReadOperations = Pick<LinkOperations, 'read' | 'exchange'>;

/** sess_read_link's engine: a link read, and nothing else. */
export interface LinkReading {
  read(
    raw: string,
    signal?: AbortSignal,
    submissionId?: string,
  ): Promise<LinkReadResult | LinkExchangeResult>;
}

/**
 * A link reader over `links`, which holds only the reads. The engine underneath is the one
 * sess_answer used for its reads, so a read records exactly what a read recorded there (the read it
 * served, and a connected agent's run's question link once it is ready) and nothing an answer
 * records; the operations it was not given throw ReaderHasNoWrite before any byte is sent.
 */
export function linkReader(
  options: Omit<AnsweringOptions, 'links'> & { links: LinkReadOperations },
): LinkReading {
  const links = options.links;
  const none = (operation: string) => async (): Promise<never> => {
    throw new ReaderHasNoWrite(operation);
  };
  const engine = new LinkAnswering({
    ...options,
    links: {
      read: (link, signal) => links.read(link, signal),
      ...(links.exchange
        ? {
            exchange: (link: string, run: AgentRun, apiOrigin: string, signal?: AbortSignal) =>
              links.exchange!(link, run, apiOrigin, signal),
          }
        : {}),
      send: none('send'),
      keep: none('Keep'),
      check: none('check'),
    },
  });
  return {
    async read(raw, signal, submissionId) {
      try {
        return await engine.read(raw, signal, submissionId);
      } catch (error) {
        // An outcome only the identical answer or start resolves: a read cannot, so it names the
        // writer. Not retryable, so a host does not re-read on its own: a repeated read can never
        // resolve it. Nothing was sent either way.
        if (error instanceof AdapterError && error.code === 'OUTCOME_UNKNOWN') {
          if (error.message === M.unknown) throw new AdapterError('OUTCOME_UNKNOWN', R.unknown, false);
          if (error.message === C.startUnknown)
            throw new AdapterError('OUTCOME_UNKNOWN', R.startUnknown, false);
        }
        throw error;
      }
    },
  };
}
