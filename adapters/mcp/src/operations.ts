import { randomUUID } from 'node:crypto';
import {
  Sess,
  SessError,
  type AcceptedResponse,
  type AgentResult,
  type AskField,
  type AskRespondents,
  type AskRespondentsInput,
  type CreateSessionRequest,
  type InboxInput,
  type InboxResource,
  type PublishSessionRequest,
} from '@sess.si/sdk';
import { loadConfig, type AdapterConfig } from './config.js';
import {
  LinkAnswering,
  linkReader,
  rememberOwnLink,
  type LinkAnswerResult,
  type LinkExchangeResult,
  type LinkOperations,
  type LinkReadOperations,
  type LinkReadResult,
  type LinkStartResult,
} from './answer.js';
import { answeringAvailable, sdkLinkOperations } from './answer-sdk.js';
import {
  AgentTools,
  agentReader,
  type AgentOperations,
  type AgentReadArgs,
  type AgentReading,
  type AgentResult as AgentToolResult,
  type AgentWriteArgs,
  type InvokeResult,
  type InvokeWriteArgs,
  type RunOperations,
  type RunReadArgs,
} from './agents.js';
import { runnableReader, sdkAgentOperations, sdkRunOperations } from './agent-sdk.js';
import { ReceiptTools, type EvidenceReads, type ReceiptsArgs, type ReceiptsResult } from './receipts.js';
import type { VerifyBounds } from './verify.js';
import {
  ProfileAnswerStore,
  ownLinkDigest,
  type AnswerStore,
  type OwnLinkReservation,
} from './answer-store.js';
import { ANSWER_MESSAGES } from './answer-words.js';
import { CLOSE_GROUP_MESSAGES as CG, closeGroupNote } from './close-words.js';
import {
  AdapterError,
  lengthMessage,
  receiptNewerMessage,
  redact,
  type Diagnostics,
  type LengthDetail,
} from './errors.js';
import {
  ProfileHandleStore,
  RECENT_PAGE_SIZE,
  RECORD_SCHEMA,
  assertBindingAccess,
  sameBinding,
  type HandleRecord,
  type HandleStore,
  type PendingMutation,
  type RecentPage,
} from './store.js';
import { RECENT_MESSAGES } from './recent-words.js';
import {
  sdkStatusOperations,
  statusNotServed,
  type AskStatusRecord,
  type InboxStatusRecord,
  type LinkStateView,
  type SessionStatusRecord,
  type StatusOperations,
} from './status-sdk.js';
import { STATUS_MESSAGES } from './status-words.js';
import {
  buildQuestion,
  type Question,
  type QuestionPart,
  type QuestionUnavailable,
  type ResponseUnavailable,
} from './question.js';
import { bodyDigest, canonicalJson, classifyVerification } from './internal/shared.js';
import { USER_AGENT } from './user-agent.js';
import {
  answerData,
  type AnswerArgs,
  type CloseGroupArgs,
  type CompleteArgs,
  type InboxArgs,
  type InboxQueryArgs,
  type InboxStatusArgs,
  type JsonObject,
  type PublishArgs,
  type RecentQueryArgs,
  type RequestArgs,
  type ResponseArgs,
  type RespondentQueryArgs,
  type StatusQueryArgs,
  HANDLE_PATTERN,
  encodeRecentCursor,
  isRecentPosition,
  recentTimeKey,
} from './validate.js';

/** The SDK surface this adapter uses. Tests substitute a fake; production uses `Sess`. */
export interface SessClient {
  sessions: Pick<Sess['sessions'], 'create' | 'retrieve' | 'waitForResponse' | 'publish' | 'complete'> &
    /**
     * The read of one stored revision, for the question returned with an answer (sess-mcp-tools/11).
     * `sdkClient` always wires it; a client without it (a test double) returns that question as
     * `unreadable_now`.
     */
    Partial<Pick<Sess['sessions'], 'retrieveSurface'>>;
  receipts: Pick<Sess['receipts'], 'verifyResponse'>;
  /** The Ask (sess_ask with respondents); `sdkClient` always wires it. */
  respondents?: AskOperations;
  /**
   * The inbox (sess_inbox and sess_response's inbox selector); `sdkClient` always wires it. A client
   * without it (a test double) refuses both before anything is sent.
   */
  inboxes?: InboxOperations;
  /**
   * sess_agent: the agents' owner routes, with this client's credential. `sdkClient` wires them
   * on an SDK that has `sess.targets` (0.12.0); a client without them refuses sess_agent.
   */
  agents?: AgentOperations;
  /** sess_invoke: the run-only reads, this connection's start grants and its runs. */
  runs?: RunOperations;
  /**
   * sess_response's `status`: an Ask's and a Session's progress, never an answer. `sdkClient` wires
   * them on an SDK that has the status checks; without them `status` is refused, and nothing is read.
   */
  status?: StatusOperations;
  /**
   * sess_receipts: the five evidence reads, with this client's credential (receipts.ts
   * evidenceReads). Only the hosted composition wires them; the local client never has them.
   */
  evidence?: EvidenceReads;
}

/** One inbox as the SDK returns it (`Inbox`, `GET /v1/inboxes/{id}`). */
export interface InboxRecord {
  id: string;
  name: string;
  address: string;
  status: 'active' | 'paused' | 'retired';
  /** The immutable question; null once removed after retirement. */
  interaction: Record<string, unknown> | null;
  started: number;
  created_at: string;
  retired_at: string | null;
}
/** One answer of an inbox read: an ordinary accepted response, with when it was first marked read. */
export interface InboxAnswerRecord {
  session_id: string;
  status: 'completed' | 'purged';
  started_at: string;
  completed_at: string | null;
  response: (AcceptedResponse & { acknowledged_at: string | null }) | null;
}
/**
 * What the inbox needs from the SDK: `sess.inbox(...)` and its methods. Every response is bound by
 * the SDK to the inbox it names; reads are bounded pages and consume nothing.
 */
export interface InboxOperations {
  /** Retried by the SDK with this one Idempotency-Key, so a retry never makes a second inbox. */
  create(input: JsonObject, options: { idempotencyKey: string }): Promise<InboxRecord>;
  list(options: { cursor?: string; signal?: AbortSignal }): Promise<{
    inboxes: InboxRecord[];
    next_cursor: string | null;
  }>;
  retrieve(inbox: string, options: { signal?: AbortSignal }): Promise<InboxRecord>;
  read(
    inbox: string,
    options: { view: 'unacknowledged' | 'all'; cursor?: string; limit: number; signal?: AbortSignal },
  ): Promise<{ inbox_id: string; submissions: InboxAnswerRecord[]; next_cursor: string | null }>;
  /** Exact event IDs only. */
  ack(
    inbox: string,
    eventIds: string[],
  ): Promise<{ acknowledged: { event_id: string; acknowledged_at: string }[]; unavailable: string[] }>;
  share(inbox: string): Promise<InboxRecord>;
  pause(inbox: string): Promise<InboxRecord>;
  retire(inbox: string): Promise<InboxRecord>;
  checkNames(
    names: string[],
    options: { signal?: AbortSignal },
  ): Promise<{ names: { name: string; free: boolean; reason?: string }[] }>;
  /**
   * The single-inbox operations with `{ withMeta: true }` (@sess.si/sdk 0.11.0), each with
   * the checked Sess-Inbox-Resolution when Sess sent it. Absent on an SDK without them (0.10.0):
   * the marks those operations write are then digest-only.
   */
  resolved?: {
    create(input: JsonObject, options: { idempotencyKey: string }): Promise<ResolvedInbox>;
    retrieve(inbox: string, options: { signal?: AbortSignal }): Promise<ResolvedInbox>;
    share(inbox: string): Promise<ResolvedInbox>;
    pause(inbox: string): Promise<ResolvedInbox>;
    retire(inbox: string): Promise<ResolvedInbox>;
  };
}

/** How Sess's resolver holds an inbox's address (the SDK's `InboxResolution`). */
export interface InboxResolutionView {
  held: string;
  family: string;
  otherExact: readonly string[];
  fallback: boolean;
}
/** A single-inbox result with its metadata (`{ withMeta: true }`). */
export interface ResolvedInbox {
  data: InboxRecord;
  meta?: { inboxResolution?: InboxResolutionView };
}

/**
 * The inbox operations over the SDK's `sess.inbox`. `resolved`: whether the SDK takes
 * `{ withMeta: true }` on its single-inbox operations; by default, whether it is the SDK sess_answer
 * runs on (0.11.0, `answeringAvailable`), since an older one refuses the option before sending.
 */
export function inboxOperations(inbox: InboxResource, resolved = answeringAvailable()): InboxOperations {
  // Looked up at run time, like the link operations: the pinned SDK's types do not have the option.
  type Meta = (...args: unknown[]) => Promise<ResolvedInbox>;
  const meta = inbox as unknown as Meta & Record<'retrieve' | 'share' | 'pause' | 'retire', Meta>;
  const withMeta = { withMeta: true } as const;
  return {
    ...(resolved
      ? {
          resolved: {
            create: (input, options) => meta(input, { ...options, ...withMeta }),
            retrieve: (id, options) => meta.retrieve(id, { ...options, ...withMeta }),
            share: (id) => meta.share(id, withMeta),
            pause: (id) => meta.pause(id, withMeta),
            retire: (id) => meta.retire(id, withMeta),
          },
        }
      : {}),
    // Checked by parseInboxArgs; the SDK compiles and checks it again before anything is sent.
    create: (input, options) => inbox(input as unknown as InboxInput, options),
    list: (options) => inbox.list(options),
    retrieve: (id, options) => inbox.retrieve(id, options),
    read: (id, options) => inbox.read(id, options),
    ack: (id, eventIds) => inbox.ack(id, eventIds),
    share: (id) => inbox.share(id),
    pause: (id) => inbox.pause(id),
    retire: (id) => inbox.retire(id),
    checkNames: (names, options) => inbox.checkNames(names, options),
  };
}

/** One respondent as the Ask read lists them (`GET /v1/asks/{id}`). */
export interface AskRespondentRecord {
  id: string;
  status: 'active' | 'responded' | 'completed' | 'purged';
  started_at: string;
  completed_at: string | null;
  responses: AcceptedResponse[];
}
/** One page of the Ask read. */
export interface AskPage {
  status: 'open' | 'closed';
  closed_by: 'max' | 'owner' | 'deadline' | null;
  max: number;
  /** The Ask's deadline (ISO 8601): every respondent's link has ended by it. */
  action_expires_at: string;
  counts: { started: number; answered: number; completed: number; refused: Record<string, number> };
  sessions: AskRespondentRecord[];
  next_cursor: string | null;
}
/** What the Ask needs from the SDK: `sess.ask({ ..., respondents })` and `sess.asks.retrieve`. */
export interface AskOperations {
  /** Creates once; an uncertain outcome is never retried. */
  create(input: JsonObject): Promise<{ askId: string; link: string; expiresAt: string; max: number }>;
  /** `meta.serverDate` (the runtime's HTTP Date, as the SDK reports it) dates the read when given. */
  retrieve(
    id: string,
    options?: { cursor?: string; signal?: AbortSignal },
  ): Promise<{ data: AskPage; meta?: { serverDate?: number } }>;
  /**
   * `POST /v1/asks/{id}/close` (sess_complete with close_group): safe to repeat, and it reads no
   * answer. A client without it (a test double) refuses close_group before anything is sent.
   */
  close?(id: string): Promise<{ data: AskCloseRecord; meta?: { serverDate?: number } }>;
}
/** What a close returns (`AskCloseResponse`): the Ask's state and counts, never an answer. */
export interface AskCloseRecord {
  id: string;
  status: 'open' | 'closed';
  closed_by: 'max' | 'owner' | 'deadline' | null;
  closed_at: string | null;
  max: number;
  action_expires_at: string;
  counts: AskPage['counts'];
}

/**
 * The adapter's client from the SDK (@sess.si/sdk 0.10.0): the Ask is `sess.ask` with
 * `respondents`, read with `sess.asks.retrieve`; the inbox is `sess.inbox`. A client without `respondents` (a test double)
 * refuses sess_ask with respondents before anything is sent.
 */
export function sdkClient(
  sess: Sess,
  /** sess_invoke's run-only reads (agent-sdk.ts runnableReader); without them sess_invoke is not wired. */
  runnable?: RunOperations['runnable'],
  /** sess_receipts' evidence reads (receipts.ts evidenceReads); without them sess_receipts is not wired. */
  evidence?: EvidenceReads,
): SessClient {
  const agents = sdkAgentOperations(sess);
  const runs = runnable ? sdkRunOperations(sess, runnable) : undefined;
  const status = sdkStatusOperations(sess);
  return {
    ...(status ? { status } : {}),
    ...(agents ? { agents } : {}),
    ...(runs ? { runs } : {}),
    ...(evidence ? { evidence } : {}),
    sessions: sess.sessions,
    receipts: sess.receipts,
    inboxes: inboxOperations(sess.inbox),
    respondents: {
      async create(input) {
        // Checked by parseAskArgs; the SDK compiles and checks it again before anything is sent.
        const handle = await sess.ask(
          input as unknown as AskRespondentsInput<readonly AskField[], AskRespondents>,
        );
        return { askId: handle.askId, link: handle.link, expiresAt: handle.expiresAt, max: handle.max };
      },
      retrieve: (id, options) => sess.asks.retrieve(id, options),
      close: (id) => sess.asks.close(id),
    },
  };
}

export type InteractionState = 'waiting' | 'answered' | 'completed' | 'needs_resume' | 'expired' | 'closed';

/** Reason saved on a record whose link expired with no answer (state `blocked`, reported as `expired`). */
const LINK_EXPIRED = 'LINK_EXPIRED';
/**
 * A read made when the runtime clock was this far past the link's expiry, with no answer, is final
 * (the same grace as the SDK wait).
 */
