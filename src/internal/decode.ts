import { SessError } from '../errors.js';
import { parseFullRevisionEnvelope } from '../receipts/envelope.js';
import type {
  AcceptedResponse,
  AddressNames,
  AgentResult,
  Inbox,
  InboxAckResponse,
  InboxAnswers,
  InboxList,
  InboxStatus,
  AskCloseResponse,
  AskRespondentStatus,
  AskResponse,
  AskStatus,
  CreateAskResponse,
  CreateSessionResponse,
  Deliveries,
  InteractiveSession,
  Session,
  SessionEvents,
  SurfaceRevision,
  WebhookRegisterResponse,
  WebhookResponse,
  WebhookRotateResponse,
  WebhookVerifyResponse,
  RedeliverResponse,
  ExportedDecisionBundle,
  Invocation,
  InvocationStatus,
  SessionStatus,
  StartGrant,
  Target,
  TargetList,
  WrittenSession,
} from '../types.js';
import type { LinkRunState } from '../links.js';

export const ulid = '[0-9A-HJKMNP-TV-Z]{26}';
export const sessionPattern = new RegExp(`^ses_${ulid}$`);
const eventPattern = new RegExp(`^evt_${ulid}$`);
const actionPattern = /^[a-z][a-z0-9_]{0,31}$/;
const receiptPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export function protocol(): never {
  throw new SessError('protocol', 'The response does not match the Sess API this SDK supports.', {
    code: 'INVALID_RESPONSE',
  });
}
export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) protocol();
  return value as Record<string, unknown>;
}
export function string(value: unknown, pattern?: RegExp, max = 4096): string {
  // The wire contract uses Unicode code points, independently of UTF-8 body caps.
  if (
    typeof value !== 'string' ||
    !value.length ||
    [...value].length > max ||
    (pattern && !pattern.test(value))
  )
    protocol();
  return value;
}
export function integer(value: unknown, minimum = 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) protocol();
  return value;
}
export function date(value: unknown): void {
  const text = string(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/, 32);
  if (!Number.isFinite(Date.parse(text))) protocol();
}
function nullableDate(value: unknown): void {
  if (value !== null) date(value);
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) protocol();
  return value;
}
export function oneOf(value: unknown, values: readonly string[]): void {
  if (typeof value !== 'string' || !values.includes(value)) protocol();
}
function receipt(value: unknown): void {
  if (value !== null) string(value, receiptPattern, 65536);
}
/**
 * Receipt v2: the revision envelope beside a receipt, absent beside a receipt v1. Only its place
 * is checked here (an object beside a receipt); receipt verification judges its members and
 * digest, so a wrong envelope is a verification refusal, never a silently accepted answer.
 */
function revisionEnvelope(record: Record<string, unknown>): void {
  if (record.revision_envelope === undefined) return;
  object(record.revision_envelope);
  if (typeof record.receipt !== 'string') protocol();
}
function interaction(value: unknown, mode: 'display' | 'interactive'): void {
  const v = object(value);
  if (v.mode !== mode) protocol();
  string(v.title, undefined, 200);
  if (v.description !== undefined && typeof v.description !== 'string') protocol();
  const source = object(v.source);
  if (mode === 'display') {
    if (source.kind !== 'data') protocol();
    object(source.data);
    return;
  }
  if (source.kind !== 'sess_surface' || v.response_policy !== 'first') protocol();
  if (v.answers_shown_to !== undefined) string(v.answers_shown_to);
  for (const item of array(source.components)) {
    const c = object(item);
    // A type this SDK does not know is the owner's own page as Sess stored it: carried as sent
    // (isUnknownComponent), never a reason to refuse the read. So is a word an `answers` component
    // says that this SDK does not know.
    if (typeof c.type !== 'string') protocol();
    if (c.type === 'answers') {
      string(c.source_kind);
      // A group link's card always has its count.
      if (c.source_kind === 'ask' || c.respondents !== undefined)
        for (const n of ['max', 'started', 'answered']) integer(object(c.respondents)[n], 0);
      for (const entry of array(c.answers)) {
        const { receipt_digest: digest, gap } = object(entry);
        if (gap === undefined) string(digest, /^sha256:[0-9a-f]{64}$/);
        else string(gap);
      }
    }
    if (c.type === 'heading') string(c.text, undefined, 200);
    if (c.type === 'text') string(c.text, undefined, 4000);
    if (c.type === 'record') object(c.fields);
    if (c.type === 'field') {
      string(c.name, /^[a-z][a-z0-9_]{0,63}$/);
      string(c.label, undefined, 200);
      oneOf(object(c.schema).type, ['string', 'number', 'integer', 'boolean', 'array']);
    }
    // Commerce: line items in one ISO 4217 currency (Sess checks rows and totals on create).
    if (c.type === 'items') {
      string(c.currency, /^[A-Z]{3}$/, 3);
      if (!array(c.rows).length) protocol();
      if (c.totals !== undefined) array(c.totals);
    }
  }
  const seen = new Set<string>();
  for (const item of array(v.actions)) {
    const a = object(item);
    const id = string(a.id, actionPattern);
    if (seen.has(id)) protocol();
    seen.add(id);
    string(a.label, undefined, 200);
    if (a.intent !== undefined)
      oneOf(a.intent, ['submit', 'continue', 'approve', 'reject', 'request_change']);
  }
  if (!seen.size) protocol();
}

