import type { components, operations } from './generated/openapi.js';
import type { RevisionEnvelope } from './receipts/envelope.js';
import type { LinkRunState } from './links.js';

/** Unmodified types generated from the reviewed public HTTP contract. */
export type { components, paths, operations } from './generated/openapi.js';
export type {
  EnvelopeAgentTarget,
  EnvelopeTitles,
  RevisionEnvelope,
  RevisionEnvelopeCompact,
  RevisionEnvelopeFull,
} from './receipts/envelope.js';
type Schemas = components['schemas'];
export type RawCreateSessionRequest = Schemas['CreateSessionRequest'];
export type RawPublishSessionRequest = Schemas['PatchSessionRequest'];
export type CreateSessionResponse = Schemas['CreateSessionResponse'];
export type DisplaySession = Schemas['SessionResponse'];
/**
 * Receipt v2 (receipt-v2 §2): `revision_envelope` is written by hand beside the generated
 * contract types. It is present beside a receipt v2 and absent beside a receipt v1.
 */
interface RevisionEnvelopeMember {
  /**
   * The revision envelope the receipt v2 commits to (`surface.revision_hash`): when the revision
   * was published, the responsible API key's ID, the registered address or Ask the Session came
   * from, and the titles its owner chose (`sess_revision: 2`). `receipts.verifyResponse` verifies
   * the receipt with it. Absent beside a receipt v1. Read it only from a verified result.
   */
  revision_envelope?: RevisionEnvelope;
}
/** Written by hand beside the generated contract types, as above. */
interface AcceptedThroughMember {
  /** The route the answer was accepted through: a route, not who answered; absent where Sess recorded none. */
  accepted_through?: 'form' | 'json';
}
type GeneratedInteractiveSession = Schemas['InteractiveSessionResponse'];
type GeneratedSessionEvents = Schemas['SessionEventsResponse'];
export type AcceptedResponse = GeneratedInteractiveSession['responses'][number] &
  RevisionEnvelopeMember &
  AcceptedThroughMember;
/**
 * A component of a stored page whose type this SDK does not know, exactly as Sess sent it. Tell it
 * from the others with `isUnknownComponent`; update `@sess.si/sdk` to read it.
 */
export interface UnknownComponent {
  type: string & { readonly notKnownToThisSdk: true };
}
/** A stored page as it is read back: a component of a type this SDK does not know is carried as sent. */
type StoredPage<I extends { source: { components: readonly unknown[] } }> = Omit<I, 'source'> & {
  source: Omit<I['source'], 'components'> & {
    components: (I['source']['components'][number] | UnknownComponent)[];
  };
};
export type InteractiveSession = Omit<GeneratedInteractiveSession, 'responses' | 'interaction'> & {
  interaction: StoredPage<GeneratedInteractiveSession['interaction']>;
  responses: AcceptedResponse[];
};
export type Session = DisplaySession | InteractiveSession;
/**
 * A publish or completion that took effect, whose returned Session this SDK could not read in full:
 * what the write left, and nothing it did not understand. Do not write again. Tell it from a whole
 * Session with `isInteractiveSession`; update `@sess.si/sdk`, then read the Session.
 */
export interface WrittenSession {
  id: string;
  revision: number;
  status: 'active' | 'completed';
  unreadable: true;
}
export type DisplaySurfaceRevision = Schemas['SessionResponse'];
type GeneratedInteractiveSurface = Schemas['InteractiveSurfaceResponse'];
export type InteractiveSurfaceRevision = Omit<GeneratedInteractiveSurface, 'interaction'> & {
  interaction: StoredPage<GeneratedInteractiveSurface['interaction']>;
};
export type SurfaceRevision = DisplaySurfaceRevision | InteractiveSurfaceRevision;
/**
 * One Event of `GET /v1/sessions/{id}/events`; `revision_envelope` and `accepted_through` on
 * `response.accepted` only.
 */