const LINK_EXPIRY_GRACE_MS = 2000;
/** An Ask read follows at most this many pages (100 respondents each; the largest cap is 100). */
const ASK_MAX_PAGES = 10;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function instant(value: unknown): number | undefined {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Whether the read shows the link still open (link timing): `live`, or `lapsed`,
 * past its deadline but still extendable by the person. Never expired while either.
 */
function stillOpen(session: object): boolean {
  const state: unknown = (session as { link_state?: unknown }).link_state;
  return state === 'live' || state === 'lapsed';
}

/**
 * What a read with no answer for the revision shows about the link's end:
 * - `false`: still open, or not yet past its end. live or lapsed (link timing) is
 *   never expired; a lapsed link can still be extended.
 * - `'final'`: expired, with the runtime clock the grace past the link's end (its horizon while an
 *   extension is left, else its deadline); or, from a runtime before link timing (no link_state),
 *   past the deadline plus the grace, as before.
 * - `'unplaced'`: expired at an instant the clocks cannot place past its end (revoked before its
 *   end, or no end given). As in the SDK wait (A10-SDK-GRACE-01), such a read is final only once
 *   another, at least the grace (plus the clock's resolution) later on the same clock, still
 *   shows it: an answer accepted just before a revocation may still be landing.
 */
function expiredAt(session: object, meta: object): false | 'final' | 'unplaced' {
  if (stillOpen(session)) return false;
  const v = session as {
    action_expires_at?: unknown;
    action_expires_horizon?: unknown;
    extensions_used?: unknown;
    link_state?: unknown;
  };
  const deadline = instant(v.action_expires_at);
  const observedAt = observed(meta).at;
  if (v.link_state === 'expired') {
    const horizon = instant(v.action_expires_horizon);
    const extendable =
      horizon !== undefined && typeof v.extensions_used === 'number' && v.extensions_used < 10;
    const end = extendable && deadline !== undefined ? Math.max(horizon, deadline) : deadline;
    if (end !== undefined && observedAt >= end + LINK_EXPIRY_GRACE_MS) return 'final';
    return end === undefined || end > observedAt + LINK_EXPIRY_GRACE_MS ? 'unplaced' : false;
  }
  return deadline !== undefined && observedAt >= deadline + LINK_EXPIRY_GRACE_MS ? 'final' : false;
}

/** The runtime clock of a read: its HTTP Date (whole seconds) when given, else this machine's. */
function observed(meta: object): { at: number; resolutionMs: number; server: boolean } {
  const serverDate: unknown = (meta as { serverDate?: unknown }).serverDate;
  return typeof serverDate === 'number' && Number.isFinite(serverDate)
    ? { at: serverDate, resolutionMs: 1000, server: true }
    : { at: Date.now(), resolutionMs: 0, server: false };
}
/**
 * An answer released after its receipt was checked. `eventId` and `session_id` together name its
 * receipt; `session_id` is named as sess_receipts' argument is. Both are identifiers the read already
 * held and checked the answer against, and neither is authority: every read of a receipt is authorized
 * by the connection's own permission and by Sess.
 */
export interface VerifiedResponseResult {
  eventId: string;
  session_id: string;
  actionId: string;
  data: Record<string, unknown>;
  verified: true;
  actorAssurance: 'link_holder';
}
export interface AdapterResult {
  interaction: {
    handle: string;
    revision: number;
    state: InteractionState;
    humanUrl?: string;
    /** When the link stops taking answers (`action_expires_at`), on create. */
    expiresAt?: string;
    response?: VerifiedResponseResult;
    /**
     * sess-mcp-tools/11: with state `answered` or `completed` (a private exchange), the question the
     * answer was given to, at the answer's own revision, read from Sess on this call; null when it
     * cannot be read, with `question_unavailable` saying why.
     */
    question?: Question | null;
    question_unavailable?: QuestionUnavailable;
    /**
     * sess-mcp-tools/11: only on a completed result with no `response`, why it has none (the
     * values of `question_unavailable` but `too_large`, which never applies to an answer).
     */
    response_unavailable?: ResponseUnavailable;
    /** Only for sess_ask with respondents. */
    ask?: AskResult;
  };
}
/** Where one Session stands in a progress check. */
interface StandingView {
  revision: number;
  answeredRevision: number | null;
  /** Null once the Session's content was deleted. */
  currentAnswered: boolean | null;
  linkState: LinkStateView;
}
/**
 * sess_response with `status`: progress, and no answer. Its own result, never an `interaction`, whose
 * states and answer-reading rules are for a read.
 */
export interface StatusResult {
  progress:
    | ({ handle: string; kind: 'exchange'; status: SessionStatusRecord['status'] } & StandingView)
    | {
        handle: string;
        kind: 'group_ask';
        status: AskStatusRecord['status'];
        closedBy: AskStatusRecord['closed_by'];
        max: number;
        counts: AskStatusRecord['counts'];
        respondents: ({
          session_id: string;
          status: AskStatusRecord['sessions'][number]['status'];
        } & StandingView)[];
        notListed: number;
      }
    | { kind: 'inbox'; id: string; status: InboxStatusRecord['status']; answersWaiting: boolean };
}
/**
 * sess_response with `session_id`: one respondent's exchange at the revision named. `response` and
 * `question` only when that revision is answered; never another revision's.
 */
export interface RespondentRevisionResult {
  respondent: {
    handle: string;
    session_id: string;
    revision: number;
    state: 'answered' | 'waiting' | 'unanswered' | 'not_published' | 'purged';
    currentRevision: number;
    answeredRevision: number | null;
    currentAnswered: boolean | null;
    response?: VerifiedResponseResult;
  } & Partial<QuestionPart>;
}
/** sess_complete with close_group: the Ask's state and counts after the close, and what it did. */
export interface CloseGroupResult extends AdapterResult {
  note: string;
}
/** An Ask in a result: on create its ID and cap, from sess_response also its state and respondents. */
export interface AskResult {
  id: string;
  max: number;
  status?: 'open' | 'closed';
  closedBy?: 'max' | 'owner' | 'deadline' | null;
  counts?: AskPage['counts'];
  respondents?: {
    status: AskRespondentRecord['status'];
    startedAt: string;
    completedAt?: string;
    response?: VerifiedResponseResult;
  }[];
}

/**
 * The authority the operations run with, supplied by a composition and never by tool arguments:
 * a SESS client acting for exactly that authority (its credential comes from the composition), a
 * handle store view bound to the same authority, and the wait bound.
 */
export interface OperationContext {
  client: SessClient;
  store: HandleStore;
  /** Upper bound and default for one sess_response wait. */
  maxWaitMs: number;
  /**
   * sess_answer: the answer store bound to the same authority as
   * `store`, and the link operations. Without both, sess_answer is refused before anything is sent.
   */
  answers?: AnswerStore;
  links?: LinkOperations;
  /** Development only: a link on a loopback host over HTTP (the local configuration's switch). */
  allowInsecureLocalhost?: boolean;
  /**
   * sess_invoke: the exact origin this connection starts agents from (a hosted connector's
   * resource origin). Without it, sess_invoke is refused before anything is read or sent.
   */
  startOrigin?: string;
  /**
   * sess_receipts: true only where the composition allows this connection to read receipts (the
   * feature on and the grant holding RECEIPTS_SCOPE). Without it, sess_receipts is refused before
   * anything is read or sent, whatever the client has.
   */
  receipts?: boolean;
}

/**
 * Local (stdio) composition: the owner credential and profile store come from the server process
 * environment on the first tool call, exactly as before.
 */
export interface LocalAdapterOptions {
  env: NodeJS.ProcessEnv;
  diagnostics: Diagnostics;
  /** Test seam only; never reachable from tool arguments. */
  createClient?: (config: AdapterConfig) => SessClient;
  /** Test seam only: sess_answer's link operations in place of the SDK's. */
  createLinks?: (config: AdapterConfig) => LinkOperations | undefined;
  /** Test seam only: how many own links the profile remembers (MAX_OWN_LINKS). */
  maxOwnLinks?: number;
  now?: () => Date;
  context?: never;
}

/**
 * Explicit composition (for example the hosted HTTP handler): `context` resolves the authority
 * once per adapter, on the first tool call; a failure is not cached.
 */
export interface ContextAdapterOptions {
  context: () => Promise<OperationContext>;
  diagnostics: Diagnostics;
  now?: () => Date;
  env?: never;
  createClient?: never;
  createLinks?: never;
  maxOwnLinks?: never;
}

export type AdapterOptions = LocalAdapterOptions | ContextAdapterOptions;

/**
 * Canonical body digest from the shared adapter core. Inputs are validated plain JSON (finite
 * numbers, no undefined), so the shared canonicalizer's non-JSON TypeError cannot occur here.
 */
function digest(value: JsonObject): string {
  return bodyDigest(value);
}

function defaultClient(config: AdapterConfig): SessClient {
  return sdkClient(
    new Sess({
      apiKey: config.apiKey,
      baseUrl: config.origin,
      allowInsecureLocalhost: config.allowInsecureLocalhost,
      userAgent: USER_AGENT,
      ...(config.receiptIssuer ? { receiptIssuer: config.receiptIssuer } : {}),
      ...(config.expectedWorkspaceId ? { expectedWorkspaceId: config.expectedWorkspaceId } : {}),
    }),
    runnableReader({ apiKey: config.apiKey, baseUrl: config.origin, userAgent: USER_AGENT }),
  );
}

/** A SESS error code only if it has the stable public shape; anything else is dropped. */
function safeCode(error: unknown): string | undefined {
  return error instanceof SessError && typeof error.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code)
    ? error.code
    : undefined;
}

/**
 * The length detail of a Sess 400 INVALID_SCHEMA (field, limit, length), when the SDK exposes it
 * (`SessError.field/limit/length`, after @sess.si/sdk 0.1.0-rc.7). Read defensively: an older SDK
 * has none, and the local checks have already refused the same limits before dispatch.
 */
function sessLength(error: unknown): LengthDetail | undefined {
  if (!(error instanceof SessError) || error.code !== 'INVALID_SCHEMA') return undefined;
  const { field, limit, length } = error as unknown as Record<string, unknown>;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return typeof field === 'string' &&
    // A pointer may end with a record key; no controls or bidirectional overrides.
    /^(?:\/[^\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩/]{0,128}){1,16}$/.test(field) &&
    count(limit) &&
    count(length)
    ? { field, limit: limit as number, length: length as number }
    : undefined;
}

/** The fixed text of a plan refusal; Sess's own message (owner wording and a URL) is never relayed. */
const PLAN_LIMIT_MESSAGE =
  'Sess did not create the exchange: the workspace has reached a limit of its plan. Nothing was created.';

/**
 * A create that Sess refused with 429 PLAN_LIMIT_REACHED: a definite refusal, nothing created.
 * The SDK pin (0.2.0) has the plan limit in its rejection table and reports it as `rejected`;
 * an earlier SDK (0.1.0-rc.8) reports it as `unknown_outcome`, but a create is attempted exactly
 * once, so its single coded 429 answer is the whole outcome. A plain rate limit (no code or
 * RATE_LIMITED) and any other status stay uncertain.
 */
function planLimitRefusal(error: unknown): boolean {
  return (
    error instanceof SessError &&
    error.code === 'PLAN_LIMIT_REACHED' &&
    error.status === 429 &&
    error.getRecoveryResult() === undefined &&
    (error.outcome === 'rejected' || (error.outcome === 'unknown' && error.attempts === 1))
  );
}

function sessCode(error: unknown): string {
  if (error instanceof SessError) return `${error.kind}${safeCode(error) ? `/${safeCode(error)}` : ''}`;
  return 'unexpected';
}

/**
 * A receipt newer than this package can check (SDK kind `receipt_newer`, code `RECEIPT_NEWER`):
 * class `configuration` (adapters/CONTRACT.md): not retryable until the package is updated, no state
 * change, nothing released. Never `VERIFICATION_FAILED` and never a block.
 */
function receiptNewer(): AdapterError {
  return new AdapterError('RECEIPT_NEWER', receiptNewerMessage());
}

/** Saving after a confirmed create failed: the Session exists, so the call must not be repeated. */
function createdNotSaved(): AdapterError {
  return new AdapterError(
    'CREATED_NOT_SAVED',
    'Sess created the exchange, but this server could not save its record. Another sess_request would create a second form. On a server your owner runs, its state folder is the place to check.',
  );
}

/**
 * A failure a later call may not repeat: the network, a timeout, a cancellation, or Sess's 429 or
 * 5xx. Anything else (a client configuration or protocol fault, another refusal) is not passing.
 */
function passingFailure(error: unknown): boolean {
  if (!(error instanceof SessError)) return false;
  if (error.kind === 'transport' || error.kind === 'timeout' || error.kind === 'aborted') return true;
  return (
    error.kind === 'api' && typeof error.status === 'number' && (error.status === 429 || error.status >= 500)
  );
}

/**
 * Maps an SDK error from a read, wait or verification (no state change in any case):
 * `configuration` and `protocol` are deterministic and not retryable; `api`, `transport`,
 * `timeout`, `unknown_outcome` and anything unrecognized are retryable unavailability. Callers
 * handle `aborted`, `wait_ended` and `receipt_verification` before this. Sess's two evidence refusals
 * are known refusals, never unavailability: returned as themselves and not retryable.
 */
function unavailable(error: unknown): AdapterError {
  const evidence = evidenceCode(error);
  if (evidence) return new AdapterError(evidence, evidenceReadRefusal(evidence));
  const code = safeCode(error);
  const detail = code ? ` (${code})` : '';
  if (error instanceof SessError && error.kind === 'configuration')
    return new AdapterError(
      'NOT_CONFIGURED',
      `The Sess client rejected the request before sending it${detail}. Check the MCP server configuration. Nothing was changed.`,
    );
  if (error instanceof SessError && error.kind === 'protocol')
    return new AdapterError(
      'SESS_PROTOCOL_ERROR',
      `Sess returned a response this client cannot accept${detail}. Check that SESS_API_ORIGIN is a compatible Sess API. Nothing was changed.`,
    );
  return new AdapterError(
    'SESS_UNAVAILABLE',
    `Sess could not be reached or returned an error${detail}. Nothing was changed locally; the same call can be repeated.`,
    true,
  );
}

/**
 * sess_response on a group's handle, when Sess answers the read of its Ask 404 NOT_FOUND. Sess
 * does not say why, and the line names no cause. It is final for this call, so it is not
 * retryable; nothing local changes, so the line stays true when a later sess_response on the same
 * handle reads the group.
 */
export const ASK_NOT_READABLE_LINE = 'This connection cannot read that group. Nothing was changed.';

/** Exactly Sess's 404 NOT_FOUND to a read: no other status, code or SDK error kind. */
function notFound(error: unknown): boolean {
  return (
    error instanceof SessError && error.kind === 'api' && error.status === 404 && error.code === 'NOT_FOUND'
  );
}

/**
 * Who the connector acts as, in the not-found lines below: a hosted connector acts through the
 * person's connection, a local server through its API key.
 */
type Actor = 'connection' | 'key';

/**
 * sess_response on one of this connector's own exchanges (its read, a wait's polling, the read
 * after a link ended, the currentness read before a release, and the receipt check's reads), when
 * Sess answers 404 not found. Sess gives no reason; the line names none. Nothing is released and the
 * saved record is left as it was, so a later sess_response that Sess answers returns normally.
 */
export const EXCHANGE_NOT_READABLE_LINES: Readonly<Record<Actor, string>> = {
  connection: 'This connection cannot read that exchange. Nothing was changed.',
  key: 'This key cannot read that exchange. Nothing was changed.',
};
/**
 * A publish or a sess_complete that Sess answers 404 not found, on its first send or a repeat.
 * Another send of the same saved request (an earlier call whose outcome was not confirmed, or an
 * identical call running at the same time) may have landed, so the line does not say that nothing
 * changed. Sess gives no reason; the line names none. The pending change is kept exactly as it is
 * and the exchange is not blocked.
 */
export const EXCHANGE_CHANGE_UNCONFIRMED_LINES: Readonly<Record<Actor, string>> = {
  connection:
    'This connection cannot change that exchange now. An attempt to change it may already have gone through.',
  key: 'This key cannot change that exchange now. An attempt to change it may already have gone through.',
};
/**
 * A publish or a sess_complete that Sess refuses because of a receipt of the exchange: 409
 * EVIDENCE_RESTRICTED while one is restricted, 410 EVIDENCE_DELETED for good. Sess decided this
 * attempt, so its outcome is known: it changed nothing. `earlier`: the saved request was, or may
 * have been, sent before, and this refusal does not say what became of that (proposed wording).
 */
export const evidenceRefusal = (
  code: EvidenceCode,
  operation: 'publish' | 'complete',
  earlier: boolean,
): string => {
  const settles = earlier
    ? 'This attempt changed nothing; it does not show whether an earlier attempt went through.'
    : 'This attempt changed nothing.';
  return code === 'EVIDENCE_RESTRICTED'
    ? `Sess refused the ${operation}: a receipt of this exchange is restricted. ${settles} It left the saved request as it was. Only Sess can end the restriction; it refuses this request until then.`
    : `Sess refused the ${operation}: a receipt was deleted. ${settles} The refusal is permanent. ${EXCHANGE_BLOCKED_LINE}`;
};
type EvidenceCode = 'EVIDENCE_RESTRICTED' | 'EVIDENCE_DELETED';
/** How long either refusal lasts, for the lines below. */
const refusedUntil = (code: EvidenceCode): string =>
  code === 'EVIDENCE_RESTRICTED'
    ? 'Only Sess can end the restriction; it refuses this read until then.'
    : 'The refusal is permanent.';
const evidenceCause = (code: EvidenceCode): string =>
  code === 'EVIDENCE_RESTRICTED' ? 'a receipt is restricted' : 'a receipt was deleted';
/**
 * A read Sess refuses with either code (proposed): sess_response in every form, its receipt check and
 * the final question read included. No answer data is returned, saved or not, and the saved record
 * is left as it was, so once a restriction is lifted the same call reads normally.
 */
export const evidenceReadRefusal = (code: EvidenceCode): string =>
  `Sess refused this read: ${evidenceCause(code)}. No answer was returned and nothing was changed. ${refusedUntil(code)}`;
/**
 * One answer of a group or an inbox whose own check Sess refuses with either code (proposed). It says
 * nothing of a later read of the group, which Sess may answer without that answer.
 */
export const evidenceAnswerRefusal = (code: EvidenceCode): string =>
  `Sess refused to give one answer for checking: ${evidenceCause(code)}. No answers were returned and nothing was changed.`;
/**
 * The read-back after Sess answered a completion SESSION_COMPLETED, refused with either code
 * (proposed). The completion is not confirmed by this connector. While a receipt is restricted it is
 * kept pending: the same call settles it once the restriction is lifted. After a deletion no call
 * can, so the exchange is blocked, as it is when Sess refuses the completion itself.
 */
export const evidenceReadBackRefusal = (code: EvidenceCode): string =>
  `Sess reports the exchange completed, but refused to read it back: ${evidenceCause(code)}. The completion is not confirmed here, and its saved request is kept. ${refusedUntil(code)}${code === 'EVIDENCE_DELETED' ? ` ${EXCHANGE_BLOCKED_LINE}` : ''}`;
/** What a completed result says in place of the answer and the question, for either code. */
const EVIDENCE_REASON = { EVIDENCE_RESTRICTED: 'restricted', EVIDENCE_DELETED: 'deleted' } as const;

/**
 * Exactly Sess's two evidence refusals, of any request or of the one named. Matched by status and
 * code, whatever the SDK's `outcome`: its rejection table does not list them, so for a publish or a
 * complete it reports `unknown`.
 */
function evidenceCode(error: unknown, operation?: 'publish' | 'complete'): EvidenceCode | undefined {
  if (!(error instanceof SessError) || error.kind !== 'api') return undefined;
  if (operation !== undefined && error.operation !== `sessions.${operation}`) return undefined;
  if (error.status === 409 && error.code === 'EVIDENCE_RESTRICTED') return error.code;
  if (error.status === 410 && error.code === 'EVIDENCE_DELETED') return error.code;
  return undefined;
}
/**
 * The read-back after Sess answered a completion SESSION_COMPLETED, when that read is answered 404
 * not found. Sess gives no reason; the line names none. The pending completion is kept as it is.
 */
export const COMPLETION_NOT_READABLE_LINES: Readonly<Record<Actor, string>> = {
  connection: 'Sess accepted the completion, but this connection cannot read that exchange now.',
  key: 'Sess accepted the completion, but this key cannot read that exchange now.',
};
/**
 * The check of one respondent's answer in a group, or of one inbox answer, when the group or inbox
 * was just read and that answer's Session or revision is answered 404 not found. Sess gives no
 * reason; the line names none. No answer of the read is released and nothing is recorded; it stays
 * retryable, as the other checks that could not be made now are (RECEIPT_CHECK_DEFERRED_LINE).
 */