/**
 * The route an accepted answer was accepted through, `form` or `json`, where
 * Sess recorded one. One rule for the reads and the webhook verifier. Older accepted answers lack
 * the route. Never infer one from its absence.
 */
export function validAcceptedThrough(v: Record<string, unknown>): boolean {
  return (
    !Object.hasOwn(v, 'accepted_through') || v.accepted_through === 'form' || v.accepted_through === 'json'
  );
}

/** Keeps all additive JSON fields intact; this is a boundary decoder, not normalization. */
export function decodeAccepted(value: unknown): AcceptedResponse {
  const v = object(value);
  string(v.event_id, eventPattern);
  integer(v.sequence);
  integer(v.revision);
  string(v.action_id, actionPattern);
  object(v.data);
  if (object(v.actor).assurance !== 'link_holder' || !validAcceptedThrough(v)) protocol();
  date(v.accepted_at);
  receipt(v.receipt);
  revisionEnvelope(v);
  return value as AcceptedResponse;
}
export function decodeCreate(value: unknown, allowInsecureLocalhost = false): CreateSessionResponse {
  const v = object(value);
  string(v.id, sessionPattern);
  integer(v.revision);
  // The link's expiry; checked when present (a runtime before the link-lifetime slice omits it).
  if (v.action_expires_at !== undefined) date(v.action_expires_at);
  humanLink(v.human_url, allowInsecureLocalhost);
  return value as CreateSessionResponse;
}
/** A human link: absolute HTTPS (HTTP only on explicit loopback), no credentials, query or fragment. */
function humanLink(value: unknown, allowInsecureLocalhost: boolean): void {
  const text = string(value, /^[^\s\u0000-\u001f\u007f]+$/, 4096);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return protocol();
  }
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(
      url.protocol === 'https:' ||
      (allowInsecureLocalhost && url.protocol === 'http:' && isLoopback(url.hostname))
    )
  )
    protocol();
}

export const askPattern = new RegExp(`^ask_${ulid}$`);
const ASK_REFUSALS = ['full', 'closed', 'deadline', 'minimum_time', 'burst', 'paused', 'network'] as const;
/** `POST /v1/asks`: the Ask's id, round one, its one link, its deadline and cap. */
export function decodeAskCreate(value: unknown, allowInsecureLocalhost = false): CreateAskResponse {
  const v = object(value);
  string(v.id, askPattern);
  if (integer(v.revision) !== 1) protocol();
  humanLink(v.human_url, allowInsecureLocalhost);
  date(v.action_expires_at);
  integer(v.max);
  return value as CreateAskResponse;
}
function askSummary(v: Record<string, unknown>, expectedId: string): void {
  if (string(v.id, askPattern) !== expectedId) protocol();
  oneOf(v.status, ['open', 'closed']);
  if (v.status === 'open' ? v.closed_by !== null || v.closed_at !== null : v.closed_by === null) protocol();
  if (v.closed_by !== null) oneOf(v.closed_by, ['max', 'owner', 'deadline']);
  nullableDate(v.closed_at);
  integer(v.max);
  date(v.action_expires_at);
  if (typeof v.auto_complete !== 'boolean') protocol();
  const counts = object(v.counts);
  for (const key of ['started', 'answered', 'completed'] as const) integer(counts[key], 0);
  const refused = object(counts.refused);
  for (const key of ASK_REFUSALS) integer(refused[key], 0);
}
/** `POST /v1/asks/{id}/close`: the Ask after the close, without respondents. */
export function decodeAskClose(value: unknown, expectedId: string): AskCloseResponse {
  const v = object(value);
  askSummary(v, expectedId);
  if ('sessions' in v) protocol();
  return value as AskCloseResponse;
}
/** `GET /v1/asks/{id}`: one page of respondents; each answer is an ordinary accepted response. */
export function decodeAsk(value: unknown, expectedId: string): AskResponse {
  const v = object(value);
  askSummary(v, expectedId);
  const seen = new Set<string>();
  for (const item of array(v.sessions)) {
    const s = object(item);
    const id = string(s.id, sessionPattern);
    if (seen.has(id)) protocol();
    seen.add(id);
    oneOf(s.status, ['active', 'responded', 'completed', 'purged']);
    const revision = integer(s.revision);
    date(s.started_at);
    nullableDate(s.completed_at);
    const revisions = new Set<number>();
    for (const response of array(s.responses)) {
      const r = decodeAccepted(response);
      if (r.revision > revision || revisions.has(r.revision)) protocol();
      revisions.add(r.revision);
    }
    if (s.status === 'purged' && revisions.size) protocol();
  }
  if (v.next_cursor !== null) string(v.next_cursor, undefined, 200);
  return value as AskResponse;
}