export type SessionEvent = GeneratedSessionEvents['events'][number] &
  RevisionEnvelopeMember &
  AcceptedThroughMember;
/**
 * The Session's closing receipt (`closing` on `GET /v1/sessions/{id}/events`): beside the Events,
 * never one of them and never a round's `receipt`. Present only once the Session has ended with at
 * least one accepted answer and the Events carry exactly the rounds it signs. Verify it with
 * `receipts.verifyClosing()` or `verifyClosingReceipt`, never as a receipt for one answer.
 */
export type SessionClosing = Schemas['SessionClosing'];
export type SessionEvents = Omit<GeneratedSessionEvents, 'events' | 'closing'> & {
  events: SessionEvent[];
  closing?: SessionClosing;
};
/**
 * The Sess link's timing when it was read, never permission to answer: `live` is before its
 * deadline; `lapsed` is past it but the person can still ask for more time; `expired` will never
 * take an answer. A completed Session's link, or one whose current revision is already answered, can
 * still be `live`: `status` says whether an answer is waited for.
 */
export type LinkState = InteractiveSession['link_state'];
/**
 * One accepted extension of the Sess link: on Session reads (`extensions`) and on the Session log
 * (`link_extensions`). It carries deadlines only, never an answer value.
 */
export type LinkExtension = InteractiveSession['extensions'][number];
export type Deliveries = Schemas['DeliveriesResponse'];
export type WebhookRegisterRequest = Schemas['WebhookRegisterRequest'];
export type WebhookRegisterResponse = Schemas['WebhookRegisterResponse'];
export type WebhookResponse = Schemas['WebhookResponse'];
export type WebhookRotateResponse = Schemas['WebhookRotateResponse'];
export type WebhookVerifyResponse = Schemas['WebhookVerifyResponse'];
export type RedeliverResponse = Schemas['RedeliverResponse'];
/**
 * One accepted answer's decision bundle, as `sessions.exportDecisionBundle()` returns it: the body
 * Sess sent, unchanged (the generated `exportDecisionBundle` 200 response). Its shape and version
 * are checked when it is read; its signature, content and context are not until you check it with
 * `verifyDecisionBundle` from `@sess.si/sdk/receipts`.
 */
export type ExportedDecisionBundle =
  operations['exportDecisionBundle']['responses'][200]['content']['application/json'];
export type WebhookDelivery = Schemas['WebhookDelivery'] & AcceptedThroughMember;
export type WebhookVerification = Schemas['WebhookVerification'];
export type DisplayInteraction = DisplaySession['interaction'];
export type Action = InteractiveSession['interaction']['actions'][number];

type SchemaDocumentation = { title?: string; description?: string };
/** The documented restricted field-schema subset; the runtime validates it. */
export type FieldSchema = SchemaDocumentation &
  (
    | { type: 'string'; minLength?: number; maxLength?: number; enum?: string[] }
    | {
        type: 'number' | 'integer';
        minimum?: number;
        maximum?: number;
        exclusiveMinimum?: number;
        exclusiveMaximum?: number;
      }
    | { type: 'boolean' }
    | {
        type: 'array';
        items: { type: 'string'; enum: string[] };
        minItems?: number;
        maxItems?: number;
        uniqueItems?: true;
      }
  );
type WireComponent = Schemas['SurfaceComponent'];
type Component<T extends WireComponent['type']> = Extract<WireComponent, { type: T }>;
/** The role of a totals line: how Sess checks the arithmetic, never a colour. */
export type ItemTotalRole =
  | 'subtotal'
  | 'tax'
  | 'discount'
  | 'shipping'
  | 'fee'
  | 'tip'
  | 'paid'
  | 'due'
  | 'adjustment'
  | 'total'
  | 'other';
/**
 * Line items with amounts and totals (Commerce): the runtime's `items` component, as sent. Amounts
 * are whole numbers in the currency's minor unit (cents for USD, yen for JPY, fils for BHD), one
 * ISO 4217 currency per component; Sess never rounds, converts or computes them, and checks a
 * stated subtotal, total and amount due exactly. Build one with `items()` or a Commerce builder.
 */