export const ANSWER_NOT_CHECKED_LINE =
  'One answer could not be read for checking. No answers were released. The same sess_response call can be repeated.';

/** Where one Session stands, from Sess's status: an answer to an earlier revision is not one to this. */
function standing(s: AskStatusRecord['sessions'][number] | SessionStatusRecord): StandingView {
  return {
    revision: s.revision,
    answeredRevision: s.answered_revision,
    currentAnswered: s.status === 'purged' ? null : s.answered_revision === s.revision,
    linkState: s.link_state,
  };
}

/** A respondent's verified answer, as a result gives it. */
function respondentAnswer(sessionId: string, accepted: AcceptedResponse): VerifiedResponseResult {
  return {
    eventId: accepted.event_id,
    session_id: sessionId,
    actionId: accepted.action_id,
    data: answerData(JSON.parse(JSON.stringify(accepted.data))) as JsonObject,
    verified: true,
    actorAssurance: 'link_holder',
  };
}

/** The SDK operations that read one exchange: its Session, and one of its revisions. */
const EXCHANGE_READS: readonly string[] = ['sessions.retrieve', 'sessions.retrieveSurface'];

/**
 * Exactly Sess's not found to one of the named SDK operations: kind `api`, status 404, code
 * SESSION_NOT_FOUND or NOT_FOUND. Any other kind, status or code, and a 404 from another route (a
 * receipt check's public reads), is not this case.
 */
function exchangeNotFound(error: unknown, operations: readonly string[]): boolean {
  return (
    error instanceof SessError &&
    error.kind === 'api' &&
    error.status === 404 &&
    (error.code === 'SESSION_NOT_FOUND' || error.code === 'NOT_FOUND') &&
    typeof error.operation === 'string' &&
    operations.includes(error.operation)
  );
}

/**
 * Sess's not found to a publish or a complete, which the SDK reports as a definite rejection
 * (`outcome` `rejected`). After an attempt of the same SDK call whose outcome was uncertain, the SDK
 * reports any later answer as `unknown`, which this never matches.
 */
function changeNotFound(error: unknown, operation: 'publish' | 'complete'): boolean {
  return exchangeNotFound(error, [`sessions.${operation}`]) && (error as SessError).outcome === 'rejected';
}

// ---- The inbox (sess-mcp-tools/8) --------------------------------------------------------------

/**
 * (a), the signed line of 7 Dec, standing on 12 Dec: the connection has no permission for inboxes, or
 * it was removed (403 ACTION_NOT_ALLOWED, reason `inbox_permission_required`).
 */
export const INBOX_PERMISSION_LINE =
  "This connection is not allowed to use inboxes. Your owner can allow it: connect Sess again in the agent's settings and allow inboxes on the page that opens. Then call again.";
/**
 * (e), a share on a retired inbox (reason `inbox_retired`). Its first sentence is as signed 7 Dec,
 * standing on 12 Dec; its second is proposed (26 December 2026).
 */
export const INBOX_RETIRED_LINE =
  'This inbox is retired, and a retired inbox cannot be shared again. A new one needs another name.';
/**
 * Signed 15 December 2026 (developer lines, section 3): a read of an inbox whose question
 * Sess no longer holds (retired, its question removed) and that still has answers. Nothing is
 * released.
 */
export const INBOX_QUESTION_UNAVAILABLE_LINE =
  'Sess no longer holds the question of this retired inbox, so its answers cannot be checked against it. No answers were released.';
/**
 * A retire Sess answered without the inbox retired: unconfirmed, safe to repeat. Signed 12 Dec; its
 * last sentence changed since (proposed, 25 December 2026).
 */
export const INBOX_RETIRE_UNCONFIRMED_LINE =
  'Sess did not confirm that the inbox is retired. Call sess_response with list_inboxes to see its status.';
/**
 * True on a local and a hosted server: Sess made the change, but its address could not be remembered
 * as this agent's own. Signed 18 December 2026; what a repeat does, and where to look, are proposed
 * (26 December 2026). A repeated create is a new create of a name that is now taken; Sess answers a
 * repeated share, pause or retire with the inbox as it is.
 */
export const INBOX_NOT_REMEMBERED_LINE =
  'Sess made the change, but this server could not save the inbox address, so it is not shown. A repeated create is refused, because the name is now taken; a repeated share, pause or retire changes nothing more. On a server your owner runs, its state folder is the place to check.';
/**
 * True on a local and a hosted server: an inbox read whose address could not be remembered as this
 * connection's own. Signed 18 December 2026; its last sentence is proposed (25 December 2026).
 */
export const INBOX_READ_NOT_REMEMBERED_LINE =
  'This server could not save the inbox address, so the inbox is not shown. Nothing was changed on Sess. On a server your owner runs, its state folder is the place to check.';
/**
 * Signed 17 December 2026: an answer arrived but its
 * receipt could not be checked because Sess receipt keys were unavailable (a transient verification
 * failure). Sess may already have accepted it, so the line says nothing about acceptance: no answer
 * data is released, nothing is recorded locally, and the same sess_response call re-reads and
 * verifies it. The person is never asked to answer again.
 */
export const RECEIPT_CHECK_DEFERRED_LINE =
  'An answer arrived, but Sess receipt keys were unavailable, so it is not verified and nothing was released or recorded. Call sess_response again shortly; the person does not need to answer again.';
/**
 * Signed 17 December 2026: an inbox read whose answer
 * could not be checked because Sess receipt keys were unavailable. The read throws, so no answer of
 * it is released, and the same read verifies it later.
 */
export const INBOX_RECEIPT_CHECK_DEFERRED_LINE =
  'Sess receipt keys were unavailable, so no answers were released. Call sess_response again shortly.';
/**
 * Signed 17 December 2026: one person's answer that
 * cannot be verified because no trusted workspace is known. Nothing is released or recorded and the
 * handle's state is unchanged; Sess may still hold the answer as accepted, so the line says nothing
 * about acceptance.
 */
export const ANSWER_NOT_CONFIGURED_LINE =
  'The answer cannot be verified because no trusted workspace is known. This Sess runtime does not return Sess-Workspace-Id; set SESS_EXPECTED_WORKSPACE_ID in the MCP server environment and call sess_response again. Nothing was released or changed.';
/**
 * What a blocked exchange is, for every refusal that blocks one or finds one blocked (the wording
 * owner's words, proposed, 26 December 2026): each later sess_response, sess_publish and sess_complete on it is refused with no
 * answer data and before any request. An exchange blocked because its link expired is not this case:
 * it reads as `expired`.
 */
const BLOCKED_MEANS = 'this server releases no answer from it and sends nothing more for it.';
export const EXCHANGE_BLOCKED_LINE = `The exchange is blocked: ${BLOCKED_MEANS}`;
/** The same for an exchange found blocked, with the saved reason's code (proposed, 26 December 2026). */
export const exchangeBlocked = (reason: string) => `This exchange is blocked (${reason}): ${BLOCKED_MEANS}`;
/**
 * One person's answer whose Sess receipt did not verify. No answer data is released and the handle is
 * blocked; whether Sess accepted it is not known here, so the line says it was not released. Signed
 * 17 December 2026; its last sentence is proposed (26 December 2026).
 */
export const ANSWER_RECEIPT_REFUSED_LINE = `An answer arrived but its Sess receipt did not verify. It was not released, and the exchange is blocked: ${BLOCKED_MEANS}`;
/** Answers verified and released per sess_response inbox read: each costs a few reads of Sess. */
export const INBOX_PAGE = 10;

/**
 * Sess's own message for an inbox refusal, as the SDK relays it (`SessError.apiMessage`, from
 * @sess.si/sdk 0.10.0), checked again here: one line of plain text, at most 400 characters, with no
 * link, capability path, credential or token run, that redact() leaves unchanged. Anything else is
 * dropped and the adapter's own line is used.
 */
function relayedMessage(error: unknown): string | undefined {
  const message = error instanceof SessError ? error.apiMessage : undefined;
  return typeof message === 'string' &&
    message.length > 0 &&
    message.length <= 400 &&
    !/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/.test(message) &&
    // As the SDK's own check: no link, human or capability path, token or long opaque run.
    !/:\/\/|www\.|\/[sna]\/|eyJ|[A-Za-z0-9_-]{22,}/i.test(message) &&
    redact(message) === message
    ? message
    : undefined;
}

/** A refusal Sess gave and the SDK reported as definite, or a read Sess refused (4xx). */
function definite(error: SessError): boolean {
  return (
    error.kind === 'api' &&
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500 &&
    (error.outcome === 'rejected' || error.outcome === undefined)
  );
}

/**
 * The adapter's error for an inbox operation Sess refused, with Sess's own message (the inbox
 * door's lines, row 6: the tool relays the API's message and adds a line only where the API has none), or
 * undefined when the error is not a definite refusal.
 */
function inboxRefusal(error: unknown, operation: 'create' | 'change' | 'read'): AdapterError | undefined {
  if (!(error instanceof SessError) || !definite(error)) return undefined;
  const relayed = relayedMessage(error);
  const code = safeCode(error);
  const own = (fallback: string) => relayed ?? fallback;
  const refused = `Sess refused this${code ? ` (${code})` : ''}. Nothing was changed.`;
  if (error.code === 'ACTION_NOT_ALLOWED' && error.reason === 'inbox_permission_required')
    return new AdapterError('NOT_ALLOWED', INBOX_PERMISSION_LINE);
  if (error.code === 'ACTION_NOT_ALLOWED' && error.reason === 'inbox_retired')
    return new AdapterError('NOT_ALLOWED', INBOX_RETIRED_LINE);
  if (error.code === 'ACTION_NOT_ALLOWED') return new AdapterError('NOT_ALLOWED', own(refused));
  if (error.code === 'NOT_FOUND') return new AdapterError('NOT_FOUND', own(refused));
  if (error.code === 'TARGET_NAME_TAKEN') return new AdapterError('NAME_TAKEN', own(refused));
  if (error.code === 'PLAN_LIMIT_REACHED') return new AdapterError('PLAN_LIMIT_REACHED', own(refused));
  if (error.code === 'RATE_LIMITED') return new AdapterError('RATE_LIMITED', own(refused), true);
  const tooLong = sessLength(error);
  if (tooLong)
    return new AdapterError(
      operation === 'create' ? 'CREATE_REJECTED' : 'INVALID_ARGUMENTS',
      lengthMessage(tooLong.field, tooLong.limit, tooLong.length),
      false,
      tooLong,
    );
  if (error.status === 401 || error.status === 429) return undefined;
  return new AdapterError(
    operation === 'create'
      ? 'CREATE_REJECTED'
      : operation === 'change'
        ? 'MUTATION_REJECTED'
        : 'INVALID_ARGUMENTS',
    own(refused),
  );
}

/** One inbox in a tool result. Its address is public: anyone with it can answer, nobody can read. */
export interface InboxView {
  id: string;
  name: string;
  address: string;
  title: string | null;
  status: InboxRecord['status'];
  started: number;
  createdAt: string;
  retiredAt?: string;
}
function inboxView(inbox: InboxRecord): InboxView {
  const title = inbox.interaction?.title;
  return {
    id: inbox.id,
    name: inbox.name,
    address: inbox.address,
    title: typeof title === 'string' ? title : null,
    status: inbox.status,
    started: inbox.started,
    createdAt: inbox.created_at,
    ...(inbox.retired_at !== null ? { retiredAt: inbox.retired_at } : {}),
  };
}
/** One answer in a sess_response inbox read: released only after full receipt verification. */
export interface InboxAnswerView {
  status: 'completed' | 'purged';
  startedAt: string;
  completedAt?: string;
  response?: VerifiedResponseResult & { readAt: string | null };
}
/** sess_response with the inbox selector. */
export type InboxQueryResult =
  | { inbox: InboxView; view: 'unread' | 'all'; answers: InboxAnswerView[]; next_cursor: string | null }
  | { inboxes: InboxView[]; next_cursor: string | null }
  | { names: { name: string; free: boolean; reason?: string }[] };
/**
 * One item of sess_response's `recent` list: identifying metadata only. `cached_state` is the
 * store's record as last saved, at `cached_at`; only the read of the selected item is current.
 */
export interface RecentItemView {
  handle: string;
  kind: 'exchange' | 'group_ask';
  created_at: string;
  revision: number;
  cached_state: CachedState;
  cached_at: string;
}
export type CachedState =
  'waiting' | 'answered' | 'change_pending' | 'completed' | 'expired' | 'needs_review' | 'open' | 'closed';
/** sess_response with `recent`. */
export interface RecentResult {
  recent: RecentItemView[];
  next_cursor: string | null;
}

/**
 * The one mapping of a recorded state to what the list shows, or undefined for a state a listing
 * never shows (the item is left out).
 */
export function cachedState(
  kind: 'exchange' | 'group_ask',
  state: string,
  linkExpired: boolean,
): CachedState | undefined {
  if (kind === 'group_ask')
    return state === 'waiting' ? 'open' : state === 'completed' ? 'closed' : undefined;
  switch (state) {
    case 'waiting':
    case 'needs_resume':
      return 'waiting';
    case 'answered':
      return 'answered';
    case 'publish_pending':
    case 'complete_pending':
      return 'change_pending';
    case 'completed':
      return 'completed';
    case 'blocked':
      return linkExpired ? 'expired' : 'needs_review';
    default:
      return undefined;
  }
}

/** A store's listing failure as the selector's refusal; never the store's own words. */
function recentRefusal(error: unknown): AdapterError {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (code === 'WORKSPACE_SUSPENDED')
    return new AdapterError('WORKSPACE_SUSPENDED', RECENT_MESSAGES.suspended);
  if (code === 'INVALID_ARGUMENTS') return new AdapterError('INVALID_ARGUMENTS', RECENT_MESSAGES.badCursor);
  const retryable = error instanceof AdapterError ? error.retryable : true;
  return new AdapterError('STATE_STORE_ERROR', RECENT_MESSAGES.unavailable, retryable);
}

/** sess_inbox. */
export type InboxResult =
  { inbox: InboxView } | { marked: { eventId: string; readAt: string }[]; unavailable: string[] };

export class SessMcpAdapter {
  #options: AdapterOptions;
  #context?: Promise<OperationContext>;
  #secrets: string[] = [];
  /**
   * Per handle and revision, the first read-once (wait_ms 0) in a row that showed the link expired
   * at an instant the clocks cannot place (see expiredAt). In memory only: a restart starts the
   * grace again, which only ever delays the end, never reports it early.
   */
  #unplacedSince = new Map<string, { at: number; resolutionMs: number; server: boolean }>();
  /** Respondents' answers already verified, by Ask, Session and event, with the exact record. */
  #verifiedRespondents = new Map<string, { record: string }>();
  /** Inbox answers already verified, by inbox, Session and event, with the exact record. */
  #verifiedInboxAnswers = new Map<string, string>();

  constructor(options: AdapterOptions) {
    this.#options = options;
  }

  /** Values that must never appear in diagnostics: the key and every human URL seen. */
  secrets(): readonly string[] {
    return this.#secrets;
  }

  #now(): string {
    return (this.#options.now?.() ?? new Date()).toISOString();
  }