// Status checks. Each returns a new object of the contract's own members and nothing else, so no
// other member of a body could reach the caller through a status check.
const LINK_STATES = ['live', 'lapsed', 'expired'] as const;
/** The four members an Ask's respondent and a Session share. */
function progress(v: Record<string, unknown>): Omit<AskRespondentStatus, 'session_id'> {
  const revision = integer(v.revision);
  const answered = v.answered_revision === null ? null : integer(v.answered_revision);
  if (answered !== null && answered > revision) protocol();
  // `responded` is exactly "the current revision is answered"; `active` is exactly "it is not".
  if (v.status === 'responded' && answered !== revision) protocol();
  if (v.status === 'active' && answered === revision) protocol();
  oneOf(v.link_state, LINK_STATES);
  if (v.status === 'purged' && (answered !== null || v.link_state !== 'expired')) protocol();
  return {
    status: v.status as AskRespondentStatus['status'],
    revision,
    answered_revision: answered,
    link_state: v.link_state as AskRespondentStatus['link_state'],
  };
}
/** `GET /v1/asks/{id}/status`: every respondent at once, never a page of them. */
export function decodeAskStatus(value: unknown, expectedId: string): AskStatus {
  const v = object(value);
  askSummary(v, expectedId);
  const counts = object(v.counts);
  const refused = object(counts.refused);
  const seen = new Set<string>();
  const sessions = array(v.sessions).map((item) => {
    const s = object(item);
    const id = string(s.session_id, sessionPattern);
    if (seen.has(id)) protocol();
    seen.add(id);
    oneOf(s.status, ['active', 'responded', 'completed', 'purged']);
    return { session_id: id, ...progress(s) };
  });
  if (sessions.length > (counts.started as number)) protocol();
  return {
    id: v.id,
    status: v.status,
    closed_by: v.closed_by,
    closed_at: v.closed_at,
    max: v.max,
    action_expires_at: v.action_expires_at,
    auto_complete: v.auto_complete,
    counts: {
      started: counts.started,
      answered: counts.answered,
      completed: counts.completed,
      refused: Object.fromEntries(ASK_REFUSALS.map((key) => [key, refused[key]])),
    },
    sessions,
  } as AskStatus;
}
/** `GET /v1/sessions/{id}/status`. */
export function decodeSessionStatus(value: unknown, expectedId: string): SessionStatus {
  const v = object(value);
  if (string(v.id, sessionPattern) !== expectedId) protocol();
  oneOf(v.status, ['active', 'responded', 'completed']);
  return { id: expectedId, ...progress(v) } as SessionStatus;
}
/** `exchange.state` of a run started at an agent's address. */
export const RUN_STATES: readonly string[] = [
  'pending',
  'ready',
  'finished',
  'failed',
  'cancelled',
  'expired',
  'revoked',
];
/** `GET /v1/invocations/{id}/status`. `surface_revision` is there exactly while `ready`. */
export function decodeInvocationStatus(value: unknown, expectedId: string): InvocationStatus {
  const v = object(value);
  if (string(v.id, invocationPattern) !== expectedId) protocol();
  oneOf(v.status, INVOCATION_STATUSES);
  if (typeof v.has_result !== 'boolean') protocol();
  const base = { id: expectedId, status: v.status as InvocationStatus['status'], has_result: v.has_result };
  if (v.exchange === undefined) return base;
  const e = object(v.exchange);
  oneOf(e.state, RUN_STATES);
  if ((e.state === 'ready') !== (e.surface_revision !== undefined)) protocol();
  return {
    ...base,
    exchange: {
      state: e.state as LinkRunState,
      ...(e.surface_revision !== undefined ? { surface_revision: integer(e.surface_revision) } : {}),
    },
  };
}

// The inbox: a permanent address that asks one question.
export const inboxPattern = new RegExp(`^tgt_${ulid}$`);
const inboxNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** What two spellings of one address share (Sess N-2): capitals and hyphens make no difference. */
export const addressNameKey = (name: string): string => name.toLowerCase().replaceAll('-', '');
/**
 * The inbox a selector named: by its ID exactly, or by its name as Sess opens an address. Another
 * inbox in a response is a protocol error, never a silent substitute.
 */