export interface ItemsComponent {
  type: 'items';
  /** Optional caption: what the list is, a few words; at most 200. Example: `Invoice 2041` */
  label?: string;
  /** ISO 4217 code with known minor units, such as `CAD`, `JPY` or `BHD`. */
  currency: string;
  /** The person may choose rows: one (radios) or many (checkboxes). Needs `name`. */
  select?: 'one' | 'many';
  /** The person may change the quantity of rows that carry one. Needs `name` and a `request_change` action. */
  editable?: ['quantity'];
  /** The answer's name, `^[a-z][a-z0-9_]{0,55}$`, with `select` or `editable` only. */
  name?: string;
  /** 1–100 rows, in order. */
  rows: {
    /** What one line is: at most 30. Example: `Design retainer, October` */
    name: string;
    /** Optional line under the name: a reference or a note; at most 160. Example: `Ships in 3 weeks` */
    detail?: string;
    /**
     * A quantity, an integer 0–1,000,000: stated (shown, never changed), or with `editable` changed
     * by the person within `min` and `max` (those two only with `editable`).
     */
    quantity?: { value: number; unit?: string; min?: number; max?: number };
    /**
     * The price of one, in minor units, |price| ≤ 10^15; only with `quantity`. The quantity times
     * the price must equal `amount`. Shown under the name: `3 boxes × $4.99`.
     */
    price?: number;
    /** Minor units, |amount| ≤ 10^15, or null for a line with no amount. */
    amount: number | null;
  }[];
  /** Up to 8 totals lines, in order, as stated. A label: a word or two; at most 40. */
  totals?: { label: string; amount: number; role: ItemTotalRole; included?: boolean }[];
}
/**
 * One piece of an interactive Surface, shown in order. Lengths are Unicode code points; Sess
 * never truncates: a value over its limit is a 400 INVALID_SCHEMA whose `field`, `limit` and
 * `length` (on `SessError`) name the value and the most it may have.
 */
export type SurfaceComponent =
  | (Component<'heading'> & {
      /** A section heading: a few words; at most 40. Example: `Order details` */
      text: string;
    })
  | (Component<'text'> & {
      /**
       * A paragraph of plain text (never markup): what the person needs to know; at most 4000.
       * Example: `The refund goes back to the card used for the order.`
       */
      text: string;
    })
  | (Component<'record'> & {
      /** Optional caption above the record: a few words; at most 200. Example: `Order 1042` */
      label?: string;
      /**
       * Rows shown verbatim, 1–50. A row's name: a word or two; at most 24 (example `Amount`).
       * A row's value: a string of at most 200, or a number, boolean or null (example `$120.00`).
       */
      fields: { [key: string]: string | number | boolean | null };
    })
  | (Omit<Component<'field'>, 'schema'> & {
      /** What the field asks for: short, a few words; at most 40. Example: `Refund amount` */
      label: string;
      /**
       * Optional help under the label: one hint; at most 120.
       * Example: `Leave it as is to refund the full amount.`
       */
      description?: string;
      /** The words shown for one choice: short; at most 30. Example: `Next Monday` */
      option_labels?: { [key: string]: string };
      /**
       * A rating: with it the schema must be exactly `{ type: 'integer', minimum: 1, maximum: N }`,
       * N from 2 to 10 (stars up to 5, numbered choices above; the answer is the integer).
       * `low` and `high` are optional words at the two ends: a word or two; at most 24 each.
       */
      rating?: { low?: string; high?: string };
      schema: FieldSchema;
    })
  | ItemsComponent
  /**
   * A card Sess fills from answers it accepted: one, by its `event_id`, or every respondent of a
   * group link, by its `ask_id`. Read back, it names their receipts instead (`InteractiveSession`).
   */
  | Component<'answers'>;