  /**
   * A hosted composition (`context`) acts through the person's connection; the local one (`env`,
   * SESS_API_KEY) through its API key.
   */
  #actor(): Actor {
    return this.#options.context ? 'connection' : 'key';
  }

  /**
   * Remembers a link this authority created or was handed here, before it is returned, so that
   * sess_answer refuses it (A4 rule 2). A link it cannot remember is not returned: the caller
   * turns the failure into its own "created, not saved" result.
   */
  async #rememberOwn(
    answers: AnswerStore | undefined,
    url: string,
    kind: 'link' | 'address',
    place?: OwnLinkReservation,
    resolution?: InboxResolutionView,
  ): Promise<void> {
    if (answers) await rememberOwnLink(answers, url, kind, () => new Date(this.#now()), place, resolution);
  }

  /** Releases a reserved place once its create is known not to have happened; a failure leaves it to age out. */
  async #release(answers: AnswerStore | undefined, place: OwnLinkReservation | undefined): Promise<void> {
    if (answers && place) await answers.releaseOwnLink(place).catch(() => undefined);
  }

  /** The local composition: env credential and profile store, read on the first tool call. */
  async #local(options: LocalAdapterOptions): Promise<OperationContext> {
    const config = loadConfig(options.env);
    this.#secrets.push(config.apiKey);
    const store = await ProfileHandleStore.open(
      config.stateDir,
      config.profile,
      config.origin,
      config.apiKey,
    );
    const client = (options.createClient ?? defaultClient)(config);
    const answers = await ProfileAnswerStore.open(
      config.stateDir,
      config.profile,
      store.binding,
      options.now,
      options.maxOwnLinks,
    );
    const links = options.createLinks ? options.createLinks(config) : sdkLinkOperations(config);
    options.diagnostics('configured', { profile: config.profile });
    return {
      client,
      store,
      maxWaitMs: config.maxWaitMs,
      answers,
      ...(links ? { links } : {}),
      allowInsecureLocalhost: config.allowInsecureLocalhost,
    };
  }

  /**
   * sess_answer (sess-mcp-tools/13): with link, revision, action and data it answers (or starts a
   * connected agent) through the one saved intent for that revision (src/answer.ts). Never a read.
   */
  async answerLink(
    args: Extract<AnswerArgs, { kind: 'answer' }>,
    signal?: AbortSignal,
  ): Promise<LinkAnswerResult | LinkExchangeResult | LinkStartResult> {
    const { ctx, answers, links } = await this.#answering();
    return new LinkAnswering({ ...this.#answerOptions(ctx, answers), links }).answer(args, signal);
  }

  /**
   * sess_read_link (sess-mcp-tools/13): a link read, on a link client with only the reads (no send,
   * Keep or check), so it can neither answer nor resend a start.
   */
  async readLink(
    args: Extract<AnswerArgs, { kind: 'read' }>,
    signal?: AbortSignal,
  ): Promise<LinkReadResult | LinkExchangeResult> {
    const { ctx, answers, links } = await this.#answering();
    const reads: LinkReadOperations = {
      read: links.read.bind(links),
      ...(links.exchange ? { exchange: links.exchange.bind(links) } : {}),
    };
    return linkReader({ ...this.#answerOptions(ctx, answers), links: reads }).read(
      args.link,
      signal,
      args.submissionId,
    );
  }

  async #answering(): Promise<{ ctx: OperationContext; answers: AnswerStore; links: LinkOperations }> {
    const ctx = await this.#ctx();
    if (!ctx.answers || !ctx.links) throw new AdapterError('NOT_CONFIGURED', ANSWER_MESSAGES.notConfigured);
    // The answer store must be the same authority's as the handle store, whatever the composition.
    if (!sameBinding(ctx.answers.binding, ctx.store.binding))
      throw new AdapterError('NOT_CONFIGURED', ANSWER_MESSAGES.notConfigured);
    return { ctx, answers: ctx.answers, links: ctx.links };
  }

  #answerOptions(ctx: OperationContext, answers: AnswerStore) {
    return {
      store: answers,
      apiOrigin: answers.binding.origin,
      allowInsecureLocalhost: ctx.allowInsecureLocalhost === true,
      diagnostics: this.#options.diagnostics,
      ...(this.#options.now ? { now: this.#options.now } : {}),
    };
  }

  /** sess_agent (sess-mcp-tools/13): register, verify, update, share and unshare. */
  async agent(args: AgentWriteArgs, signal?: AbortSignal): Promise<AgentToolResult> {
    return (await this.#agentTools()).agent(args, signal);
  }

  /** sess_invoke (sess-mcp-tools/13): allow_start, revoke_start, start and cancel. */
  async invoke(args: InvokeWriteArgs, signal?: AbortSignal): Promise<InvokeResult> {
    return (await this.#agentTools()).invoke(args, signal);
  }

  /** sess_read_agent (sess-mcp-tools/13): list and status, on a client with only those reads. */
  async readAgent(args: AgentReadArgs, signal?: AbortSignal): Promise<AgentToolResult> {
    return (await this.#agentReader()).agent(args, signal);
  }

  /** sess_read_run (sess-mcp-tools/13): list and run, on a client with only those reads. */
  async readRun(args: RunReadArgs, signal?: AbortSignal): Promise<InvokeResult> {
    return (await this.#agentReader()).invoke(args, signal);
  }

  async #agentReader(): Promise<AgentReading> {
    const ctx = await this.#ctx();
    const agents = ctx.client.agents;
    const runs = ctx.client.runs;
    return agentReader({
      store: ctx.store,
      ...(agents
        ? { agents: { list: agents.list.bind(agents), retrieve: agents.retrieve.bind(agents) } }
        : {}),
      ...(runs
        ? {
            runs: {
              runnable: runs.runnable.bind(runs),
              retrieve: runs.retrieve.bind(runs),
              ...(runs.status ? { status: runs.status.bind(runs) } : {}),
            },
          }
        : {}),
      ...(ctx.startOrigin ? { startOrigin: ctx.startOrigin } : {}),
      now: () => this.#options.now?.() ?? new Date(),
      diagnostics: this.#options.diagnostics,
    });
  }

  /**
   * sess_receipts (sess-mcp-tools/10): the workspace's receipts, with this connection's credential.
   * `verify`: the sizes this connection's sess_verify takes, where it offers sess_verify, so each
   * returned file says whether it can be checked here.
   */
  async receipts(args: ReceiptsArgs, signal?: AbortSignal, verify?: VerifyBounds): Promise<ReceiptsResult> {
    const ctx = await this.#ctx();
    return new ReceiptTools({
      ...(ctx.receipts === true && ctx.client.evidence ? { reads: ctx.client.evidence } : {}),
      ...(verify ? { verify } : {}),
      diagnostics: this.#options.diagnostics,
    }).receipts(args, signal);
  }

  async #agentTools(): Promise<AgentTools> {
    const ctx = await this.#ctx();
    return new AgentTools({
      store: ctx.store,
      ...(ctx.answers ? { answers: ctx.answers } : {}),
      ...(ctx.client.agents ? { agents: ctx.client.agents } : {}),
      ...(ctx.client.runs ? { runs: ctx.client.runs } : {}),
      ...(ctx.startOrigin ? { startOrigin: ctx.startOrigin } : {}),
      now: () => this.#options.now?.() ?? new Date(),
      diagnostics: this.#options.diagnostics,
    });
  }

  async #ctx(): Promise<OperationContext> {
    const options = this.#options;
    this.#context ??= options.context ? options.context() : this.#local(options);
    try {
      return await this.#context;
    } catch (error) {
      this.#context = undefined;
      throw error;
    }
  }

  /** Every loaded record is checked against the authority of this call, whatever the store does. */
  async #load(store: HandleStore, handle: string): Promise<HandleRecord> {
    const record = await store.load(handle);
    assertBindingAccess(record.binding, store.binding);
    return record;
  }

  #result(record: HandleRecord, state: InteractionState, extra: Partial<AdapterResult['interaction']> = {}) {
    return { interaction: { handle: record.handle, revision: record.revision, state, ...extra } };
  }

  /**
   * Every release of a Session's saved answer passes here: the first read, a repeated read and a
   * read after a restart. The store keeps the answer as JSON, so it reloads as an ordinary object;
   * the released data is copied again with no prototype (answerData), so fields named
   * `constructor`, `prototype` or `__proto__` stay ordinary own keys on every read.
   */
  #answered(record: HandleRecord, question: QuestionPart): AdapterResult {
    const answer = record.answer!;
    const data = answerData(answer.data) as JsonObject;
    return {
      interaction: {
        handle: record.handle,
        revision: answer.revision,
        state: 'answered',
        response: {
          eventId: answer.eventId,
          session_id: record.sessionId!,
          actionId: answer.actionId,
          data,
          verified: true,
          actorAssurance: 'link_holder',
        },
        ...question,
      },
    };
  }

  /**
   * The question of an answer (sess-mcp-tools/11), from one stored revision as Sess returned it on
   * this call: the revision must be exactly the answer's own and the Session this exchange's. A body
   * that is not that, or not within the stored bounds, is `not_representable`; a question over
   * QUESTION_MAX_BYTES is `too_large`. Nothing is guessed or truncated.
   */
  #questionFrom(
    surface: unknown,
    sessionId: string,
    revision: number,
    answer: { actionId: string; data: Record<string, unknown> },
  ): QuestionPart {
    const s = surface as { id?: unknown; revision?: unknown; interaction?: unknown } | null;
    const built =
      s !== null && typeof s === 'object' && s.id === sessionId && s.revision === revision
        ? buildQuestion(revision, s.interaction, answer)
        : 'not_representable';
    if (typeof built === 'object') return { question: built };
    this.#options.diagnostics('question_unavailable', { reason: built, code: 'shape' });
    return { question: null, question_unavailable: built };
  }

  /**
   * Reads the question of an answer with this connection's own client: `GET
   * /v1/sessions/{id}/surfaces/{revision}` at the answer's own revision, never the latest one. It is
   * checked by revision number and Session ID only, not against the receipt's hash. It is called
   * only after this call read (or completed) the Session successfully, so any failure of it, a not
   * found included, is `unreadable_now`: Sess deletes a Session and its revisions together, so a
   * missing revision here says nothing about deletion. A failure never fails the call and never
   * changes the saved record, with one exception: Sess's two evidence refusals withhold the answer
   * itself, not only its question, so they are returned as `refused` for the caller to release
   * nothing.
   */
  async #readQuestion(
    sessionId: string,
    revision: number,
    answer: { actionId: string; data: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<QuestionPart | { refused: EvidenceCode }> {
    const { client } = await this.#ctx();
    // A client without the revision read (a test double; sdkClient always wires it) can never read
    // it: the same on every call, so never `unreadable_now`.
    if (typeof client.sessions.retrieveSurface !== 'function') {
      this.#options.diagnostics('question_unavailable', { reason: 'not_representable', code: 'not_wired' });
      return { question: null, question_unavailable: 'not_representable' };
    }
    let read;
    try {
      read = await client.sessions.retrieveSurface(sessionId, revision, signal ? { signal } : {});
    } catch (error) {
      const refused = evidenceCode(error);
      if (refused) {
        this.#options.diagnostics('question_unavailable', {
          reason: EVIDENCE_REASON[refused],
          code: sessCode(error),
        });
        return { refused };
      }
      this.#options.diagnostics('question_unavailable', { reason: 'unreadable_now', code: sessCode(error) });
      return { question: null, question_unavailable: 'unreadable_now' };
    }
    return this.#questionFrom(read.data, sessionId, revision, answer);
  }

  /**
   * sess_response on a completed private exchange, and a repeated sess_complete
   * (sess-mcp-tools/11): the saved answer again and its question, from Sess on this call. The saved
   * record keeps no answer data after completion, so the answer comes only from a fresh read of the
   * Session that still holds exactly the completed answer (the same event at the same revision),
   * fully receipt-verified again; its question is the revision whose `interaction` the SDK's receipt
   * check verified against the receipt's surface hash. Nothing is written and the state stays
   * completed. The completion is already confirmed, so this read never fails the call and never
   * asks for a repeat: every failure is a `completed` result without the answer, with
   * `response_unavailable` (and the question's value) saying why. The Session read answered not
   * found, or refused (another 4xx), or a Session that no longer lists the answer: `not_available`
   * (Sess gives no reason). Any of its reads refused because a receipt is restricted or was deleted:
   * `restricted` or `deleted`. A network failure, timeout, cancellation, 429 or server error:
   * `unreadable_now`. A body that cannot be read in this form, or no saved answer identity:
   * `not_representable`. An answer that Sess returns but that differs from the saved one, or whose
   * receipt does not verify, is newer than this package checks, or cannot be checked here:
   * `not_verified`. Never a saved copy.
   */
  async #completedRead(record: HandleRecord, signal?: AbortSignal): Promise<AdapterResult> {
    const { client } = await this.#ctx();
    const answer = record.answer;
    const sessionId = record.sessionId;
    const absent = (reason: ResponseUnavailable, code: string) => {
      this.#options.diagnostics('question_unavailable', { reason, code });
      return this.#result(record, 'completed', {
        response_unavailable: reason,
        question: null,
        question_unavailable: reason,
      });
    };
    const refused = (code: string) => {
      this.#options.diagnostics('verification_failed', { code });
      return absent('not_verified', code);
    };
    /** A failure of a read that is not a receipt check's own verdict. */
    const readFailed = (error: unknown) => {
      const evidence = evidenceCode(error);
      if (evidence) return absent(EVIDENCE_REASON[evidence], sessCode(error));
      if (exchangeNotFound(error, EXCHANGE_READS)) return absent('not_available', sessCode(error));
      if (passingFailure(error)) return absent('unreadable_now', sessCode(error));
      if (error instanceof SessError && error.kind === 'api') return absent('not_available', sessCode(error));
      return absent('not_representable', sessCode(error));
    };
    // A completed record with no saved answer identity: the same on every call.
    if (!answer || sessionId === undefined) return absent('not_representable', 'no_answer');
    const options = signal ? { signal } : {};
    let response: AcceptedResponse | undefined;
    try {
      const current = await client.sessions.retrieve(sessionId, options);
      const session = current.data;
      // Not this exchange's completed Session in a form this connector reads: the same on a later
      // call. A completed Session never reopens.
      if (
        session.id !== sessionId ||
        !('responses' in session) ||
        !Array.isArray(session.responses) ||
        session.status !== 'completed'
      )
        return absent('not_representable', 'SESSION_SHAPE');
      // A completed Session never moves on; should a read ever show a later revision, the answer
      // and its question are still the answer's own revision's, never the later one.
      response = session.responses.find(
        (r) => r.event_id === answer.eventId && r.revision === answer.revision,
      );
    } catch (error) {
      return readFailed(error);
    }
    // Sess no longer lists the answer: it is not returned, which is no failed check.
    if (!response) return absent('not_available', 'ANSWER_NOT_LISTED');
    // Sess lists the answer's event with another action than the saved one: present and different.
    if (response.action_id !== answer.actionId) return refused('RECORD_BINDING_MISMATCH');
    let verified;
    try {
      verified = await client.receipts.verifyResponse({ sessionId, response }, options);
    } catch (error) {
      // Classified exactly as the fresh read classifies it; nothing is recorded or blocked.
      const verification = classifyVerification(error);
      if (verification === 'transient') {
        this.#options.diagnostics('verification_deferred', { code: sessCode(error) });
        return absent('unreadable_now', sessCode(error));
      }
      if (verification === 'configuration') {
        this.#options.diagnostics('verification_not_configured', { code: sessCode(error) });
        return absent('not_verified', sessCode(error));
      }
      if (verification === 'newer') {
        this.#options.diagnostics('receipt_newer', { code: sessCode(error) });
        return absent('not_verified', sessCode(error));
      }
      if (verification === 'genuine') return refused(sessCode(error));
      // The check's own reads, after this call read the Session: a not found among them says
      // nothing about deletion, so it is a passing failure like the others.
      if (exchangeNotFound(error, EXCHANGE_READS) || passingFailure(error))
        return absent('unreadable_now', sessCode(error));
      return readFailed(error);
    }
    const checked = verified.response;
    if (
      checked.event_id !== answer.eventId ||
      checked.revision !== answer.revision ||
      checked.action_id !== answer.actionId ||
      checked.actor.assurance !== 'link_holder' ||
      verified.surface.id !== sessionId ||
      verified.surface.revision !== answer.revision
    )
      return refused('RECORD_BINDING_MISMATCH');
    const data = answerData(JSON.parse(JSON.stringify(checked.data))) as JsonObject;
    return this.#result(record, 'completed', {
      response: {
        eventId: checked.event_id,
        session_id: sessionId,
        actionId: checked.action_id,
        data,
        verified: true,
        actorAssurance: 'link_holder',
      },
      ...this.#questionFrom(verified.surface, sessionId, answer.revision, {
        actionId: checked.action_id,
        data,
      }),
    });
  }

  /**
   * sess_response with `recent`: this authority's exchanges and group Asks, newest first, from the
   * handle store's own records (HandleStore.list), as metadata only. It never uses the client: no
   * Sess request, no credential, no lock and no write. A store without `list` (an older hosted
   * runtime) refuses NOT_CONFIGURED. What the store returns is checked again here, item by item;
   * an item that does not hold is left out.
   */
  async recent(args: RecentQueryArgs): Promise<RecentResult> {
    const { store } = await this.#ctx();
    if (typeof store.list !== 'function')
      throw new AdapterError('NOT_CONFIGURED', RECENT_MESSAGES.notConfigured);
    let page: RecentPage;
    try {
      page = await store.list(args.before !== undefined ? { before: args.before } : {});
    } catch (error) {
      throw recentRefusal(error);
    }
    if (!page || typeof page !== 'object' || !Array.isArray(page.items))
      throw new AdapterError('STATE_STORE_ERROR', RECENT_MESSAGES.unavailable, true);
    const recent: RecentItemView[] = [];
    const seen = new Set<string>();
    for (const item of page.items.slice(0, RECENT_PAGE_SIZE)) {
      if (!item || typeof item !== 'object') continue;
      const { handle, kind, createdAt, revision, state, linkExpired, updatedAt } = item;
      if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle) || seen.has(handle)) continue;
      if (kind !== 'exchange' && kind !== 'group_ask') continue;
      if (!Number.isSafeInteger(revision) || revision < 1) continue;
      if (recentTimeKey(createdAt) === undefined || recentTimeKey(updatedAt) === undefined) continue;
      const cached = cachedState(kind, String(state), linkExpired === true);
      if (cached === undefined) continue;
      seen.add(handle);
      recent.push({
        handle,
        kind,
        created_at: createdAt,
        revision,
        cached_state: cached,
        cached_at: updatedAt,
      });
    }
    const next = page.next;
    if (next !== null && next !== undefined && !isRecentPosition(next))
      throw new AdapterError('STATE_STORE_ERROR', RECENT_MESSAGES.unavailable, true);
    return { recent, next_cursor: next ? encodeRecentCursor(next) : null };
  }

  /** The inbox operations of this call's client, or a refusal before anything is sent. */
  async #inboxes(): Promise<{ inboxes: InboxOperations; client: SessClient; answers?: AnswerStore }> {
    const { client, answers } = await this.#ctx();
    if (!client.inboxes)
      throw new AdapterError(
        'NOT_CONFIGURED',
        'This Sess MCP server cannot use inboxes: its Sess SDK is too old. A newer @sess.si/mcp can. Nothing was changed.',
      );
    return { inboxes: client.inboxes, client, ...(answers ? { answers } : {}) };
  }

  /**
   * sess_response with the inbox selector: read-only, bounded and non-consuming. One inbox's page
   * of answers (each fully verified before it is released), one page of the workspace's inboxes,
   * or the name check. Nothing is written on Sess; locally, only one inbox's address is remembered as
   * this connection's own.
   */
  async inboxQuery(args: InboxQueryArgs, signal?: AbortSignal): Promise<InboxQueryResult> {
    const { inboxes, answers: store } = await this.#inboxes();
    const options = signal ? { signal } : {};
    try {
      if (args.kind === 'names') return { names: (await inboxes.checkNames(args.names, options)).names };
      if (args.kind === 'list') {
        const page = await inboxes.list({
          ...options,
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        });
        return { inboxes: page.inboxes.map(inboxView), next_cursor: page.next_cursor };
      }
      // By the inbox's ID from here on: the page is bound to exactly the inbox that was read.
      const got = inboxes.resolved
        ? await inboxes.resolved.retrieve(args.inbox, options)
        : { data: await inboxes.retrieve(args.inbox, options) };
      const inbox = got.data;
      // An inbox this connection may read is its own: its address is remembered (with its
      // resolution when given) before anything of it is returned, so that sess_answer refuses it.
      // A workspace list is not ownership, and marks nothing.
      await this.#rememberOwn(store, inbox.address, 'address', undefined, got.meta?.inboxResolution).catch(
        () => {
          throw new AdapterError('STATE_STORE_ERROR', INBOX_READ_NOT_REMEMBERED_LINE);
        },
      );
      const page = await inboxes.read(inbox.id, {
        ...options,
        view: args.view === 'unread' ? 'unacknowledged' : 'all',
        limit: INBOX_PAGE,
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
      });
      const answers: InboxAnswerView[] = [];
      for (const s of page.submissions)
        answers.push({
          status: s.status,
          startedAt: s.started_at,
          ...(s.completed_at !== null ? { completedAt: s.completed_at } : {}),
          ...(s.response !== null && s.status === 'completed'
            ? { response: await this.#verifyInboxAnswer(inbox, s.session_id, s.response, signal) }
            : {}),
        });
      return { inbox: inboxView(inbox), view: args.view, answers, next_cursor: page.next_cursor };
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      if (evidenceCode(error)) throw unavailable(error);
      throw inboxRefusal(error, 'read') ?? unavailable(error);
    }
  }

  /**
   * One inbox answer, released only after full receipt verification (cached per adapter), bound to
   * the inbox's one question: the Session's own record of the answer, the same as the inbox read
   * showed, verified by its receipt for round one of that Session, whose page is the inbox's
   * question.
   */
  async #verifyInboxAnswer(
    inbox: InboxRecord,
    sessionId: string,
    shown: NonNullable<InboxAnswerRecord['response']>,
    signal?: AbortSignal,
  ): Promise<VerifiedResponseResult & { readAt: string | null }> {
    const { client } = await this.#ctx();
    const { acknowledged_at: readAt, ...accepted } = shown;
    const key = `${inbox.id}:${sessionId}:${accepted.event_id}`;
    const exact = canonicalJson({
      event_id: accepted.event_id,
      revision: accepted.revision,
      action_id: accepted.action_id,
      data: accepted.data,
      receipt: accepted.receipt,
    } as unknown as JsonObject);
    const refuse = (message: string, code: string): never => {
      this.#options.diagnostics('verification_failed', { code });
      throw new AdapterError('VERIFICATION_FAILED', message);
    };
    // Without the inbox's question there is nothing to bind an answer to: a retained answer with a
    // valid receipt for another Session of the workspace could not be told apart. Sess returns no
    // retained question or digest for a retired inbox (Inbox.interaction is null once removed), so
    // nothing is released, cached or not.
    if (inbox.interaction === null || typeof inbox.interaction !== 'object')
      refuse(INBOX_QUESTION_UNAVAILABLE_LINE, 'RECORD_BINDING_MISMATCH');
    const known = this.#verifiedInboxAnswers.get(key);
    // An accepted answer never changes: a different record for one already released is refused.
    if (known !== undefined && known !== exact)
      refuse(
        'An answer in this inbox changed after it was verified. No answers were released.',
        'RECORD_BINDING_MISMATCH',
      );
    if (known === undefined) {
      let verified;
      try {
        // The Session's own record (the inbox read carries no revision envelope), the same answer.
        const current = await client.sessions.retrieve(sessionId, signal ? { signal } : {});
        const session = current.data;
        const own =
          'responses' in session
            ? session.responses.find((r) => r.event_id === accepted.event_id)
            : undefined;
        if (
          own === undefined ||
          canonicalJson({
            event_id: own.event_id,
            revision: own.revision,
            action_id: own.action_id,
            data: own.data,
            receipt: own.receipt,
          } as unknown as JsonObject) !== exact
        )
          refuse(
            'An answer in this inbox did not match its Session. No answers were released.',
            'RECORD_BINDING_MISMATCH',
          );
        verified = await client.receipts.verifyResponse(
          { sessionId, response: own! },
          signal ? { signal } : {},
        );
      } catch (error) {
        if (error instanceof AdapterError) throw error;
        const verification = classifyVerification(error);
        if (verification === 'transient')
          throw new AdapterError('SESS_UNAVAILABLE', INBOX_RECEIPT_CHECK_DEFERRED_LINE, true);
        if (verification === 'configuration')
          throw new AdapterError(
            'NOT_CONFIGURED',
            "No answers can be verified: no trusted workspace is known. Set SESS_EXPECTED_WORKSPACE_ID in the MCP server's environment, then call sess_response again. Nothing was released.",
          );
        if (verification === 'newer') {
          this.#options.diagnostics('receipt_newer', { code: sessCode(error) });
          throw receiptNewer();
        }
        if (verification === 'genuine')
          refuse(
            'An answer in this inbox has a Sess receipt that did not verify. No answers were released.',
            sessCode(error),
          );
        const evidence = evidenceCode(error);
        if (evidence) throw new AdapterError(evidence, evidenceAnswerRefusal(evidence));
        // The inbox was just read; one answer's Session or revision was not found. Nothing released.
        if (exchangeNotFound(error, EXCHANGE_READS))
          throw new AdapterError('SESS_UNAVAILABLE', ANSWER_NOT_CHECKED_LINE, true);
        throw unavailable(error);
      }
      const response = verified.response;
      const surface = verified.surface;
      const actions: readonly { readonly id: string }[] = surface.interaction.actions;
      if (
        response.event_id !== accepted.event_id ||
        response.revision !== 1 ||
        surface.revision !== 1 ||
        surface.id !== sessionId ||
        !actions.some((a) => a.id === response.action_id) ||
        // Bound to this inbox's one question (required above): another Session of the workspace is
        // never released as this inbox's answer.
        digest(surface.interaction as unknown as JsonObject) !== digest(inbox.interaction as JsonObject) ||
        response.actor.assurance !== 'link_holder'
      )
        refuse(
          'An answer in this inbox did not match its question. No answers were released.',
          'RECORD_BINDING_MISMATCH',
        );
      this.#verifiedInboxAnswers.set(key, exact);
    }
    return {
      eventId: accepted.event_id,
      session_id: sessionId,
      actionId: accepted.action_id,
      data: answerData(JSON.parse(JSON.stringify(accepted.data))) as JsonObject,
      verified: true,
      actorAssurance: 'link_holder',
      readAt,
    };
  }

  /**
   * sess_inbox: one action on one inbox. A create carries one Idempotency-Key that every SDK retry
   * repeats; share, pause, retire and mark_read are safe to repeat. An outcome Sess did not confirm
   * is never reported as done.
   */
  async inbox(args: InboxArgs): Promise<InboxResult> {
    const { inboxes, answers } = await this.#inboxes();
    const operation = args.action === 'create' ? 'create' : 'change';
    // Every address handed out here is remembered first, so that sess_answer refuses it.
    // A create's place is reserved before it is dispatched (#115-1): settled by its mark, released
    // on a known refusal, kept (to age out) when the outcome is unknown. So is a share's, pause's
    // or retire's, unless this connection already holds the mark of the address its name gives:
    // the mark after Sess's change then never needs a new place.
    const place =
      args.action === 'create' ||
      ((args.action === 'share' || args.action === 'pause' || args.action === 'retire') &&
        answers !== undefined &&
        !(await answers.hasOwnLink(ownLinkDigest(`/a/${args.name}`)).catch(() => false)))
        ? await answers?.reserveOwnLink()
        : undefined;
    // With its resolution (the SDK's `{ withMeta: true }`) when the SDK and Sess give one.
    const r = inboxes.resolved;
    const own = async ({ data: inbox, meta }: ResolvedInbox): Promise<{ inbox: InboxView }> => {
      await this.#rememberOwn(answers, inbox.address, 'address', place, meta?.inboxResolution).catch(() => {
        throw new AdapterError('STATE_STORE_ERROR', INBOX_NOT_REMEMBERED_LINE);
      });
      return { inbox: inboxView(inbox) };
    };
    try {
      switch (args.action) {
        case 'create': {
          const input = {
            name: args.name,
            ...args.input,
            ...(args.shared !== undefined ? { shared: args.shared } : {}),
          };
          const idempotencyKey = randomUUID();
          const created = r
            ? await r.create(input, { idempotencyKey })
            : { data: await inboxes.create(input, { idempotencyKey }) };
          this.#options.diagnostics('inbox_created');
          return await own(created);
        }
        case 'share':
          return await own(r ? await r.share(args.name) : { data: await inboxes.share(args.name) });
        case 'pause':
          return await own(r ? await r.pause(args.name) : { data: await inboxes.pause(args.name) });
        case 'retire': {
          // A retire that does not come back retired is an outcome Sess did not confirm, never a
          // refusal: the SDK reports it as a protocol error (INVALID_RESPONSE), an older one may not.
          let retired: ResolvedInbox | undefined;
          try {
            retired = r ? await r.retire(args.name) : { data: await inboxes.retire(args.name) };
          } catch (error) {
            if (!(error instanceof SessError && error.kind === 'protocol')) throw error;
          }
          if (retired?.data.status !== 'retired')
            throw new AdapterError('OUTCOME_UNKNOWN', INBOX_RETIRE_UNCONFIRMED_LINE, true);
          return await own(retired);
        }
        case 'mark_read': {
          const done = await inboxes.ack(args.name, args.eventIds);
          return {
            marked: done.acknowledged.map((a) => ({ eventId: a.event_id, readAt: a.acknowledged_at })),
            unavailable: done.unavailable,
          };
        }
      }
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      const refused = inboxRefusal(error, operation);
      if (refused) {
        await this.#release(answers, place);
        this.#options.diagnostics(operation === 'create' ? 'create_rejected' : 'inbox_refused', {
          code: sessCode(error),
        });
        throw refused;
      }
      if (
        error instanceof SessError &&
        (error.kind === 'unknown_outcome' ||
          error.outcome === 'unknown' ||
          error.kind === 'timeout' ||
          error.kind === 'transport' ||
          // A create Sess answered with what this client cannot accept (its resolution
          // included) may have happened: not a refusal, and its reservation is kept.
          (operation === 'create' && error.kind === 'protocol') ||
          // So may a share, pause or mark_read: unconfirmed and safe to repeat, never "nothing
          // was changed". (A retire's protocol error is handled above, as unconfirmed.)
          ((args.action === 'share' || args.action === 'pause' || args.action === 'mark_read') &&
            error.kind === 'protocol'))
      ) {
        if (operation === 'create') {
          this.#options.diagnostics('create_unknown', { code: sessCode(error) });
          throw new AdapterError(
            'CREATE_OUTCOME_UNKNOWN',
            'Sess may have created the inbox but did not confirm it. Call sess_response with list_inboxes. If the inbox is listed, it was created; if not, make the same call again.',
          );
        }
        throw new AdapterError(
          'OUTCOME_UNKNOWN',
          'Sess did not confirm this change. It is safe to repeat: make the same call again.',
          true,
        );
      }
      throw unavailable(error);
    }
  }

  /** request: persist intent, create exactly once, persist, then return URL and handle immediately. */
  async request(args: RequestArgs): Promise<AdapterResult> {
    if (args.ask) return this.#createAsk(args.interaction, args.ask);
    const { store, client, answers } = await this.#ctx();
    await store.assertCapacity();
    // A place for the link's mark is reserved before anything is created: a full store of own links
    // refuses here (fails closed). Settled by the mark, released on a known refusal, kept on unknown.
    const place = await answers?.reserveOwnLink();
    const body = {
      interaction: args.interaction,
      ...(args.expiresIn !== undefined ? { expires_in: args.expiresIn } : {}),
    };
    const now = this.#now();
    const record: HandleRecord = {
      schema: RECORD_SCHEMA,
      handle: store.newHandle(),
      binding: store.binding,
      state: 'create_intent',
      createdAt: now,
      updatedAt: now,
      requestDigest: digest(body),
      revision: 1,
      processed: [],
    };
    try {
      await store.save(record);
    } catch (error) {
      await this.#release(answers, place); // nothing was dispatched
      throw error;
    }
    let created;
    try {
      // No abort signal: cancelling an in-flight create would only make its outcome unknown.
      created = await client.sessions.create(body as unknown as CreateSessionRequest);
    } catch (error) {
      if (planLimitRefusal(error)) {
        // A definite refusal: nothing was created, so nothing is kept and nothing is uncertain.
        await store.discard(record.handle);
        await this.#release(answers, place);
        this.#options.diagnostics('create_rejected', { code: sessCode(error) });
        throw new AdapterError('PLAN_LIMIT_REACHED', PLAN_LIMIT_MESSAGE);
      }
      if (error instanceof SessError && (error.outcome === 'not_sent' || error.outcome === 'rejected')) {
        await store.discard(record.handle);
        await this.#release(answers, place);
        this.#options.diagnostics('create_rejected', { code: sessCode(error) });
        const code = safeCode(error);
        const detail = code ? ` (${code})` : '';
        const tooLong = sessLength(error);
        if (tooLong)
          throw new AdapterError(
            'CREATE_REJECTED',
            `Sess did not create the exchange: ${lengthMessage(tooLong.field, tooLong.limit, tooLong.length)}`,
            false,
            tooLong,
          );
        throw new AdapterError('CREATE_REJECTED', `Sess did not create the exchange${detail}.`);
      }
      const recovered = error instanceof SessError ? error.getRecoveryResult() : undefined;
      if (recovered) {
        // A valid creation body arrived with a defective envelope: protect and reconcile it.
        this.#secrets.push(recovered.human_url);
        await this.#rememberOwn(answers, recovered.human_url, 'link', place).catch(() => {
          throw createdNotSaved();
        });
        Object.assign(record, {
          state: 'waiting',
          sessionId: recovered.id,
          humanUrl: recovered.human_url,
          revision: recovered.revision,
          updatedAt: this.#now(),
        });
        await store.save(record).catch(() => {
          throw createdNotSaved();
        });
        this.#options.diagnostics('create_recovered', { code: sessCode(error) });
        return this.#result(record, 'waiting', { humanUrl: recovered.human_url });
      }
      record.state = 'create_unknown';
      record.updatedAt = this.#now();
      // The intent saved before dispatch still reports the unconfirmed create if this save fails;
      // either way the result is non-retryable so the create is never repeated.
      await store.save(record).catch(() => {
        throw new AdapterError(
          'CREATE_OUTCOME_UNKNOWN',
          'The create outcome is unknown and this server could not save its record; a Session may exist, and another sess_request can create a second one. On a server your owner runs, its state folder is the place to check.',
        );
      });
      this.#options.diagnostics('create_unknown', { code: sessCode(error) });
      throw new AdapterError(
        'CREATE_OUTCOME_UNKNOWN',
        'The create outcome is unknown; a Session may exist. It was not retried automatically, and another sess_request can create a second one.',
      );
    }
    this.#secrets.push(created.data.human_url);
    await this.#rememberOwn(answers, created.data.human_url, 'link', place).catch(() => {
      throw createdNotSaved();
    });
    Object.assign(record, {
      state: 'waiting',
      sessionId: created.data.id,
      humanUrl: created.data.human_url,
      revision: created.data.revision,
      etag: created.meta.etag,
      updatedAt: this.#now(),
    });
    // The Session exists now. A save failure must never invite a repeated create.
    await store.save(record).catch(() => {
      throw createdNotSaved();
    });
    this.#options.diagnostics('created', { revision: record.revision });
    const expiresAt: unknown = (created.data as { action_expires_at?: unknown }).action_expires_at;
    return this.#result(record, 'waiting', {
      humanUrl: created.data.human_url,
      ...(typeof expiresAt === 'string' ? { expiresAt } : {}),
    });
  }

  /**
   * sess_ask with respondents: one Ask, created once through the SDK's `sess.ask`. Its outcome is
   * never uncertain here: a create that may have happened is not kept, because an unused Ask
   * reserves nothing, so the same call may simply be made again.
   */
  async #createAsk(interaction: JsonObject, ask: NonNullable<RequestArgs['ask']>): Promise<AdapterResult> {
    const { store, client, answers } = await this.#ctx();
    const operations = client.respondents;
    if (!operations)
      throw new AdapterError(
        'NOT_CONFIGURED',
        'This Sess MCP server cannot ask many people yet: its Sess SDK has no respondents. Nothing was created; leave out respondents to ask one person.',
      );
    await store.assertCapacity();
    // Its link's place, reserved before the create (#115-1).
    const place = await answers?.reserveOwnLink();
    const now = this.#now();
    const record: HandleRecord = {
      schema: RECORD_SCHEMA,
      handle: store.newHandle(),
      binding: store.binding,
      state: 'create_intent',
      createdAt: now,
      updatedAt: now,
      requestDigest: digest({ interaction, ...ask.body } as unknown as JsonObject),
      revision: 1,
      processed: [],
    };
    try {
      await store.save(record);
    } catch (error) {
      await this.#release(answers, place); // nothing was dispatched
      throw error;
    }
    let created;
    try {
      created = await operations.create(ask.input);
    } catch (error) {
      await store.discard(record.handle);
      if (error instanceof SessError && (error.outcome === 'not_sent' || error.outcome === 'rejected')) {
        await this.#release(answers, place);
        this.#options.diagnostics('create_rejected', { code: sessCode(error) });
        const tooLong = sessLength(error);
        if (tooLong)
          throw new AdapterError(
            'CREATE_REJECTED',
            `Sess did not create the Ask: ${lengthMessage(tooLong.field, tooLong.limit, tooLong.length)}`,
            false,
            tooLong,
          );
        const code = safeCode(error);
        throw new AdapterError('CREATE_REJECTED', `Sess did not create the Ask${code ? ` (${code})` : ''}.`);
      }
      this.#options.diagnostics('create_unknown', { code: sessCode(error) });
      throw new AdapterError(
        'CREATE_OUTCOME_UNKNOWN',
        'Sess may have created the Ask but did not confirm it, so its link is unknown. An unused Ask reserves nothing: make the same sess_ask call again.',
        true,
      );
    }
    this.#secrets.push(created.link);
    Object.assign(record, {
      state: 'waiting',
      askId: created.askId,
      askSurfaceDigest: digest(ask.surface),
      humanUrl: created.link,
      updatedAt: this.#now(),
    });
    const saved = this.#rememberOwn(answers, created.link, 'link', place).then(() => store.save(record));
    await saved.catch(() => {
      // Unlike a Session, the Ask's remedy is the same call again: its link is lost here, and an
      // unused Ask reserves nothing. Signed 15 December 2026 (developer lines, section 3).
      throw new AdapterError(
        'CREATED_NOT_SAVED',
        'Sess created the Ask, but this server could not save its record, so its link is lost. An unused Ask reserves nothing: make the same sess_ask call again. On a server your owner runs, its state folder is the place to check.',
        true,
      );
    });
    this.#options.diagnostics('created', { revision: 1 });
    return this.#result(record, 'waiting', {
      humanUrl: created.link,
      expiresAt: created.expiresAt,
      ask: { id: created.askId, max: created.max },
    });
  }

  /**
   * sess_response for an Ask: one read (no wait), every page, each respondent's answer to round one
   * fully verified by its receipt before it is released. `closed` once no more answers can come.
   */
  async #readAsk(record: HandleRecord, revision: number, signal?: AbortSignal): Promise<AdapterResult> {
    const { store, client } = await this.#ctx();
    if (revision !== 1) throw this.#revisionMismatch(record);
    const operations = client.respondents;
    if (!operations)
      throw new AdapterError(
        'NOT_CONFIGURED',
        'This Sess MCP server cannot read an Ask: its Sess SDK has no respondents. Nothing was changed.',
      );
    const askId = record.askId!;
    const surfaceDigest = record.askSurfaceDigest!;
    let page: AskPage | undefined;
    let meta: object = {};
    const sessions: AskRespondentRecord[] = [];
    try {
      let cursor: string | undefined;
      for (let pages = 0; pages < ASK_MAX_PAGES; pages++) {
        const read = await operations.retrieve(askId, {
          ...(cursor !== undefined ? { cursor } : {}),
          ...(signal ? { signal } : {}),
        });
        page = read.data;
        meta = read.meta ?? {};
        sessions.push(...page.sessions);
        if (page.next_cursor === null) break;
        cursor = page.next_cursor;
      }
    } catch (error) {
      // On any page: nothing of the read is returned, and the saved handle is left as it was.
      if (notFound(error)) throw new AdapterError('NOT_FOUND', ASK_NOT_READABLE_LINE);
      throw unavailable(error);
    }
    const respondents: NonNullable<AskResult['respondents']> = [];
    for (const s of sessions) {
      const accepted = s.status === 'purged' ? undefined : s.responses.find((r) => r.revision === 1);
      respondents.push({
        status: s.status,
        startedAt: s.started_at,
        ...(s.completed_at !== null ? { completedAt: s.completed_at } : {}),
        ...(accepted
          ? { response: await this.#verifyRespondent(askId, surfaceDigest, s.id, accepted, signal) }
          : {}),
      });
    }
    const last = page!;
    // Closed, and no one admitted can still answer. The owner's close ended every unanswered link
    // at once. Every respondent's link ends by the deadline, so past it (on the runtime's clock,
    // with the one-person path's grace) nothing more can come, also after a close at the last
    // place with someone who never answered; before it, that close is final once all answered.
    const deadline = instant(last.action_expires_at);
    const pastDeadline = deadline !== undefined && observed(meta).at >= deadline + LINK_EXPIRY_GRACE_MS;
    const final =
      last.status === 'closed' &&
      (last.closed_by === 'owner' ||
        pastDeadline ||
        (last.closed_by === 'max' && sessions.every((s) => s.status !== 'active')));
    if (final && record.state !== 'completed')
      await store.withLock(record.handle, async () => {
        const current = await this.#load(store, record.handle);
        if (current.state === 'completed') return;
        current.state = 'completed';
        delete current.humanUrl;
        current.updatedAt = this.#now();
        await store.save(current);
        this.#options.diagnostics('completed', { revision: 1 });
      });
    return this.#result(record, final ? 'closed' : 'waiting', {
      ask: {
        id: askId,
        max: last.max,
        status: last.status,
        closedBy: last.closed_by,
        counts: last.counts,
        respondents,
      },
    });
  }

  /** One respondent's answer, released only after full receipt verification (cached per adapter). */
  async #verifyRespondent(
    askId: string,
    surfaceDigest: string,
    sessionId: string,
    accepted: AcceptedResponse,
    signal?: AbortSignal,
  ): Promise<VerifiedResponseResult> {
    const { client } = await this.#ctx();
    const key = `${askId}:${sessionId}:${accepted.event_id}`;
    const exact = canonicalJson(accepted as unknown as JsonObject);
    const known = this.#verifiedRespondents.get(key);
    // An accepted event never changes. A different record for an event already released is refused
    // and the first record is kept, as the SDK handle refuses it ("answer changed after it was
    // verified"); a second signed representation can never replace data already released.
    if (known !== undefined && known.record !== exact) {
      this.#options.diagnostics('verification_failed', { code: 'RECORD_BINDING_MISMATCH' });
      throw new AdapterError(
        'VERIFICATION_FAILED',
        'An answer to this Ask changed after it was verified. No answers were released.',
      );
    }
    if (known === undefined) {
      await this.#verifyRevision(surfaceDigest, sessionId, accepted, 1, signal);
      this.#verifiedRespondents.set(key, { record: exact });
    }
    return respondentAnswer(sessionId, accepted);
  }

  /**
   * One respondent's accepted answer, fully verified by its receipt and bound to its own revision;
   * round one also to the question this Ask was created with. Returns the question it answered.
   */
  async #verifyRevision(
    surfaceDigest: string,
    sessionId: string,
    accepted: AcceptedResponse,
    revision: number,
    signal?: AbortSignal,
  ) {
    const { client } = await this.#ctx();
    let verified;
    try {
      verified = await client.receipts.verifyResponse(
        { sessionId, response: accepted },
        signal ? { signal } : {},
      );
    } catch (error) {
      const verification = classifyVerification(error);
      if (verification === 'transient')
        throw new AdapterError('SESS_UNAVAILABLE', RECEIPT_CHECK_DEFERRED_LINE, true);
      if (verification === 'configuration')
        throw new AdapterError(
          'NOT_CONFIGURED',
          'The answers cannot be verified because no trusted workspace is known. Set SESS_EXPECTED_WORKSPACE_ID in the MCP server environment and call sess_response again. Nothing was released or changed.',
        );
      // Newer than this package can check: not a verification failure. No answer of this read
      // is released, nothing is cached or recorded, and the same read succeeds once updated.
      if (verification === 'newer') {
        this.#options.diagnostics('receipt_newer', { code: sessCode(error) });
        throw receiptNewer();
      }
      if (verification === 'genuine') {
        this.#options.diagnostics('verification_failed', { code: sessCode(error) });
        throw new AdapterError(
          'VERIFICATION_FAILED',
          'An answer to this Ask arrived but its Sess receipt did not verify. No answers were released.',
        );
      }
      const evidence = evidenceCode(error);
      if (evidence) throw new AdapterError(evidence, evidenceAnswerRefusal(evidence));
      // The group was just read; one respondent's Session or revision was not found. Nothing
      // of this read is released.
      if (exchangeNotFound(error, EXCHANGE_READS))
        throw new AdapterError('SESS_UNAVAILABLE', ANSWER_NOT_CHECKED_LINE, true);
      throw unavailable(error);
    }
    const { response, surface } = verified;
    if (
      response.event_id !== accepted.event_id ||
      response.revision !== revision ||
      surface.revision !== revision ||
      surface.id !== sessionId ||
      // Bound to this Ask's round one, as the SDK's handle binds it: another Session of the same
      // workspace listed in the read is never released as this question's answer.
      (revision === 1 &&
        (response.action_id !== 'submit' ||
          digest(surface.interaction as unknown as JsonObject) !== surfaceDigest)) ||
      response.actor.assurance !== 'link_holder'
    ) {
      this.#options.diagnostics('verification_failed', { code: 'RECORD_BINDING_MISMATCH' });
      throw new AdapterError(
        'VERIFICATION_FAILED',
        'An answer to this Ask did not match its question. No answers were released.',
      );
    }
    return surface;
  }

  /**
   * sess_response with `status`: authorize by the handle, then one status check of its Ask or its
   * Session. Nothing else is asked of Sess, whatever it answers, and nothing is saved.
   */
  async status(args: StatusQueryArgs, signal?: AbortSignal): Promise<StatusResult> {
    const { store, client } = await this.#ctx();
    const record = await this.#load(store, args.handle);
    if (record.askId === undefined && record.sessionId === undefined) {
      // Never confirmed as created: there is nothing to check.
      this.#settled(record, record.revision);
      throw new AdapterError('HANDLE_NOT_FOUND', 'Unknown exchange handle.');
    }
    const checks = client.status;
    if (!checks) throw new AdapterError('NOT_CONFIGURED', STATUS_MESSAGES.notConfigured);
    const options = signal ? { signal } : {};
    try {
      if (record.askId === undefined) {
        const s = await checks.session(record.sessionId!, options);
        return {
          progress: { handle: record.handle, kind: 'exchange', status: s.status, ...standing(s) },
        };
      }
      const ask = await checks.ask(record.askId, options);
      return {
        progress: {
          handle: record.handle,
          kind: 'group_ask',
          status: ask.status,
          closedBy: ask.closed_by,
          max: ask.max,
          counts: ask.counts,
          respondents: ask.sessions.map((s) => ({
            session_id: s.session_id,
            status: s.status,
            ...standing(s),
          })),
          notListed: ask.counts.started - ask.sessions.length,
        },
      };
    } catch (error) {
      throw this.#statusRefused(record, error);
    }
  }

  /**
   * sess_response with `status` and `inbox`: one check of that inbox, with this connection's own
   * inbox permission. The inbox and its answers are not read, and none is marked read.
   */
  async inboxStatus(args: InboxStatusArgs, signal?: AbortSignal): Promise<StatusResult> {
    const { client } = await this.#ctx();
    if (!client.status) throw new AdapterError('NOT_CONFIGURED', STATUS_MESSAGES.notConfigured);
    try {
      const s = await client.status.inbox(args.inbox, signal ? { signal } : {});
      return {
        progress: { kind: 'inbox', id: s.id, status: s.status, answersWaiting: s.answers_waiting },
      };
    } catch (error) {
      if (notFound(error)) throw new AdapterError('NOT_FOUND', STATUS_MESSAGES.inboxNotFound);
      if (this.#actor() === 'connection' && error instanceof SessError && error.status === 401)
        throw new AdapterError('NOT_ALLOWED', STATUS_MESSAGES.refused);
      throw inboxRefusal(error, 'read') ?? unavailable(error);
    }
  }

  /** What a refused status check says. The answer is never read instead. */
  #statusRefused(record: HandleRecord, error: unknown): AdapterError {
    if (statusNotServed(error)) return new AdapterError('NOT_CONFIGURED', STATUS_MESSAGES.notServed);
    if (record.askId !== undefined && notFound(error))
      return new AdapterError('NOT_FOUND', STATUS_MESSAGES.groupNotFound);
    if (exchangeNotFound(error, ['sessions.retrieveStatus'])) return this.#exchangeNotReadable();
    if (this.#actor() === 'connection' && error instanceof SessError && error.status === 401)
      return new AdapterError('NOT_ALLOWED', STATUS_MESSAGES.refused);
    return unavailable(error);
  }

  /**
   * sess_response with `session_id`: one respondent's answer to the revision named, verified against
   * that revision's own question and receipt, and where their exchange stands. The Ask's status says
   * who its respondents are and which revision each answered: a Session it does not list is refused,
   * and one with no answer to give at that revision is not read. Nothing is saved.
   */
  async respondentAt(args: RespondentQueryArgs, signal?: AbortSignal): Promise<RespondentRevisionResult> {
    const { store, client } = await this.#ctx();
    const record = await this.#load(store, args.handle);
    if (record.askId === undefined)
      throw new AdapterError('INVALID_ARGUMENTS', STATUS_MESSAGES.respondentNeedsGroup);
    const checks = client.status;
    if (!checks) throw new AdapterError('NOT_CONFIGURED', STATUS_MESSAGES.notConfigured);
    const { sessionId, revision } = args;
    const options = signal ? { signal } : {};
    let ask;
    try {
      ask = await checks.ask(record.askId, options);
    } catch (error) {
      throw this.#statusRefused(record, error);
    }
    const listed = ask.sessions.find((s) => s.session_id === sessionId);
    if (!listed)
      throw new AdapterError(
        'NOT_FOUND',
        ask.counts.started > ask.sessions.length
          ? STATUS_MESSAGES.respondentNotListed
          : STATUS_MESSAGES.respondentUnknown,
      );
    const result = (
      state: RespondentRevisionResult['respondent']['state'],
      current: number,
      answered: number | null,
      answer: { response?: VerifiedResponseResult } & Partial<QuestionPart> = {},
    ): RespondentRevisionResult => ({
      respondent: {
        handle: record.handle,
        session_id: sessionId,
        revision,
        state,
        currentRevision: current,
        answeredRevision: answered,
        currentAnswered: state === 'purged' ? null : answered === current,
        ...answer,
      },
    });
    const { revision: current, answered_revision: answered } = listed;
    if (listed.status === 'purged') return result('purged', current, answered);
    if (revision > current) return result('not_published', current, answered);
    if (answered === null || answered < revision)
      return result(
        revision === current && listed.status === 'active' && listed.link_state !== 'expired'
          ? 'waiting'
          : 'unanswered',
        current,
        answered,
      );
    let session;
    try {
      session = (await client.sessions.retrieve(sessionId, options)).data;
    } catch (error) {
      const evidence = evidenceCode(error);
      if (evidence) throw new AdapterError(evidence, evidenceAnswerRefusal(evidence));
      if (exchangeNotFound(error, EXCHANGE_READS))
        throw new AdapterError('SESS_UNAVAILABLE', ANSWER_NOT_CHECKED_LINE, true);
      throw unavailable(error);
    }
    const responses = 'responses' in session ? session.responses : [];
    // Revisions and answers only ever add up, so a Session without what the check already saw is an
    // earlier one: it would hide the newer request or the latest answer. A later one is fine.
    if (session.revision < current || !responses.some((r) => r.revision === answered))
      throw new AdapterError('SESS_UNAVAILABLE', ANSWER_NOT_CHECKED_LINE, true);
    const accepted = responses.find((r) => r.revision === revision);
    if (!accepted) return result('unanswered', session.revision, responses.at(-1)!.revision);
    const surface = await this.#verifyRevision(
      record.askSurfaceDigest!,
      sessionId,
      accepted,
      revision,
      signal,
    );
    const response = respondentAnswer(sessionId, accepted);
    return result('answered', session.revision, responses.at(-1)!.revision, {
      response,
      ...this.#questionFrom(surface, sessionId, revision, {
        actionId: response.actionId,
        data: response.data,
      }),
    });
  }

  /** response: authorize, then read or perform one bounded wait for the exact revision; verify fully. */
  async response(args: ResponseArgs, signal?: AbortSignal): Promise<AdapterResult> {
    const { maxWaitMs, store, client } = await this.#ctx();
    const record = await this.#load(store, args.handle);
    if (record.askId !== undefined) return this.#readAsk(record, args.revision, signal);
    if (record.state === 'answered') return this.#releaseCached(record, args.revision, signal);
    if (record.state === 'completed') {
      if (args.revision !== record.revision) throw this.#revisionMismatch(record);
      return this.#completedRead(record, signal);
    }
    const settled = this.#settledWithoutAnswer(record, args.revision);
    if (settled) return settled;
    const sessionId = record.sessionId!;
    const waitMs = Math.min(args.waitMs ?? maxWaitMs, maxWaitMs);
    let found: { response: AcceptedResponse; etag: string; currentRevision: number } | undefined;
    try {
      if (waitMs === 0) {
        const current = await client.sessions.retrieve(sessionId, signal ? { signal } : {});
        const session = current.data;
        if (!('responses' in session)) return await this.#block(record, 'NOT_INTERACTIVE');
        const response = session.responses.find((r) => r.revision === args.revision);
        if (response) found = { response, etag: current.meta.etag, currentRevision: session.revision };
        else if (session.status === 'completed') return await this.#block(record, 'CLOSED_WITHOUT_RESPONSE');
        else if (session.revision > args.revision) return await this.#block(record, 'REVISION_SUPERSEDED');
        else {
          const key = `${record.handle}:${args.revision}`;
          const end = expiredAt(session, current.meta);
          if (end === 'final') {
            this.#unplacedSince.delete(key);
            return await this.#expire(record);
          }
          if (end === 'unplaced') {
            const now = observed(current.meta);
            const since = this.#unplacedSince.get(key);
            if (
              since !== undefined &&
              since.server === now.server &&
              now.at >= since.at + LINK_EXPIRY_GRACE_MS + since.resolutionMs
            ) {
              this.#unplacedSince.delete(key);
              return await this.#expire(record);
            }
            if (since === undefined || since.server !== now.server) this.#unplacedSince.set(key, now);
          } else this.#unplacedSince.delete(key);
          return await this.#transition(record, 'waiting');
        }
      } else {
        const result = await client.sessions.waitForResponse(sessionId, {
          revision: args.revision,
          timeoutMs: waitMs,
          ...(signal ? { signal } : {}),
        });
        found = {
          response: result.response,
          etag: result.meta.etag,
          currentRevision: result.session.revision,
        };
      }
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      if (error instanceof SessError && error.kind === 'wait_ended') {
        if (error.code === 'WAIT_TIMEOUT') return await this.#transition(record, 'needs_resume');
        if (error.code === LINK_EXPIRED) {
          // An SDK before link timing ends its wait at the deadline even when the link has only
          // lapsed. One read decides: a live or lapsed link is still open (waiting); otherwise
          // the link has expired.
          let session: object;
          try {
            session = (await client.sessions.retrieve(sessionId, signal ? { signal } : {})).data;
          } catch (readError) {
            if (exchangeNotFound(readError, EXCHANGE_READS)) throw this.#exchangeNotReadable();
            throw unavailable(readError);
          }
          const answered =
            'responses' in session &&
            (session as { responses: { revision: number }[] }).responses.some(
              (r) => r.revision === args.revision,
            );
          // An answer that landed meanwhile is released by the next call.
          if (answered || stillOpen(session)) return await this.#transition(record, 'waiting');
          return await this.#expire(record);
        }
        return await this.#block(record, error.code ?? 'WAIT_ENDED');
      }
      if (error instanceof SessError && error.kind === 'aborted') {
        // MCP cancellation ends only this local wait. The Session stays open for a later call.
        return await this.#transition(record, 'needs_resume');
      }
      // The read or a wait's polling: nothing is released and the record is left as it was.
      if (exchangeNotFound(error, EXCHANGE_READS)) throw this.#exchangeNotReadable();
      throw unavailable(error);
    }
    if (found.currentRevision !== args.revision) return await this.#block(record, 'UNEXPECTED_PROGRESS');
    let verified;
    try {
      verified = await client.receipts.verifyResponse(
        { sessionId, response: found.response },
        signal ? { signal } : {},
      );
    } catch (error) {
      const verification = classifyVerification(error);
      if (verification === 'transient') {
        // The trusted key set could not be loaded (for example a 5xx, timeout or refresh
        // cooldown). The answer was not judged: nothing is recorded and the state is unchanged,
        // so a later sess_response re-reads and fully verifies it.
        this.#options.diagnostics('verification_deferred', { code: sessCode(error) });
        throw new AdapterError('SESS_UNAVAILABLE', RECEIPT_CHECK_DEFERRED_LINE, true);
      }
      if (verification === 'configuration') {
        // No trusted workspace audience: an owner configuration problem, not a bad answer.
        // Nothing is recorded and the state is unchanged; the same answer verifies once configured.
        this.#options.diagnostics('verification_not_configured', { code: sessCode(error) });
        throw new AdapterError('NOT_CONFIGURED', ANSWER_NOT_CONFIGURED_LINE);
      }
      if (verification === 'newer') {
        // The receipt is newer than this package can check (a later Sess receipt type or revision
        // envelope). That is not a verification failure: the interaction is not blocked, no answer
        // data is released or recorded, and the state is unchanged, so the same handle releases the
        // answer once @sess.si/mcp is updated.
        this.#options.diagnostics('receipt_newer', { code: sessCode(error) });
        throw receiptNewer();
      }
      if (verification === 'genuine') {
        this.#options.diagnostics('verification_failed', { code: sessCode(error) });
        await this.#block(record, 'VERIFICATION_FAILED', false);
        throw new AdapterError('VERIFICATION_FAILED', ANSWER_RECEIPT_REFUSED_LINE);
      }
      if (error instanceof SessError && error.kind === 'aborted')
        return await this.#transition(record, 'needs_resume');
      // The receipt check's read of this exchange (its Session or the revision), not a verification
      // failure: nothing is recorded or released and the record is left as it was.
      if (exchangeNotFound(error, EXCHANGE_READS)) throw this.#exchangeNotReadable();
      throw unavailable(error);
    }
    const response = verified.response;
    if (
      response.event_id !== found.response.event_id ||
      response.revision !== args.revision ||
      verified.surface.revision !== args.revision ||
      verified.surface.id !== sessionId ||
      response.actor.assurance !== 'link_holder'
    ) {
      await this.#block(record, 'VERIFICATION_FAILED', false);
      throw new AdapterError(
        'VERIFICATION_FAILED',
        'The receipt-checked answer did not match the requested revision.',
      );
    }
    // Currentness: the verifier proves the retained historical event, not that it is still the current
    // step. An authenticated current-revision read after verification gates every release.
    const fresh = await this.#confirmCurrent(sessionId, args.revision, response.event_id, signal);
    if (fresh.kind === 'aborted') return await this.#transition(record, 'needs_resume');
    if (fresh.kind === 'progress') return await this.#block(record, fresh.reason);
    const data = answerData(JSON.parse(JSON.stringify(response.data))) as JsonObject;
    // The question (sess-mcp-tools/11): the revision whose `interaction` the SDK's receipt check just
    // verified against the receipt's surface hash, which is the answer's own (checked above). No
    // further request.
    const question = this.#questionFrom(verified.surface, sessionId, args.revision, {
      actionId: response.action_id,
      data,
    });
    return store.withLock(record.handle, async () => {
      const current = await this.#load(store, record.handle);
      // Same accepted event already saved by a concurrent call; this call made its own fresh read.
      if (
        current.state === 'answered' &&
        current.answer?.eventId === response.event_id &&
        current.revision === args.revision
      )
        return this.#answered(current, question);
      if (
        (current.state !== 'waiting' && current.state !== 'needs_resume') ||
        current.revision !== args.revision
      ) {
        // A stale observation never overwrites a concurrently changed record or releases data.
        this.#settledWithoutAnswer(current, args.revision);
        throw new AdapterError(
          'INVALID_STATE',
          'The exchange changed while waiting. Call sess_response again.',
        );
      }
      Object.assign(current, {
        state: 'answered',
        etag: fresh.etag,
        answer: { revision: args.revision, eventId: response.event_id, actionId: response.action_id, data },
        updatedAt: this.#now(),
      });
      await store.save(current);
      this.#options.diagnostics('answered', { revision: args.revision });
      return this.#answered(current, question);
    });
  }

  /** Returns a result for records whose state answers the read without contacting SESS. */
  #settled(record: HandleRecord, revision: number): AdapterResult | undefined {
    switch (record.state) {
      case 'create_intent':
      case 'create_unknown':
        throw new AdapterError(
          'CREATE_OUTCOME_UNKNOWN',
          'This exchange was never confirmed as created, and this server does not retry it.',
        );
      case 'blocked':
        if (record.blockedReason === LINK_EXPIRED) {
          if (revision !== record.revision) throw this.#revisionMismatch(record);
          return this.#result(record, 'expired');
        }
        throw new AdapterError('RECOVERY_BLOCKED', exchangeBlocked(record.blockedReason ?? 'unknown'));
      case 'completed':
        if (revision !== record.revision) throw this.#revisionMismatch(record);
        return this.#result(record, 'completed');
      case 'publish_pending':
      case 'complete_pending': {
        const operation = record.pending!.operation;
        throw new AdapterError(
          'MUTATION_PENDING',
          `A ${operation} for this exchange is pending: it is saved and not confirmed here. Only the same sess_${operation} call can settle it. This read returned no answer.`,
        );
      }
      case 'answered':
        // Unreachable by design: cached answers are released only by #releaseCached after a fresh
        // current-revision read. Fail closed rather than release cached data.
        throw new AdapterError(
          'INVALID_STATE',
          'The exchange changed while this call was running. Call sess_response again.',
        );
      case 'waiting':
      case 'needs_resume':
        if (revision !== record.revision) throw this.#revisionMismatch(record);
        return undefined;
    }
  }

  /**
   * Like #settled, but never releases a cached answer: answer data is released only by a call that
   * made its own post-verification current-revision read. Returns undefined only for waiting states.
   */
  #settledWithoutAnswer(record: HandleRecord, revision: number): AdapterResult | undefined {
    if (record.state === 'answered')
      throw new AdapterError(
        'INVALID_STATE',
        'The exchange changed while this call was running. Call sess_response again.',
      );
    return this.#settled(record, revision);
  }

  /**
   * Authenticated current-revision evidence for releasing an answer. Current only if the Session
   * is still at `revision` and retains exactly the verified event: `responded` there, or
   * `completed` at that same revision (a legitimate terminal state for the same answer).
   * A failed read changes nothing and is reported as unavailable; it never releases data.
   */
  async #confirmCurrent(
    sessionId: string,
    revision: number,
    eventId: string,
    signal?: AbortSignal,
  ): Promise<{ kind: 'current'; etag: string } | { kind: 'progress'; reason: string } | { kind: 'aborted' }> {
    const { client } = await this.#ctx();
    let current;
    try {
      current = await client.sessions.retrieve(sessionId, signal ? { signal } : {});
    } catch (error) {
      if (error instanceof SessError && error.kind === 'aborted') return { kind: 'aborted' };
      this.#options.diagnostics('currentness_read_failed', { code: sessCode(error) });
      if (exchangeNotFound(error, EXCHANGE_READS)) throw this.#exchangeNotReadable();
      throw unavailable(error);
    }
    const session = current.data;
    if (!('responses' in session)) return { kind: 'progress', reason: 'NOT_INTERACTIVE' };
    const retained = session.responses.some((r) => r.event_id === eventId && r.revision === revision);
    if (
      retained &&
      session.revision === revision &&
      (session.status === 'responded' || session.status === 'completed')
    )
      return { kind: 'current', etag: current.meta.etag };
    this.#options.diagnostics('answer_superseded', { revision, remoteRevision: session.revision });
    return { kind: 'progress', reason: 'UNEXPECTED_PROGRESS' };
  }

  /** Cached answered result: re-released only after a fresh current-revision read. */
  async #releaseCached(record: HandleRecord, revision: number, signal?: AbortSignal): Promise<AdapterResult> {
    const { store } = await this.#ctx();
    const answer = record.answer!;
    if (revision !== answer.revision) throw this.#revisionMismatch(record);
    const fresh = await this.#confirmCurrent(record.sessionId!, revision, answer.eventId, signal);
    if (fresh.kind === 'aborted')
      throw new AdapterError(
        'SESS_UNAVAILABLE',
        'The read was cancelled before the answer could be confirmed as current. Nothing changed; call sess_response again.',
        true,
      );
    if (fresh.kind === 'progress') return await this.#block(record, fresh.reason);
    // The question (sess-mcp-tools/11): the answer's own revision, read now and checked by revision
    // number and Session ID only (not against the receipt's hash); its failure is reported in the
    // result and never withholds the confirmed answer. A refusal because a receipt is restricted or
    // was deleted is no such failure: it withholds the answer too, and the saved copy is not used.
    const question = await this.#readQuestion(record.sessionId!, revision, answer, signal);
    if ('refused' in question)
      throw new AdapterError(question.refused, evidenceReadRefusal(question.refused));
    return store.withLock(record.handle, async () => {
      const current = await this.#load(store, record.handle);
      if (
        current.state !== 'answered' ||
        current.revision !== record.revision ||
        current.answer?.eventId !== answer.eventId
      ) {
        this.#settledWithoutAnswer(current, revision);
        throw new AdapterError(
          'INVALID_STATE',
          'The exchange changed while this call was running. Call sess_response again.',
        );
      }
      return this.#answered(current, question);
    });
  }

  /**
   * The link expired with no answer for this revision: an expected end, not an error. The record
   * is kept as blocked with reason LINK_EXPIRED (no new state on disk) and reported as `expired`.
   * Nothing is completed or written on Sess.
   */
  async #expire(record: HandleRecord): Promise<AdapterResult> {
    await this.#block(record, LINK_EXPIRED, false);
    this.#options.diagnostics('expired', { revision: record.revision });
    return this.#result(record, 'expired');
  }

  /** Sess answered a read of this connector's own exchange not found. Nothing local changes. */
  #exchangeNotReadable(): AdapterError {
    return new AdapterError('NOT_FOUND', EXCHANGE_NOT_READABLE_LINES[this.#actor()]);
  }

  #revisionMismatch(record: HandleRecord): AdapterError {
    return new AdapterError('REVISION_MISMATCH', `This exchange is at revision ${record.revision}.`);
  }

  async #transition(record: HandleRecord, state: 'waiting' | 'needs_resume'): Promise<AdapterResult> {
    const { store } = await this.#ctx();
    return store.withLock(record.handle, async () => {
      const current = await this.#load(store, record.handle);
      if (
        (current.state === 'waiting' || current.state === 'needs_resume') &&
        current.revision === record.revision
      ) {
        if (current.state !== state) {
          current.state = state;
          current.updatedAt = this.#now();
          await store.save(current);
        }
        return this.#result(current, state);
      }
      return (
        this.#settledWithoutAnswer(current, record.revision) ??
        this.#result(current, current.state as InteractionState)
      );
    });
  }

  /**
   * Compare-and-apply: blocks only if the record still has the state group and revision that the
   * caller observed. A stale observation (for example a wait that returned after another call
   * already advanced the record) never blocks newer work; it reports INVALID_STATE instead.
   */
  async #block(observed: HandleRecord, reason: string, raise = true): Promise<never> {
    const { store } = await this.#ctx();
    const safe = /^[A-Z_]{1,64}$/.test(reason) ? reason : 'UNEXPECTED';
    const group = (state: string) => (state === 'needs_resume' ? 'waiting' : state);
    const applied = await store.withLock(observed.handle, async () => {
      const current = await this.#load(store, observed.handle);
      if (current.state === 'blocked') return true;
      if (group(current.state) !== group(observed.state) || current.revision !== observed.revision)
        return false;
      current.state = 'blocked';
      current.blockedReason = safe;
      current.updatedAt = this.#now();
      await store.save(current);
      return true;
    });
    if (!applied) {
      this.#options.diagnostics('block_skipped_stale', { reason: safe });
      throw new AdapterError(
        'INVALID_STATE',
        'The exchange changed while this call was running. Call sess_response for the current revision.',
      );
    }
    this.#options.diagnostics('blocked', { reason: safe });
    if (!raise) return undefined as never;
    throw new AdapterError('RECOVERY_BLOCKED', exchangeBlocked(safe));
  }

  /** Shared publish/complete preparation: require the matching verified answer, persist the exact intent. */
  async #prepare(
    operation: 'publish' | 'complete',
    args: CompleteArgs,
    body?: JsonObject,
  ): Promise<
    | { record: HandleRecord; pending: PendingMutation; earlier: boolean }
    | { done: AdapterResult; completed?: HandleRecord }
  > {
    const { store } = await this.#ctx();
    return store.withLock(args.handle, async () => {
      const record = await this.#load(store, args.handle);
      if (record.askId !== undefined)
        throw new AdapterError(
          'INVALID_STATE',
          `This handle is an Ask: each respondent’s exchange completes on its own, so there is nothing to ${operation}. Read their answers with sess_response. Nothing was sent.` +
            (operation === 'complete'
              ? ' To close the whole group early, for good, call sess_complete with this handle and close_group: true, and nothing else.'
              : ''),
        );
      const pendingState = operation === 'publish' ? 'publish_pending' : 'complete_pending';
      if (record.state === pendingState) {
        const p = record.pending!;
        // The body is compared whether or not one is given: a pending complete with a result is
        // not reconciled by a call without one, nor the other way round.
        if (
          p.expectedRevision !== args.expectedRevision ||
          p.responseEventId !== args.responseEventId ||
          canonicalJson(p.body ?? null) !== canonicalJson(body ?? null)
        )
          throw new AdapterError(
            'PENDING_MUTATION_DIFFERS',
            `A ${operation} for this exchange is already pending with different arguments. Repeat the original call to reconcile it.`,
          );
        return { record, pending: p, earlier: true };
      }
      const used = record.processed.find((t) => t.eventId === args.responseEventId);
      if (used) {
        // Only an exact replay of the confirmed call is answered from the saved transition.
        const exact =
          used.operation === operation &&
          used.expectedRevision === args.expectedRevision &&
          used.bodyDigest === (body === undefined ? undefined : digest(body));
        if (!exact)
          throw new AdapterError(
            'PENDING_MUTATION_DIFFERS',
            'This answer was already used by a different publish or complete call. Nothing was sent.',
          );
        if (operation === 'complete' && record.state === 'completed')
          return { done: this.#result(record, 'completed'), completed: record };
        if (
          operation === 'publish' &&
          (record.state === 'waiting' || record.state === 'needs_resume') &&
          record.revision === args.expectedRevision + 1
        )
          return { done: this.#result(record, 'waiting') };
        throw new AdapterError(
          'RESPONSE_MISMATCH',
          'This answer was already used and the exchange has advanced since. Nothing was sent.',
        );
      }
      if (operation === 'complete' && record.state === 'completed')
        throw new AdapterError('RESPONSE_MISMATCH', 'This exchange was completed from a different answer.');
      if (record.state !== 'answered') {
        if (
          record.state === 'blocked' ||
          record.state === 'create_intent' ||
          record.state === 'create_unknown'
        )
          this.#settledWithoutAnswer(record, args.expectedRevision);
        throw new AdapterError(
          'INVALID_STATE',
          `This exchange has no receipt-checked, unused answer to ${operation} from. Call sess_response first.`,
        );
      }
      const answer = record.answer!;
      if (answer.revision !== args.expectedRevision || record.revision !== args.expectedRevision)
        throw this.#revisionMismatch(record);
      if (answer.eventId !== args.responseEventId)
        throw new AdapterError(
          'RESPONSE_MISMATCH',
          'response_event_id is not the receipt-checked answer for this revision.',
        );
      if (!record.etag)
        throw new AdapterError(
          'INVALID_STATE',
          'No current version is saved for this answer. Call sess_response again.',
        );
      const pending: PendingMutation = {
        operation,
        sessionId: record.sessionId!,
        ifMatch: record.etag,
        idempotencyKey: `sess-mcp:${randomUUID()}`,
        credentialGeneration: record.binding.credentialGeneration,
        expectedRevision: args.expectedRevision,
        responseEventId: args.responseEventId,
        ...(body !== undefined ? { body } : {}),
      };
      Object.assign(record, { state: pendingState, pending, updatedAt: this.#now() });
      // Persisted before dispatch: replay uses exactly these values, never a regenerated identity.
      await store.save(record);
      return { record, pending, earlier: false };
    });
  }

  async #mutationFailed(
    record: HandleRecord,
    operation: 'publish' | 'complete',
    error: unknown,
    /** The saved request was already pending when this call began. */
    earlier: boolean,
  ): Promise<never> {
    this.#options.diagnostics(`${operation}_failed`, { code: sessCode(error) });
    const code = safeCode(error);
    // A known refusal of this attempt, never an unknown outcome. While a receipt is restricted the
    // pending change is kept exactly as saved and nothing is blocked, so the same call can go through
    // once the restriction is lifted. After a deletion it never can: the exchange is blocked, which
    // keeps the saved request and sends nothing more.
    const evidence = evidenceCode(error, operation);
    if (evidence) {
      if (evidence === 'EVIDENCE_DELETED') await this.#block(record, evidence, false);
      // More than one attempt in this call: an earlier one of them had an uncertain outcome.
      const before = earlier || (error as SessError).attempts !== 1;
      throw new AdapterError(evidence, evidenceRefusal(evidence, operation, before));
    }
    // Sess's not found to this send, first or repeat. A refusal of this send does not show that no
    // other send of the same saved request landed (an earlier call whose outcome was not confirmed,
    // or an identical call running now with the same idempotency key). So nothing is written
    // locally: the pending change is kept exactly as saved, for that identical call to reconcile
    // later with the same identity, and nothing is blocked.
    if (changeNotFound(error, operation))
      throw new AdapterError('NOT_FOUND', EXCHANGE_CHANGE_UNCONFIRMED_LINES[this.#actor()]);
    // The SDK reports `rejected` only for a definitive coded 4xx from its rejection table with no
    // possible earlier write; such a saved request cannot succeed by replay. Everything else
    // (not_sent, unknown, 408/429/5xx, transport, timeout, abort) stays pending and retryable.
    // A not_sent failure from the SDK's own deterministic input/configuration checks (for example a
    // corrupt saved If-Match) can never succeed on identical replay either.
    if (error instanceof SessError && error.outcome === 'not_sent' && error.kind === 'configuration') {
      const reason = code ?? 'SDK_CONFIGURATION';
      await this.#block(record, reason, false);
      throw new AdapterError(
        'MUTATION_REJECTED',
        `The Sess client refused to send the saved ${operation} (${reason}). ${EXCHANGE_BLOCKED_LINE}`,
      );
    }
    if (error instanceof SessError && error.outcome === 'rejected') {
      const reason = code ?? `HTTP_${error.status ?? 'REJECTED'}`;
      await this.#block(record, reason, false);
      throw new AdapterError(
        'MUTATION_REJECTED',
        `Sess rejected the ${operation} (${reason}). ${EXCHANGE_BLOCKED_LINE}`,
      );
    }
    throw new AdapterError(
      'OUTCOME_UNKNOWN',
      `The ${operation} outcome is not confirmed. Repeat the same call to reconcile it with the saved request.`,
      true,
    );
  }

  /**
   * `signal` cancels only the reads added for the result (the answer and its question); the
   * completion itself, a write, is never cancelled by it.
   */
  async complete(args: CompleteArgs, signal?: AbortSignal): Promise<AdapterResult> {
    const { store, client } = await this.#ctx();
    const prepared = await this.#prepare(
      'complete',
      args,
      args.result !== undefined ? { result: args.result } : undefined,
    );
    // An exact repeat of a confirmed completion: the answer and its question are read again from
    // Sess (sess-mcp-tools/11), after the lock, exactly as sess_response reads a completed exchange.
    if ('done' in prepared)
      return prepared.completed ? this.#completedRead(prepared.completed, signal) : prepared.done;
    const { record, pending } = prepared;
    // The result sent with the completion, if any: Sess returns it on the completed Session, so a
    // completion is confirmed only when the Session carries exactly that result (or none, if none
    // was sent). A Session completed with another result was not completed by this call.
    const sent = pending.body?.result;
    const sameResult = (data: object) =>
      canonicalJson(('result' in data ? data.result : undefined) ?? null) === canonicalJson(sent ?? null);
    let confirmed = false;
    try {
      const result = await client.sessions.complete(pending.sessionId, {
        ifMatch: pending.ifMatch,
        idempotencyKey: pending.idempotencyKey,
        ...(sent !== undefined ? { result: sent as unknown as AgentResult } : {}),
      });
      confirmed =
        result.data.id === pending.sessionId &&
        result.data.status === 'completed' &&
        result.data.revision === pending.expectedRevision &&
        // Sess took this very request, and the SDK could not read the Session it returned.
        ('unreadable' in result.data || sameResult(result.data));
    } catch (error) {
      if (error instanceof SessError && error.code === 'SESSION_COMPLETED') {
        try {
          const current = await client.sessions.retrieve(pending.sessionId);
          // Already completed: confirmed only if completed at the expected revision, with the
          // result this call sends.
          confirmed =
            'status' in current.data &&
            current.data.status === 'completed' &&
            current.data.revision === pending.expectedRevision &&
            sameResult(current.data);
        } catch (readError) {
          // The read-back failed: the completion stays pending and the same call reconciles later,
          // except after a deletion, when no call can.
          this.#options.diagnostics('complete_readback_failed', { code: sessCode(readError) });
          if (exchangeNotFound(readError, EXCHANGE_READS))
            throw new AdapterError('NOT_FOUND', COMPLETION_NOT_READABLE_LINES[this.#actor()]);
          const evidence = evidenceCode(readError);
          if (evidence === 'EVIDENCE_DELETED') await this.#block(record, evidence, false);
          if (evidence) throw new AdapterError(evidence, evidenceReadBackRefusal(evidence));
          throw new AdapterError(
            'OUTCOME_UNKNOWN',
            'Sess reports the exchange completed, but it could not be read back to confirm. Repeat the same sess_complete call later.',
            true,
          );
        }
      } else {
        return this.#mutationFailed(record, 'complete', error, prepared.earlier);
      }
    }
    if (!confirmed) return this.#block(record, 'COMPLETE_NOT_CONFIRMED');
    const settled = await store.withLock(record.handle, async () => {
      const current = await this.#load(store, record.handle);
      if (current.state === 'completed') return { kind: 'concurrent' as const, record: current };
      if (current.state !== 'complete_pending')
        throw new AdapterError('INVALID_STATE', 'The exchange changed.');
      current.state = 'completed';
      current.processed = [
        ...current.processed,
        {
          eventId: pending.responseEventId,
          operation: 'complete',
          expectedRevision: pending.expectedRevision,
          // A complete with a result records its body's digest, so only the identical call is
          // answered from this transition; a complete without one records none, as before.
          ...(pending.body !== undefined ? { bodyDigest: digest(pending.body) } : {}),
        },
      ];
      // The answer this completion was confirmed from, kept in memory for this call's result only:
      // the saved record keeps no answer data once completed, as before.
      const answer = current.answer!;
      current.answer = { ...answer, data: {} };
      delete current.pending;
      delete current.humanUrl;
      current.updatedAt = this.#now();
      await store.save(current);
      this.#options.diagnostics('completed', { revision: current.revision });
      return { kind: 'confirmed' as const, record: current, answer };
    });
    // Completed by an identical call meanwhile: read back as a completed exchange.
    if (settled.kind === 'concurrent') return this.#completedRead(settled.record, signal);
    // The completion is confirmed: its result carries the answer it was confirmed from (released by
    // this connection's own verified, current read before the completion) and that answer's
    // question, read now at the answer's own revision and checked by revision number and Session ID
    // only (not against the receipt's hash). A failed read of the question is reported in the
    // result and never turns the confirmed completion into an error.
    const { record: done, answer } = settled;
    const data = answerData(answer.data) as JsonObject;
    const question = await this.#readQuestion(
      pending.sessionId,
      answer.revision,
      { actionId: answer.actionId, data },
      signal,
    );
    // Sess refused the question because a receipt is restricted or was deleted: the completion stays
    // confirmed, and neither the answer nor any part of it is in the result.
    if ('refused' in question) {
      const reason = EVIDENCE_REASON[question.refused];
      return this.#result(done, 'completed', {
        response_unavailable: reason,
        question: null,
        question_unavailable: reason,
      });
    }
    return this.#result(done, 'completed', {
      response: {
        eventId: answer.eventId,
        session_id: pending.sessionId,
        actionId: answer.actionId,
        data,
        verified: true,
        actorAssurance: 'link_holder',
      },
      ...question,
    });
  }

  /**
   * sess_complete with close_group: closes a group Ask early, by the handle this connection's own
   * store resolves to its Ask (a raw Ask ID is never taken). One `POST /v1/asks/{id}/close` with
   * this connection's credential: it reads no answer and seals nothing, so nothing is marked
   * received for billing and no receipt is made. Sess answers a repeated close with the same
   * outcome and writes nothing, so an uncertain outcome is settled by the identical call. The
   * record keeps the outcome as its state: `completed` (reported `closed`) once no more answers
   * can come.
   */
  async closeGroup(args: CloseGroupArgs): Promise<CloseGroupResult> {
    const { store, client } = await this.#ctx();
    const record = await this.#load(store, args.handle);
    if (record.askId === undefined) throw new AdapterError('INVALID_ARGUMENTS', CG.notGroup);
    const operations = client.respondents;
    if (!operations?.close) throw new AdapterError('NOT_CONFIGURED', CG.notConfigured);
    const askId = record.askId;
    let closed: Awaited<ReturnType<NonNullable<AskOperations['close']>>>;
    try {
      closed = await operations.close(askId);
    } catch (error) {
      throw this.#closeRefusal(error);
    }
    const data = closed.data;
    if (data.id !== askId || data.status !== 'closed' || data.closed_by === null) {
      // Sess answered without the group closed: not a confirmed close; the same call settles it.
      this.#options.diagnostics('group_close_unknown', { code: 'not_closed' });
      throw new AdapterError('OUTCOME_UNKNOWN', CG.unknown, true);
    }
    const closedBy = data.closed_by;
    // As for an Ask read: final once no one admitted can still answer. The owner's close ended
    // every unanswered page at once; past the deadline (on the runtime's clock, with the grace)
    // every page has ended. A group that filled its last place may still have people answering:
    // sess_response settles it.
    const deadline = instant(data.action_expires_at);
    const pastDeadline =
      deadline !== undefined && observed(closed.meta ?? {}).at >= deadline + LINK_EXPIRY_GRACE_MS;
    const final = closedBy === 'owner' || pastDeadline;
    if (final && record.state !== 'completed')
      await store.withLock(record.handle, async () => {
        const current = await this.#load(store, record.handle);
        if (current.state === 'completed') return;
        current.state = 'completed';
        delete current.humanUrl;
        current.updatedAt = this.#now();
        await store.save(current);
      });
    this.#options.diagnostics('group_closed', { closed_by: closedBy });
    return {
      ...this.#result(record, final ? 'closed' : 'waiting', {
        ask: { id: askId, max: data.max, status: 'closed', closedBy, counts: data.counts },
      }),
      note: closeGroupNote(closedBy, data.counts),
    };
  }

  /** The error for a close Sess refused or did not confirm; nothing is written locally. */
  #closeRefusal(error: unknown): AdapterError {
    const code = safeCode(error);
    const refused = (adapterCode: AdapterError['code'], message: string, retryable = false) => {
      this.#options.diagnostics('group_close_refused', { code: sessCode(error) });
      return new AdapterError(adapterCode, message, retryable);
    };
    // The SDK refused to send it: nothing left this connector.
    if (error instanceof SessError && error.outcome === 'not_sent') {
      this.#options.diagnostics('group_close_refused', { code: sessCode(error) });
      return unavailable(error);
    }
    if (error instanceof SessError && error.kind === 'api' && typeof error.status === 'number') {
      const status = error.status;
      // Not an Ask this connection may close (another connection's, an inbox's, an unknown one).
      // Permanent: the same call can never close it.
      if (status === 404) return refused('NOT_FOUND', CG.notFound);
      if (status === 401) return refused('NOT_ALLOWED', CG.accessEnded);
      if (status === 403 && code === 'WORKSPACE_SUSPENDED')
        return refused('WORKSPACE_SUSPENDED', CG.suspended);
      if (status === 403) return refused('NOT_ALLOWED', CG.notAllowed);
      if (status === 429) return refused('RATE_LIMITED', CG.rateLimited, true);
      if (status >= 400 && status < 500 && status !== 408)
        return refused('MUTATION_REJECTED', CG.refused(code));
    }
    // A network failure, a timeout, a 408 or 5xx, or a reply this client cannot read: the close
    // may have happened. Sess answers the identical close again with the same outcome.
    this.#options.diagnostics('group_close_unknown', { code: sessCode(error) });
    return new AdapterError('OUTCOME_UNKNOWN', CG.unknown, true);
  }

  async publish(args: PublishArgs): Promise<AdapterResult> {
    const { store, client } = await this.#ctx();
    const body = { interaction: args.interaction };
    const prepared = await this.#prepare('publish', args, body);
    if ('done' in prepared) return prepared.done;
    const { record, pending } = prepared;
    const nextRevision = pending.expectedRevision + 1;
    let result;
    try {
      result = await client.sessions.publish(
        pending.sessionId,
        pending.body as unknown as PublishSessionRequest,
        {
          ifMatch: pending.ifMatch,
          idempotencyKey: pending.idempotencyKey,
        },
      );
    } catch (error) {
      return this.#mutationFailed(record, 'publish', error, prepared.earlier);
    }
    if (result.data.id !== pending.sessionId || result.data.revision !== nextRevision)
      return this.#block(record, 'PUBLISH_NOT_CONFIRMED');
    return store.withLock(record.handle, async () => {
      const current = await this.#load(store, record.handle);
      if (current.state !== 'publish_pending') {
        if (current.state === 'waiting' && current.revision === nextRevision)
          return this.#result(current, 'waiting');
        throw new AdapterError('INVALID_STATE', 'The exchange changed.');
      }
      current.state = 'waiting';
      current.revision = nextRevision;
      current.etag = result.meta.etag;
      current.processed = [
        ...current.processed,
        {
          eventId: pending.responseEventId,
          operation: 'publish',
          expectedRevision: pending.expectedRevision,
          bodyDigest: digest(pending.body!),
        },
      ];
      delete current.answer;
      delete current.pending;
      current.updatedAt = this.#now();
      await store.save(current);
      this.#options.diagnostics('published', { revision: nextRevision });
      return this.#result(current, 'waiting');
    });
  }
}