function selected(v: Record<string, unknown>, selector: string | undefined): void {
  if (selector === undefined) return;
  if (
    inboxPattern.test(selector)
      ? v.id !== selector
      : addressNameKey(String(v.name)) !== addressNameKey(selector)
  )
    protocol();
}
/** One inbox: its public address is `/a/{name}` on an HTTPS origin, its question an interaction or null. */
export function decodeInbox(value: unknown, selector?: string, allowInsecureLocalhost = false): Inbox {
  const v = object(value);
  string(v.id, inboxPattern);
  if (v.type !== 'inbox') protocol();
  string(v.ask_id, askPattern);
  const name = string(v.name, inboxNamePattern, 64);
  humanLink(v.address, allowInsecureLocalhost);
  if (new URL(v.address as string).pathname !== `/a/${name}`) protocol();
  oneOf(v.status, ['active', 'paused', 'retired']);
  if (v.interaction !== null) interaction(v.interaction, 'interactive');
  integer(v.started, 0);
  const limits = object(v.limits);
  integer(limits.daily_starts);
  integer(limits.active_children);
  date(v.created_at);
  // Retired is terminal, and only a retired inbox has its retirement time.
  if ((v.status === 'retired') !== (v.retired_at !== null)) protocol();
  nullableDate(v.retired_at);
  selected(v, selector);
  return value as Inbox;
}
/** `GET /v1/inboxes/{id}/status`: a new object of its own members, as the other status checks. */
export function decodeInboxStatus(value: unknown, selector: string): InboxStatus {
  const v = object(value);
  const id = string(v.id, inboxPattern);
  // Named by its name, the reply gives only its ID.
  if (inboxPattern.test(selector) && id !== selector) protocol();
  oneOf(v.status, ['active', 'paused', 'retired']);
  if (typeof v.answers_waiting !== 'boolean') protocol();
  return { id, status: v.status as InboxStatus['status'], answers_waiting: v.answers_waiting };
}
/** `GET /v1/inboxes`: one page, each inbox once. */
export function decodeInboxList(value: unknown, allowInsecureLocalhost = false): InboxList {
  const v = object(value);
  const seen = new Set<string>();
  for (const item of array(v.inboxes)) {
    const id = decodeInbox(item, undefined, allowInsecureLocalhost).id;
    if (seen.has(id)) protocol();
    seen.add(id);
  }
  if (v.next_cursor !== null) string(v.next_cursor, undefined, 200);
  return value as InboxList;
}
/**
 * `GET /v1/inboxes/{id}/submissions`: one page of the inbox the selector named, in the view asked
 * for. Each answer is an ordinary accepted response with the time it was first marked read; a
 * purged one holds no answer. Not receipt-verified here.
 */
export function decodeInboxAnswers(
  value: unknown,
  selector: string,
  view: 'unacknowledged' | 'all',
): InboxAnswers {
  const v = object(value);
  const id = string(v.inbox_id, inboxPattern);
  if (inboxPattern.test(selector) && id !== selector) protocol();
  if (v.view !== view) protocol();
  const sessions = new Set<string>();
  const events = new Set<string>();
  for (const item of array(v.submissions)) {
    const s = object(item);
    const session = string(s.session_id, sessionPattern);
    if (sessions.has(session)) protocol();
    sessions.add(session);
    oneOf(s.status, ['completed', 'purged']);
    date(s.started_at);
    nullableDate(s.completed_at);
    if (s.response === null) continue;
    if (s.status === 'purged') protocol();
    const r = decodeAccepted(s.response);
    if (events.has(r.event_id)) protocol();
    events.add(r.event_id);
    const acknowledged = (r as { acknowledged_at?: unknown }).acknowledged_at;
    nullableDate(acknowledged);
    // The unread view holds only answers not yet marked read.
    if (view === 'unacknowledged' && acknowledged !== null) protocol();
  }
  if (v.next_cursor !== null) string(v.next_cursor, undefined, 200);
  return value as InboxAnswers;
}
/**
 * `POST /v1/inboxes/{id}/acknowledgments`: every event ID sent is either marked (with when it was
 * first marked) or unavailable, once; nothing else.
 */