type DocumentedAction = RawPublishSessionRequest['interaction']['actions'][number] & {
  /** A button: a verb, 1–3 words; at most 16. Examples: `Approve`, `Send refund` */
  label: string;
};
/**
 * An interactive Surface: a title, plain-text components and typed fields, and 1–5 actions.
 * Limits in Unicode code points: title 60, description 200, heading 40, text 4000, record
 * caption 200, row name 24, row string value 200, field label 40, field help 120, option label
 * 30, button 16; at most 5 actions.
 */
export type InteractiveInteraction = Omit<RawPublishSessionRequest['interaction'], 'source' | 'actions'> & {
  /**
   * The page's heading: a question or a task, about 40 characters; at most 60.
   * Examples: `Approve the refund?`, `Pick a delivery date`
   */
  title: string;
  /**
   * Optional context under the title: what the person decides and why, in one or two plain
   * sentences; at most 200. Example: `The customer was charged twice for order 1042.`
   */
  description?: string;
  /**
   * Advanced: one BCP 47 locale for formatting this page's amounts (default: the page's language,
   * `en`). It does not translate the page. Example: `en-CA`
   */
  locale?: string;
  source: { kind: 'sess_surface'; components: SurfaceComponent[] };
  /** The buttons, 1–5. A button: a verb, 1–3 words; at most 16. */
  actions: DocumentedAction[];
};
export type CreateSessionRequest = {
  interaction: DisplayInteraction | InteractiveInteraction;
  /**
   * Advanced: how long the human link stays open, in whole seconds from creation: from 30 up to
   * the plan's link lifetime (the runtime checks the ceiling). Absent: the plan's lifetime. The
   * create response's `action_expires_at` is the link's deadline. On an interactive link of 20
   * hours or less the person may move it forward, up to the horizon a Session read reports
   * (`action_expires_horizon`, `link_state`); nothing else moves it.
   */
  expires_in?: number;
};
export type PublishSessionRequest = { interaction: InteractiveInteraction };

// The Ask: one link that many people can answer, each on their own page.
// Hand-written from the Sess contract until the reviewed contract
// snapshot carries `/v1/asks`; then these become aliases of the generated schemas.

/** `POST /v1/asks`: round one as an interactive create takes it, plus the respondents. */
export interface CreateAskRequest {
  interaction: InteractiveInteraction;
  respondents: {
    /**
     * The maximum number of exchanges that can start: at least 2, at most the plan's active-Session
     * limit (Free 25, Starter 50, Pro 100; a trial Ask 2). Exact: it is checked at each start.
     */
    max: number;
    /**
     * Advanced: one required "Your name" text field, named `name`, before the first field. A
     * respondent's name is at most 40 characters. Default false.
     */
    name?: boolean;
  };
  /** Advanced: the one deadline, whole seconds from creation, 30 up to the plan's link lifetime. Absent: that lifetime. */
  expires_in?: number;
  /** Advanced: each respondent's link life from their Start, at least 30 seconds, clamped to what remains. Absent: what remains of the Ask. */
  respondent_expires_in?: number;
  /** Advanced: default true, a respondent's Session completes when its answer is accepted. */
  auto_complete?: boolean;
}
export interface CreateAskResponse {
  id: string;
  revision: number;
  /**
   * The one link for everyone who answers. Returned once. Anyone who holds it can answer. A raw link
   * in diagnostic logs lets whoever can read those logs answer too.
   */
  human_url: string;
  /** The Ask's deadline (ISO 8601): from it no one new may start. */
  action_expires_at: string;
  max: number;
}
/** Derived at read time: Starts admitted, respondents answered and completed, Starts refused by reason. */
export interface AskCounts {
  started: number;
  answered: number;
  completed: number;
  refused: {
    full: number;
    closed: number;
    deadline: number;
    minimum_time: number;
    burst: number;
    paused: number;
    network: number;
  };
}
/** One respondent as `GET /v1/asks/{id}` lists it: an ordinary Session, or its tombstone once purged. */
export interface AskRespondentRecord {
  id: string;
  status: 'active' | 'responded' | 'completed' | 'purged';
  revision: number;
  started_at: string;
  completed_at: string | null;
  /** Every accepted answer, in order (none for a tombstone). */
  responses: AcceptedResponse[];
}
/** `POST /v1/asks/{id}/close`: the Ask after the close (no answers). */
export interface AskCloseResponse {
  id: string;
  status: 'open' | 'closed';
  /** Which closed it: `max` (the last place was started), `owner` (you) or `deadline`. Null while open. */
  closed_by: 'max' | 'owner' | 'deadline' | null;
  closed_at: string | null;
  max: number;
  action_expires_at: string;
  auto_complete: boolean;
  counts: AskCounts;
}
/** `GET /v1/asks/{id}`: one page of respondents in Start order. */
export interface AskResponse extends AskCloseResponse {
  sessions: AskRespondentRecord[];
  /** Pass as `cursor` to read the next page; null on the last page. */
  next_cursor: string | null;
}