export function decodeInboxAck(value: unknown, eventIds: readonly string[]): InboxAckResponse {
  const v = object(value);
  const asked = new Set(eventIds);
  const answered = new Set<string>();
  const once = (id: string) => {
    if (!asked.has(id) || answered.has(id)) protocol();
    answered.add(id);
  };
  for (const item of array(v.acknowledged)) {
    const a = object(item);
    once(string(a.event_id, eventPattern));
    date(a.acknowledged_at);
  }
  for (const item of array(v.unavailable)) once(string(item, eventPattern));
  if (answered.size !== asked.size) protocol();
  return value as InboxAckResponse;
}
const ADDRESS_NAME_REASONS = [
  'invalid',
  'reserved',
  'plan_required',
  'not_offered',
  'address_names',
  'five_character_names',
] as const;
/** `GET /v1/address-names`: one answer per name asked, in order; a free name carries no reason. */
export function decodeAddressNames(value: unknown, asked: readonly string[]): AddressNames {
  const v = object(value);
  const names = array(v.names);
  if (names.length !== asked.length) protocol();
  names.forEach((item, i) => {
    const n = object(item);
    // The name as Sess reads it: its ASCII capitals in lower case, otherwise the name as asked.
    if (string(n.name, undefined, 64) !== asked[i]!.replace(/[A-Z]+/g, (s) => s.toLowerCase())) protocol();
    if (typeof n.free !== 'boolean') protocol();
    if (n.reason !== undefined) {
      if (n.free) protocol();
      oneOf(n.reason, ADDRESS_NAME_REASONS);
    }
  });
  return value as AddressNames;
}
export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
}
/** One accepted extension of the Sess link's answer window, numbered in order. */
function linkExtension(value: unknown, number: number): void {
  const v = object(value);
  if (integer(v.number) !== number) protocol();
  date(v.previous_action_expires_at);
  date(v.action_expires_at);
  if (typeof v.from_lapsed !== 'boolean') protocol();
  date(v.extended_at);
}
/** The extension history: at most ten records, numbered 1, 2, … in order. */
function linkExtensions(value: unknown): void {
  const items = array(value);
  if (items.length > 10) protocol();
  items.forEach((item, i) => linkExtension(item, i + 1));
}
/**
 * A Session read's link timing, checked when present. A runtime
 * before link timing omits it; the wait then keeps its earlier rule (the deadline is final).
 */
function linkTiming(v: Record<string, unknown>): void {
  if (v.link_state !== undefined) oneOf(v.link_state, ['live', 'lapsed', 'expired']);
  if (v.action_expires_horizon !== undefined) nullableDate(v.action_expires_horizon);
  if (v.extensions_used !== undefined && integer(v.extensions_used, 0) > 10) protocol();
  if (v.extensions !== undefined) linkExtensions(v.extensions);
}
/**
 * The agent's result's limits, in code points, as the public contract states them
 * (CompleteSessionRequest `result`; a test holds them to contract/openapi.json). Only what is read
 * back is checked here: what is sent is Sess's to check.
 */
export const AGENT_RESULT_LIMITS = Object.freeze({
  title: 60,
  text: 280,
  rows: 8,
  rowLabel: 24,
  rowValue: 200,
});
/** The agent's result read back: a title, and optionally a text and 1 to 8 label-and-value rows. */
function agentResult(value: unknown): void {
  const v = object(value);
  string(v.title, undefined, AGENT_RESULT_LIMITS.title);
  if (v.text !== undefined) string(v.text, undefined, AGENT_RESULT_LIMITS.text);
  if (v.rows === undefined) return;
  const rows = array(v.rows);
  if (!rows.length || rows.length > AGENT_RESULT_LIMITS.rows) protocol();
  for (const item of rows) {
    const row = object(item);
    string(row.label, undefined, AGENT_RESULT_LIMITS.rowLabel);
    string(row.value, undefined, AGENT_RESULT_LIMITS.rowValue);
  }
}
/**
 * The agent's result on a finished private link's read: `title`, `text` and `rows` (`label` and
 * `value`), every string within its limit and with a character that is not white space. The strings
 * are kept exactly as sent; a member this SDK does not know is left out.
 */
export function linkResult(value: unknown): AgentResult {
  const L = AGENT_RESULT_LIMITS;
  const v = object(value);
  const result: AgentResult = { title: string(v.title, /\S/, L.title) };
  if (v.text !== undefined) result.text = string(v.text, /\S/, L.text);
  if (v.rows !== undefined) {
    const rows = array(v.rows);
    if (!rows.length || rows.length > L.rows) protocol();
    result.rows = rows.map((item) => {
      const row = object(item);
      return { label: string(row.label, /\S/, L.rowLabel), value: string(row.value, /\S/, L.rowValue) };
    });
  }
  return result;
}
export function decodeSession(value: unknown, expectedId: string): Session {
  const v = object(value);
  if (string(v.id, sessionPattern) !== expectedId) protocol();
  const rev = integer(v.revision);
  linkTiming(v);
  const mode = object(v.interaction).mode;
  if (mode === 'display') {
    interaction(v.interaction, 'display');
    if ('status' in v || 'responses' in v) protocol();
    return value as Session;
  }
  interaction(v.interaction, 'interactive');
  oneOf(v.status, ['active', 'responded', 'completed']);
  object(v.response_schema);
  const seen = new Set<string>();
  const revisions = new Set<number>();
  let previousSequence = 0;
  let previousRevision = 0;
  for (const item of array(v.responses)) {
    const r = decodeAccepted(item);
    if (
      r.revision > rev ||
      r.sequence <= previousSequence ||
      r.revision <= previousRevision ||
      seen.has(r.event_id) ||
      revisions.has(r.revision)
    )
      protocol();
    seen.add(r.event_id);
    revisions.add(r.revision);
    previousSequence = r.sequence;
    previousRevision = r.revision;
  }
  if (v.status === 'responded' && !revisions.has(rev)) protocol();
  if (v.status === 'active' && revisions.has(rev)) protocol();
  // The agent's result, given with the completion, only on a completed Session.
  if (v.result !== undefined) {
    if (v.status !== 'completed') protocol();
    agentResult(v.result);
  }
  return value as InteractiveSession;
}
/**
 * What a publish or a completion returned with its success. The write took effect once the body names
 * this Session, its revision and the state the write leaves it in, so nothing else in the body makes
 * it a failure: a body that does not decode in full is given as those three alone, never as a Session.
 */
export function decodeWritten<S extends WrittenSession['status']>(
  value: unknown,
  expectedId: string,
  status: S,
): InteractiveSession | (WrittenSession & { status: S }) {
  const v = object(value);
  if (string(v.id, sessionPattern) !== expectedId || v.status !== status) protocol();
  const written = { id: expectedId, revision: integer(v.revision), status, unreadable: true as const };
  try {
    const session = decodeSession(value, expectedId);
    return 'status' in session ? (session as InteractiveSession) : written;
  } catch {
    return written;
  }
}
export function decodeSurface(value: unknown, expectedId: string, revision: number): SurfaceRevision {
  const v = object(value);
  if (string(v.id, sessionPattern) !== expectedId || integer(v.revision) !== revision) protocol();
  if (object(v.interaction).mode === 'display') {
    interaction(v.interaction, 'display');
    if ('response_schema' in v || 'status' in v || 'responses' in v) protocol();
    return value as SurfaceRevision;
  }
  interaction(v.interaction, 'interactive');
  object(v.response_schema);
  return value as SurfaceRevision;
}
export function decodeEvents(value: unknown, expectedId: string): SessionEvents {
  const v = object(value);
  if (string(v.id, sessionPattern) !== expectedId) protocol();
  const seen = new Set<string>();
  let seq = 0;
  for (const item of array(v.events)) {
    const e = object(item);
    const id = string(e.event_id, eventPattern);
    const next = integer(e.sequence);
    if (seen.has(id) || next <= seq) protocol();
    seen.add(id);
    seq = next;
    integer(e.revision);
    date(e.created_at);
    oneOf(e.type, ['response.accepted', 'revision.published', 'session.completed']);
    const actor = object(e.actor).assurance;
    if (e.type === 'response.accepted') {
      if (actor !== 'link_holder' || !validAcceptedThrough(e)) protocol();
      string(e.action_id, actionPattern);
      object(e.data);
      receipt(e.receipt);
      revisionEnvelope(e);
    } else if (actor !== 'owner' || e.revision_envelope !== undefined || Object.hasOwn(e, 'accepted_through'))
      protocol();
    // The agent's result, on the session.completed Event only.
    if (e.result !== undefined) {
      if (e.type !== 'session.completed') protocol();
      agentResult(e.result);
    }
  }
  // The link's extensions are listed beside the Events (never as an
  // Event type), only where the deployment enables them.
  if (v.link_extensions !== undefined) linkExtensions(v.link_extensions);
  // The closing receipt is its own typed member beside the Events, never an Event
  // and never a round's receipt. Only its shape is checked here; verifying it is verifyClosing's.
  if (v.closing !== undefined) closing(v.closing, v.events as Record<string, unknown>[]);
  return value as SessionEvents;
}
const closingPattern = new RegExp(`^cls_${ulid}$`);
const closingKeys = ['typ', 'closure_id', 'cause', 'terminal_event_id', 'accepted_rounds', 'receipt'];
function closing(value: unknown, events: Record<string, unknown>[]): void {
  const v = object(value);
  if (Object.keys(v).length !== closingKeys.length || !closingKeys.every((k) => Object.hasOwn(v, k)))
    protocol();
  if (v.typ !== 'sess-closing-receipt+jwt') protocol();
  string(v.closure_id, closingPattern);
  oneOf(v.cause, ['completed_by_owner', 'completed_by_ask_rule', 'final_expiry', 'revoked']);
  if (v.terminal_event_id !== null) string(v.terminal_event_id, eventPattern);
  // Present only beside exactly the rounds it signs: its count is the Events' accepted answers.
  if (integer(v.accepted_rounds) !== events.filter((e) => e.type === 'response.accepted').length) protocol();
  string(v.receipt, receiptPattern, 8192);
}
function endpoint(value: unknown): void {
  const v = object(value);
  string(v.id, new RegExp(`^whe_${ulid}$`));
  string(v.url);
  oneOf(v.status, ['pending', 'verified']);
  date(v.created_at);
  nullableDate(v.verified_at);
  nullableDate(v.verification_expires_at);
}
function secret(value: unknown): void {
  const v = object(value);
  string(v.kid, new RegExp(`^wk_${ulid}$`));
  string(v.secret, /^whsec_[A-Za-z0-9+/]{43}=$/);
}
export function decodeWebhookRegister(value: unknown): WebhookRegisterResponse {
  const v = object(value);
  endpoint(v.endpoint);
  if (v.signing_secret !== null) secret(v.signing_secret);
  return value as WebhookRegisterResponse;
}
export function decodeWebhookVerify(value: unknown): WebhookVerifyResponse {
  const v = object(value);
  endpoint(v.endpoint);
  if (object(v.endpoint).status !== 'verified' || object(v.endpoint).verified_at === null) protocol();
  return value as WebhookVerifyResponse;
}
export function decodeWebhook(value: unknown): WebhookResponse {
  const v = object(value);
  if (v.endpoint !== null) endpoint(v.endpoint);
  for (const item of array(v.signing_secrets)) {
    const s = object(item);
    string(s.kid);
    if (typeof s.active !== 'boolean') protocol();
    nullableDate(s.retire_at);
  }
  const d = object(v.deliveries);
  integer(d.pending, 0);
  integer(d.failed, 0);
  integer(d.delivered, 0);
  if (d.oldest_pending_age_seconds !== null) integer(d.oldest_pending_age_seconds, 0);
  return value as WebhookResponse;
}
export function decodeWebhookRotate(value: unknown): WebhookRotateResponse {
  const v = object(value);
  secret(v.signing_secret);
  if (v.previous !== null) {
    const p = object(v.previous);
    string(p.kid);
    date(p.retire_at);
  }
  return value as WebhookRotateResponse;
}
const outcomes = [
  'started',
  'delivered',
  'server_error',
  'rate_limited',
  'timeout',
  'connection',
  'dns',
  'signing_unavailable',
  'request_timeout',
  'too_early',
  'rejected',
  'redirect',
  'egress_refused',
  'endpoint_unavailable',
  'exhausted',
];
export function decodeDeliveries(value: unknown, expectedId: string): Deliveries {
  const v = object(value);
  if (string(v.id) !== expectedId) protocol();
  for (const item of array(v.deliveries)) decodeDelivery(item);
  return value as Deliveries;
}
function decodeDelivery(item: unknown): void {
  const d = object(item);
  string(d.delivery_id, new RegExp(`^obx_${ulid}$`));
  string(d.event_id, eventPattern);
  string(d.endpoint_id);
  oneOf(d.kind, ['accepted', 'redelivery']);
  oneOf(d.status, ['pending', 'delivered', 'failed']);
  nullableDate(d.next_attempt_at);
  date(d.deadline_at);
  date(d.created_at);
  nullableDate(d.finished_at);
  if (d.last_outcome !== null) oneOf(d.last_outcome, outcomes);
  for (const item of array(d.attempts)) {
    const a = object(item);
    integer(a.attempt);
    date(a.started_at);
    nullableDate(a.finished_at);
    oneOf(a.outcome, outcomes);
    if (a.http_status !== null) {
      const status = integer(a.http_status, 100);
      if (status > 599) protocol();
    }
  }
}
export function decodeRedelivery(value: unknown, expectedEvent: string): RedeliverResponse {
  const v = object(value);
  decodeDelivery(v.delivery);
  if (object(v.delivery).event_id !== expectedEvent) protocol();
  return value as RedeliverResponse;
}
/**
 * A decision bundle as exported: the members the contract's DecisionBundle requires, of the types
 * it declares, and a version it describes (1 or 2), so the declared type is true; anything else is
 * the protocol fault; a revision envelope is read in full (below). Bounds, digests, the signature
 * and the context are verifyDecisionBundle's to judge. The body is returned exactly as parsed,
 * never rebuilt.
 */