// Status checks: how far the work is, with no answer, receipt or link in them. Hand-written from the
// Sess contract (AskStatusResponse, SessionStatusResponse, InvocationStatusResponse) until the
// reviewed contract snapshot carries the three status routes.

/** One respondent in an Ask's status. A respondent is one start, not one person. */
export interface AskRespondentStatus {
  session_id: string;
  /** `purged` once their content was deleted after its retention. */
  status: 'active' | 'responded' | 'completed' | 'purged';
  /** Their Session's current revision. */
  revision: number;
  /**
   * The latest revision with an accepted answer; null when none has one, and for a purged
   * respondent. Below `revision`, a newer request has no answer yet: this answer is not to it.
   */
  answered_revision: number | null;
  link_state: LinkState;
}
/**
 * `GET /v1/asks/{id}/status`: an Ask and all its respondents (no pages), without any answer. Its
 * `status` `closed` means no one new can start; respondents who already started may still answer.
 */
export interface AskStatus extends AskCloseResponse {
  /**
   * In the order they started. A respondent with a restricted receipt is left out here and still
   * counted, so `counts.started` can be more than this list.
   */
  sessions: AskRespondentStatus[];
}
/** `GET /v1/sessions/{id}/status`: a Session's progress, without any answer. */
export interface SessionStatus {
  id: string;
  status: 'active' | 'responded' | 'completed';
  revision: number;
  /** The latest revision with an accepted answer. Below `revision`: the current one has none yet. */
  answered_revision: number | null;
  link_state: LinkState;
}
/** `GET /v1/invocations/{id}/status`: a run's progress, without its result. */
export interface InvocationStatus {
  id: string;
  /**
   * Until it is `completed`, `failed`, `cancelled` or `expired`, the run has not ended. `dispatched`
   * is about the agent: it does not say whether a participant has answered.
   */
  status: Invocation['status'];
  /**
   * Whether `retrieve` would return a result now. False on a completed run does not mean it never
   * gave one: a restricted result reads as false.
   */
  has_result: boolean;
  /**
   * Only for a run started at an agent's address (`startLink`): where its exchange stands, as
   * `readLinkRun` says it, without the link. `ready` means that the exchange can be read, never that
   * an answer is still due: it stays `ready` once answered.
   */
  exchange?: {
    state: LinkRunState;
    /** Exactly while `ready`: that exchange's current revision. */
    surface_revision?: number;
  };
}

// The inbox: a permanent address that asks one question and collects
// answers. Aliases of the reviewed contract's schemas.