export function decodeExportedBundle(value: unknown): ExportedDecisionBundle {
  const v = object(value);
  if (v.type !== 'sess.decision-bundle' || (v.version !== 1 && v.version !== 2)) protocol();
  string(v.receipt, undefined, 32768);
  // Optional at either version (the contract ties it to neither). When present, a full envelope by
  // the receipts' own strict reader: every required member, `titles` and `agent_target` included.
  // That reader is stricter than the schema (ID prefixes, the shared title rule), but the verifier
  // refuses the same envelopes with `revision`. Only its verdict is used; the body is not rebuilt.
  if (v.revision_envelope !== undefined && parseFullRevisionEnvelope(v.revision_envelope) === null)
    protocol();
  const content = object(v.content);
  object(content.surface);
  object(content.input);
  for (const item of array(object(v.keys).keys)) {
    const key = object(item);
    if (key.kty !== 'OKP' || key.crv !== 'Ed25519') protocol();
    string(key.x);
    string(key.kid);
    if (key.alg !== undefined && key.alg !== 'EdDSA') protocol();
    if (key.use !== undefined && key.use !== 'sig') protocol();
  }
  return value as ExportedDecisionBundle;
}

// Agents and their runs. A secret is checked only for its kind and never echoed.

export const targetPattern = new RegExp(`^tgt_${ulid}$`);
export const grantPattern = new RegExp(`^tgr_${ulid}$`);
export const invocationPattern = new RegExp(`^inv_${ulid}$`);
/** A start grant's secret and a run's participant credential (Sess target-credentials). */
export const startGrantSecretPattern = /^sess_gr_[A-Za-z0-9_-]{43}$/;
export const participantCredentialPattern = /^sess_pc_[A-Za-z0-9_-]{43}$/;
const MISSING = ['verified', 'enabled', 'accepts_empty_input', 'sess_site_audience'];
const INVOCATION_STATUSES = [
  'admitted',
  'dispatching',
  'dispatched',
  'unknown',
  'completed',
  'failed',
  'cancelled',
  'expired',
];
function boolean(value: unknown): void {
  if (typeof value !== 'boolean') protocol();
}
function nullableText(value: unknown, max: number): void {
  if (value !== null) string(value, undefined, max);
}
function capabilityName(value: unknown): void {
  const c = object(value);
  string(c.name, undefined, 64);
  string(c.version, undefined, 32);
}
/** One agent; with `expectedId`, the agent asked for. */
export function decodeTarget(value: unknown, expectedId?: string): Target {
  const v = object(value);
  const id = string(v.id, targetPattern);
  if (expectedId !== undefined && id !== expectedId) protocol();
  if (v.type !== 'http') protocol();
  string(v.endpoint, undefined, 2048);
  integer(v.version);
  capabilityName(v.capability);
  object(object(v.capability).input_schema);
  const grant = object(v.grant);
  for (const audience of array(grant.audiences)) string(audience, undefined, 300);
  integer(grant.lifetime_seconds);
  const budget = object(v.budget);
  integer(budget.max_concurrent);
  integer(budget.max_starts_per_day);
  boolean(v.enabled);
  const verification = object(v.verification);
  oneOf(verification.status, ['pending', 'verified']);
  string(verification.token, undefined, 256);
  string(verification.well_known_url, undefined, 2048);
  nullableDate(verification.verified_at);
  nullableDate(verification.expires_at);
  const counts = object(v.counts);
  integer(counts.started, 0);
  integer(counts.completed, 0);
  const sharing = object(v.sharing);
  nullableText(sharing.name, 64);
  boolean(sharing.shared);
  nullableText(sharing.title, 60);
  nullableText(sharing.description, 500);
  nullableText(sharing.attribution, 200);
  boolean(sharing.ask_again);
  boolean(sharing.can_start);
  const missing = array(sharing.missing);
  for (const item of missing) oneOf(item, MISSING);
  // Can start only when it is shared and nothing is missing.
  if (sharing.can_start !== (sharing.shared === true && missing.length === 0)) protocol();
  if (v.default_expires_in !== null) integer(v.default_expires_in);
  date(v.created_at);
  return value as Target;
}
/** `GET /v1/targets`: each agent once. */
export function decodeTargetList(value: unknown): TargetList {
  const v = object(value);
  const seen = new Set<string>();
  for (const item of array(v.targets)) {
    const id = decodeTarget(item).id;
    if (seen.has(id)) protocol();
    seen.add(id);
  }
  return value as TargetList;
}
/** A start grant's description (never its secret), bound to the agent, grant and audience asked for. */
export function decodeStartGrant(
  value: unknown,
  expected: { targetId: string; grantId?: string; audience?: string },
): StartGrant {
  const g = object(value);
  const id = string(g.id, grantPattern);
  if (expected.grantId !== undefined && id !== expected.grantId) protocol();
  if (string(g.target_id, targetPattern) !== expected.targetId) protocol();
  integer(g.target_version);
  capabilityName(g.capability);
  const audience = string(g.audience, undefined, 300);
  if (expected.audience !== undefined && audience !== expected.audience) protocol();
  date(g.expires_at);
  nullableDate(g.revoked_at);
  if ('secret' in g) protocol();
  return value as StartGrant;
}
/** One run; with `expectedId`, the run asked for; with `requestId`, the start that made it. */
export function decodeInvocation(value: unknown, expectedId?: string, requestId?: string): Invocation {
  const v = object(value);
  const id = string(v.id, invocationPattern);
  if (expectedId !== undefined && id !== expectedId) protocol();
  oneOf(v.status, INVOCATION_STATUSES);
  if (v.reason !== null) string(v.reason, /^[a-z_]{1,40}$/, 40);
  const sent = string(v.request_id, undefined, 64);
  if (requestId !== undefined && sent !== requestId) protocol();
  integer(v.target_version);
  capabilityName(v.capability);
  date(v.created_at);
  date(v.expires_at);
  nullableDate(v.finished_at);
  if (v.result !== null) object(v.result);
  return value as Invocation;
}