/** `POST /v1/inboxes`: the inbox's public name and its one immutable question. */
export type CreateInboxRequest = Schemas['InboxCreateRequest'];
/** One inbox: its address, its question (null once removed after retirement), status and limits. */
export type Inbox = Schemas['InboxResponse'];
/** `GET /v1/inboxes`: one page of this workspace's inboxes. */
export type InboxList = Schemas['InboxListResponse'];
/** `GET /v1/inboxes/{id}/submissions`: one page of the answers sent to it, not yet verified. */
export type InboxAnswers = Schemas['InboxSubmissionsResponse'];
/** One answer of a page: its Session, its times and the accepted answer (null once purged). */
export type InboxAnswer = InboxAnswers['submissions'][number];
/** `POST /v1/inboxes/{id}/acknowledgments`: the answers marked read, and the IDs not held. */
export type InboxAckResponse = Schemas['InboxAckResponse'];
/** `GET /v1/inboxes/{id}/status`: whether an answer waits. */
export interface InboxStatus {
  id: string;
  /** A `paused` or `retired` inbox admits no one, and may still have an answer waiting. */
  status: 'active' | 'paused' | 'retired';
  /**
   * Whether at least one answer Sess can give you now is not yet marked read (`ack`). Someone who
   * started without answering, a restricted answer and a deleted one do not count.
   */
  answers_waiting: boolean;
}
/** `GET /v1/address-names`: for each name asked, in order, free or not free with Sess's reason. */
export type AddressNames = Schemas['AddressNamesResponse'];

// Agents (Agent Targets) and their runs (Invocations): aliases of the reviewed contract's schemas.

/** `POST /v1/targets`: an agent's endpoint, capability, grant policy and budget. */
export type TargetRegisterRequest = Schemas['TargetRegisterRequest'];
/** `PATCH /v1/targets/{id}`: the settings to change; what is left out stays as it is. */
export type TargetUpdateRequest = Schemas['TargetUpdateRequest'];
/** `PATCH /v1/targets/{id}/sharing`: the card's name, title, texts, and whether it is shared. */
export type TargetSharingRequest = Schemas['TargetSharingRequest'];
/** One registered agent: its settings, verification, counts and sharing. */
export type Target = Schemas['TargetResponse'];
/** `GET /v1/targets`: this workspace's agents. */
export type TargetList = Schemas['TargetListResponse'];
/** A start grant as Sess describes it: its agent, version, audience and expiry, never its secret. */
export type StartGrant = Schemas['GrantIssueResponse']['grant'];
/** One run of an agent: its status and, once it completed, its result. */
export type Invocation = Schemas['InvocationResponse'];

export interface ResponseMeta {
  status: number;
  requestId?: string;
  etag?: string;
  /** Authenticated resource workspace, when supplied by the runtime. */
  workspaceId?: string;
  attempts: number;
  idempotencyKey?: string;
  /**
   * The response's HTTP `Date` in milliseconds since the epoch (whole seconds), when the runtime
   * sent one: the runtime clock at or before the response. Used to observe link expiry.
   */
  serverDate?: number;
  /**
   * `readLink` of an inbox's address only: the held address Sess read it by, as the origin-relative
   * path its `Content-Location` names (`/a/` and the stored lower-case spelling, hyphens kept), of
   * the same case/hyphen family as the address read. Representation metadata: never followed, and
   * never permission for anything. Absent for a private link or an Ask's link.
   */
  heldAddressPath?: string;
  /**
   * With `{ withMeta: true }` on a single-inbox operation (create, retrieve, share, pause, retire),
   * when Sess sent it: how Sess's resolver holds this inbox's address (`Sess-Inbox-Resolution`).
   */
  inboxResolution?: InboxResolution;
}
/**
 * How Sess's resolver holds one inbox's address, checked against the inbox returned with
 * it. Digests are of address paths, compared without letter case; none names another holder.
 */
export interface InboxResolution {
  readonly version: 1;
  /** This inbox's held address path: `/a/` and its stored name. */
  readonly held: string;
  /** The digest of its case/hyphen family (the held name without hyphens). */
  readonly family: string;
  /** The digests of the other held spellings of that family, retired holders included. */
  readonly otherExact: readonly string[];
  /** Whether a spelling of the family that no exact holder has opens this inbox. */
  readonly fallback: boolean;
}
export interface ApiResult<T> {
  data: T;
  meta: ResponseMeta;
}
export interface VersionedResult<T> extends ApiResult<T> {
  meta: ResponseMeta & { etag: string };
}
export interface RequestEvent {
  operation: string;
  status?: number;
  code?: string;
  durationMs: number;
  attempt: number;
  requestId?: string;
}
export interface RequestOptions {
  signal?: AbortSignal;
  /** Deadline per attempt, including its response body. */
  timeoutMs?: number;
  /** Total logical-operation deadline, including credential resolution and retry delays. */
  operationTimeoutMs?: number;
  maxRetries?: number;
  maxResponseBytes?: number;
}
export interface MutationOptions extends RequestOptions {
  ifMatch: string;
  /** Persist with the original body/If-Match. Primitive string matching ^[A-Za-z0-9_.:-]{1,128}$. */
  idempotencyKey?: string;
}
/** The body of `POST /v1/sessions/{id}/complete`: none, or one `result`. */
export type CompleteSessionRequest = Schemas['CompleteSessionRequest'];
/**
 * The agent's one short result, given when it completes a Session: a `title`, and optionally a
 * `text`, up to 8 `rows`, or both. Plain text. Sess shows it to the person on the finished page and
 * does not check it; no receipt holds it. Read it back as `result` on the completed Session and on
 * its `session.completed` Event.
 */
export type AgentResult = NonNullable<CompleteSessionRequest['result']>;
export interface CompleteOptions extends MutationOptions {
  /**
   * Optional: the agent's result, sent as the completion's body and part of its replay identity:
   * replay an uncertain completion with the same result. Without it the completion sends no body,
   * as before. Sess checks it: a value over its limit is a 400 `INVALID_SCHEMA` naming the field,
   * its limit and its length, and nothing is completed.
   */
  result?: AgentResult;
}
export interface WaitOptions extends Omit<RequestOptions, 'timeoutMs'> {
  revision: number;
  /** Total human wait, default ten minutes. */
  timeoutMs?: number;
  intervalMs?: number;
  /** Each poll inherits the client's logical-operation budget unless overridden, bounded by the remaining human wait. */
  operationTimeoutMs?: number;
}
export interface WaitResult {
  session: InteractiveSession;
  response: AcceptedResponse;
  /** The ETag is for this current snapshot, even when response is historical. */
  meta: ResponseMeta & { etag: string };
}
export interface SessOptions {
  apiKey: string | undefined | (() => string | Promise<string>);
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  operationTimeoutMs?: number;
  maxRetries?: number;
  maxResponseBytes?: number;
  receiptIssuer?: string;
  expectedWorkspaceId?: string;
  allowInsecureLocalhost?: boolean;
  onRequestEvent?: (event: Readonly<RequestEvent>) => void;
  /**
   * Product tokens of a client built on this SDK, sent before the SDK's own in the User-Agent
   * header: `'my-app/1.2.0'` sends `my-app/1.2.0 sess-sdk/<version> node/<version>`. One or more
   * `name` or `name/version` tokens separated by single spaces, at most 256 characters.
   */
  userAgent?: string;
}

/** Narrow a retrieved display/interactive Session without asserting business data. */
export function isInteractiveSession(session: Session | WrittenSession): session is InteractiveSession {
  return 'status' in session && 'interaction' in session && session.interaction.mode === 'interactive';
}

/** Whether a component of a page read back is of a type this SDK does not know. */
export function isUnknownComponent(component: { type: string }): component is UnknownComponent {
  return !['heading', 'text', 'record', 'field', 'items', 'answers'].includes(component.type);
}
/** Narrow immutable content before accessing interactive-only schema or actions. */
export function isInteractiveSurface(surface: SurfaceRevision): surface is InteractiveSurfaceRevision {
  return 'response_schema' in surface && surface.interaction.mode === 'interactive';
}
