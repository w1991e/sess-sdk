import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { SessError, lengthMessage } from './errors.js';
import { canonicalJson, type DeepReadonly } from './receipts/json.js';
import type { ReceiptResource, VerifiedResponse } from './receipts/resource.js';
import type { Sessions } from './sessions.js';
import { ASK_RESPONDENTS_FLOOR, type AskReadOptions, type Asks } from './asks.js';
import { isInteractiveSession } from './types.js';
import { sessionPattern } from './internal/decode.js';
import { snapshotJson } from './internal/json.js';
import type {
  AcceptedResponse,
  AgentResult,
  ApiResult,
  AskCounts,
  AskRespondentRecord,
  CreateAskRequest,
  CreateAskResponse,
  FieldSchema,
  InteractiveInteraction,
  InteractiveSession,
  InteractiveSurfaceRevision,
  LinkState,
  RequestOptions,
  SurfaceComponent,
} from './types.js';
import { withSignal } from './internal/time.js';

interface AskFieldBase {
  /** Key of this field in the answer: `^[a-z][a-z0-9_]{0,63}$`. */
  readonly name: string;
  /** What the field asks for: short, a few words; at most 40. Example: `Refund amount` */
  readonly label: string;
  /** Default `true`, except boolean fields (default `false`). */
  readonly required?: boolean;
}
/**
 * One simple field of a single question. Each kind compiles to the ordinary interactive field
 * with the runtime names, limits and schema semantics. `default` is a proposal the person can
 * correct; it must itself be a valid value.
 */
export type AskField =
  | (AskFieldBase & { readonly type: 'text'; readonly multiline?: boolean; readonly default?: string })
  | (AskFieldBase & {
      readonly type: 'number' | 'integer';
      readonly minimum?: number;
      readonly maximum?: number;
      readonly default?: number;
    })
  | (AskFieldBase & { readonly type: 'boolean'; readonly default?: boolean })
  | (AskFieldBase & {
      /**
       * A rating: a whole number from 1 to `max`. The person sees stars up to 5 and numbered
       * choices above it; the answer is the chosen number.
       */
      readonly type: 'rating';
      /** The largest choice, 2–10. Default 5 (five stars). */
      readonly max?: number;
      /** Optional words by the lowest choice: a word or two; at most 24. Example: `Not likely` */
      readonly low?: string;
      /** Optional words by the highest choice: a word or two; at most 24. Example: `Very likely` */
      readonly high?: string;
      readonly default?: number;
    })
  | (AskFieldBase & {
      readonly type: 'choice';
      /** 1–100 choices. The words shown for one choice: short; at most 30. Example: `Next Monday` */
      readonly options: readonly [string, ...string[]];
      readonly default?: string;
    })
  | (AskFieldBase & {
      readonly type: 'multi_choice';
      /** 1–100 choices. The words shown for one choice: short; at most 30. Example: `Next Monday` */
      readonly options: readonly [string, ...string[]];
      readonly default?: readonly string[];
    });

/**
 * A question plus typed fields: the same shape as the MCP `sess_ask` tool input. Lengths are in
 * Unicode code points and are never truncated: a value over its limit throws a `SessError` whose
 * `field`, `limit` and `length` say which value to shorten and to what.
 */
export interface AskInput<F extends readonly AskField[] = readonly AskField[]> {
  /**
   * The page's heading: a question or a task, about 40 characters; at most 60.
   * Examples: `Approve the refund?`, `Pick a delivery date`
   */
  readonly question: string;
  /** Optional plain-text context shown above the fields, at most 4,000 characters. */
  readonly details?: string;
  /** A button: a verb, 1–3 words; at most 16. Default `Send`. Examples: `Approve`, `Send refund` */
  readonly submit_label?: string;
  /** One to twelve fields with unique names. */
  readonly fields: F;
  /**
   * Advanced: how long the link stays open, in whole seconds from creation: from 30 up to your
   * plan's link lifetime (Sess checks the ceiling). Absent: the plan's lifetime.
   */
  readonly expires_in?: number;
}

type AskValue<T> = T extends { type: 'text' }
  ? string
  : T extends { type: 'number' | 'integer' | 'rating' }
    ? number
    : T extends { type: 'boolean' }
      ? boolean
      : T extends { type: 'choice'; options: readonly (infer O extends string)[] }
        ? O
        : T extends { type: 'multi_choice'; options: readonly (infer O extends string)[] }
          ? readonly O[]
          : never;
/** A checkbox and a multiple choice always have a value; other fields only when required. */
type AlwaysPresent<T> = T extends { type: 'boolean' | 'multi_choice' }
  ? true
  : T extends { required: false }
    ? false
    : T extends { required: true }
      ? true
      : T extends { required: boolean }
        ? false
        : true;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
/** The verified answer type inferred from the field definitions (and checked at runtime). */
export type AskAnswer<F extends readonly AskField[]> = Simplify<
  {
    readonly [P in F[number] as AlwaysPresent<P> extends true ? P['name'] : never]: AskValue<P>;
  } & {
    readonly [P in F[number] as AlwaysPresent<P> extends true ? never : P['name']]?: AskValue<P>;
  }
>;

/**
 * One link that many people can answer, each on their own page (a Sess Ask). Each start gets an
 * ordinary Session of its own. A respondent is one start, not one person: one person can start
 * more than once.
 */
export interface AskRespondents {
  /**
   * The maximum number of exchanges that can start: at least 2, at most your plan's active-Session
   * limit (Free 25, Starter 50, Pro 100; Sess checks the ceiling). The cap is exact: it is checked
   * at each start, so it cannot be overshot. The Ask closes at the last place.
   */
  readonly max: number;
  /**
   * Advanced: adds one required "Your name" text field, named `name`, before the first field; the
   * answer then has `name`. A respondent's name is at most 40 characters. Typed data to compare,
   * never verified. Default false.
   */
  readonly name?: boolean;
  /**
   * Advanced: the one deadline, in whole seconds from creation, from 30 up to your plan's link
   * lifetime: after it no one new may start, and every respondent's link has ended. Absent: the
   * plan's lifetime.
   */
  readonly expires_in?: number;
  /**
   * Advanced: each respondent's link life from their Start, in whole seconds, at least 30; Sess
   * clamps it to the plan's limit and to what remains of the Ask. Absent: what remains of the Ask.
   */
  readonly respondent_expires_in?: number;
  /**
   * Advanced: true (the default), each respondent's Session completes when their answer is
   * accepted. False: you continue each respondent with `sess.sessions` (publish, then complete).
   */
  readonly auto_complete?: boolean;
}
/** A question for many people: the same question and fields, and `respondents` instead of `expires_in`. */
export type AskRespondentsInput<
  F extends readonly AskField[] = readonly AskField[],
  R extends AskRespondents = AskRespondents,
> = Omit<AskInput<F>, 'expires_in'> & { readonly respondents: R };

type RespondentName<R> = R extends { readonly name: true }
  ? { readonly name: string }
  : R extends { readonly name?: false | undefined }
    ? {}
    : { readonly name?: string };
/** One respondent's answer: the fields' answer, with `name` first when `respondents.name` is true. */
export type AskRespondentsAnswer<F extends readonly AskField[], R> = Simplify<
  RespondentName<R> & AskAnswer<F>
>;

/** One respondent: an ordinary Session of their own, and their verified answer once given. */
export interface AskRespondent<T> {
  /** Their Session, for continuing them through `sess.sessions` (with `auto_complete: false`). */
  readonly sessionId: string;
  /** Their Session's status; `purged` once its content was deleted after its retention. */
  readonly status: AskRespondentRecord['status'];
  /** Their Session's current revision. */
  readonly revision: number;
  /** When they started (ISO 8601). */
  readonly startedAt: string;
  readonly completedAt: string | null;
  /**
   * Their answer to the question, verified by its signed receipt and typed by the fields. Null
   * until they answer, and for a purged respondent.
   */
  readonly answer: T | null;
}
/** One read of an Ask: its state and counts, and one page of respondents in the order they started. */
export interface AskRead<T> {
  /** `closed` once its last place was started, you closed it, or its deadline passed. */
  readonly status: 'open' | 'closed';
  readonly closedBy: 'max' | 'owner' | 'deadline' | null;
  readonly closedAt: string | null;
  /** Started, answered and completed respondents, and Starts refused by reason. */
  readonly counts: Readonly<AskCounts>;
  readonly respondents: readonly AskRespondent<T>[];
  /** Pass as `cursor` to `read()` for the next page; null on the last page. */
  readonly nextCursor: string | null;
}
/** The Ask after `close()`. */
export type AskClosed = Omit<AskRead<never>, 'respondents' | 'nextCursor'>;

/** Where one person's question stands, without their answer. */
export interface AskProgress {
  /** Their Session's status. */
  readonly status: 'active' | 'responded' | 'completed';
  /** Their Session's current revision. */
  readonly revision: number;
  /** The latest revision with an accepted answer, or null: an answer to that revision only. */
  readonly answeredRevision: number | null;
  /**
   * Whether the current revision itself is answered. False with an `answeredRevision` means a newer
   * request has no answer yet.
   */
  readonly currentAnswered: boolean;
  readonly linkState: LinkState;
}
/** Where one respondent stands, without their answer. */
export interface AskRespondentProgress extends Omit<AskProgress, 'status' | 'currentAnswered'> {
  readonly sessionId: string;
  readonly status: AskRespondentRecord['status'];
  /** As for one person; null for a purged respondent, whose answers were deleted. */
  readonly currentAnswered: boolean | null;
}
/**
 * An Ask's progress: its state and counts, and every respondent in the order they started. `status`
 * `closed` means no one new can start; respondents who already started may still answer.
 */
export interface AskRespondentsProgress extends AskClosed {
  /** Everyone who started, not everyone you sent the link to: Sess does not know who holds it. */
  readonly respondents: readonly AskRespondentProgress[];
  /** Respondents counted but not listed, because a receipt of theirs is restricted. Usually 0. */
  readonly notListed: number;
}

/** One accepted answer, verified by its receipt against the question of its own revision. */
export interface AskRevisionAnswer {
  /** The question that revision asked, as Sess stores it and the receipt binds it. */
  readonly question: DeepReadonly<InteractiveSurfaceRevision['interaction']>;
  /** The button pressed. */
  readonly actionId: string;
  readonly data: DeepReadonly<AcceptedResponse['data']>;
  readonly eventId: string;
  readonly acceptedAt: string;
}
/** One revision of one respondent's exchange (`readRevision`), and where the exchange stands. */
export interface AskRespondentRevision {
  readonly sessionId: string;
  /** The revision you asked for. */
  readonly revision: number;
  /**
   * `answered`: `answer` holds its verified answer. `waiting`: it is the current revision, with no
   * answer yet. `unanswered`: it was never answered and no longer can be. `not_published`: the
   * respondent has no such revision yet. `purged`: this respondent's content was deleted.
   */
  readonly state: 'answered' | 'waiting' | 'unanswered' | 'not_published' | 'purged';
  /** Only with `answered`. Never another revision's answer. */
  readonly answer: AskRevisionAnswer | null;
  /** The respondent's current revision. */
  readonly currentRevision: number;
  /** The latest revision with an accepted answer, or null. */
  readonly answeredRevision: number | null;
  /** Whether the current revision is answered: false while a newer request waits. Null when purged. */
  readonly currentAnswered: boolean | null;
}

/** A question for many people: its one link now, and their answers whenever you read them. */
export interface AskRespondentsHandle<T> {
  /** The Ask's ID, to read or close it later with `sess.asks`. */
  readonly askId: string;
  /**
   * The one link for everyone who answers. Each person gets their own page. Anyone who holds it can
   * answer. A raw link in diagnostic logs lets whoever can read those logs answer too.
   */
  readonly link: string;
  readonly max: number;
  /** The deadline (`action_expires_at`, ISO 8601): from it no one new may start. */
  readonly expiresAt: string;
  /**
   * Reads the Ask: whether it is open, its counts, and each respondent with their verified, typed
   * answer. Returning an answer here is that respondent's retrieval, as reading a Session is.
   * Up to 100 respondents a page; pass `nextCursor` as `cursor` for the next.
   */
  read(options?: AskReadOptions): Promise<AskRead<T>>;
  /**
   * Checks how far the Ask is without retrieving any answer: its state and counts, and where every
   * respondent stands. `read()` gets the answers.
   * `counts.answered` counts a respondent once, whichever of their revisions they answered: look at
   * `currentAnswered` to see whether a follow-up is answered.
   */
  progress(options?: RequestOptions): Promise<AskRespondentsProgress>;
  /**
   * Reads the answer one respondent gave to one revision, verified against that revision's own
   * question and receipt. `read()` returns the answer to the question you asked first; use this for
   * a follow-up you published to a respondent. It finds the respondent with `progress()`'s check, and
   * reads their answers only when that revision may have one. A respondent the Ask does not list is
   * refused (`RESPONDENT_NOT_LISTED`), and nothing of theirs is read.
   *
   * Unlike `progress()`, this can retrieve answers: it reads the respondent's whole Session when the
   * latest answered revision is this one or a later one. That marks what the Session holds as
   * received, a later answer included, even when this revision was skipped and `answer` is null.
   */
  readRevision(sessionId: string, revision: number, options?: RequestOptions): Promise<AskRespondentRevision>;
  /**
   * Closes the Ask now: no one new can start. Respondents who have not answered have their links
   * ended; those who answered keep their pages and receipts. Closing a closed Ask changes nothing.
   */
  close(options?: RequestOptions): Promise<AskClosed>;
}

export interface AskOptions extends RequestOptions {
  /** Trusted expected receipt audience for this question; defaults to the client configuration. */
  expectedWorkspaceId?: string;
}
export interface AskAnswerOptions<T = unknown> {
  /** Total local wait for the person, default ten minutes. Ending it never closes the Session. */
  timeoutMs?: number;
  /** Polling interval, default 1,500 ms plus jitter, minimum 1,000 ms. */
  intervalMs?: number;
  /** Ends the local wait of this call only. */
  signal?: AbortSignal;
  /**
   * Optional: your work with the answer, and the result the person sees. It receives the verified,
   * typed answer before the Session is completed, does the work, and returns the agent's result
   * (`{ title, text?, rows? }`) that the completion sends; return `undefined` to complete with no
   * result. It runs at most once for the answer once it has returned: its result is kept and sent
   * again on every replay of the completion. If it throws, nothing is completed, `answer()` throws
   * its error, and a later `answer()` runs it again. If Sess refuses the result (`api`,
   * `outcome: "rejected"`, a value over its limit named in `field`), the Session stays open; complete
   * it with `sessions.complete()`. Without it, the Session completes as soon as the answer is
   * verified, as before.
   */
  result?: (answer: T) => AgentResult | undefined | Promise<AgentResult | undefined>;
}
/** One question: its private link now, its verified answer later. */
export interface AskHandle<T> {
  /**
   * Private bearer link for the person: anyone who holds it can answer. A raw link in diagnostic
   * logs lets whoever can read those logs answer too.
   */
  readonly link: string;
  readonly sessionId: string;
  /** The Surface revision of the question, for recovery through the advanced API. */
  readonly revision: number;
  /**
   * When the link stops taking answers (`action_expires_at`, ISO 8601), as created. On a link of
   * 20 hours or less the person may ask for more time, which moves it forward up to a fixed
   * horizon; while the link is lapsed (past it, still extendable) `answer()` keeps waiting. An
   * answer accepted before the end is still returned after it; with none, `answer()` ends with
   * `wait_ended` code `LINK_EXPIRED` once the link has expired. Null only from a runtime that
   * does not report it.
   */
  readonly expiresAt: string | null;
  /**
   * Waits for the answer, verifies its signed receipt and exact bindings, checks that it is still
   * the current step, completes (closes) the Session, then returns the typed answer. With
   * `result`, your function does its work with the verified answer first, and the completion
   * carries the result it returns.
   */
  answer(options?: AskAnswerOptions<T>): Promise<T>;
  /**
   * Checks once where the question stands, without waiting and without retrieving the answer.
   * `answer()` gets it.
   */
  progress(options?: RequestOptions): Promise<AskProgress>;
}

/** The runtime byte limit for one stored interaction. */
const SURFACE_LIMIT_BYTES = 131_072;
/**
 * Sess's limits, in Unicode code points (the runtime checks the same numbers; nothing is ever
 * truncated): the question (title) 60, details (a text component) 4,000, the submit button 16,
 * field labels 40, options 30.
 */
const LIMITS = Object.freeze({
  fields: 12,
  options: 100,
  depth: 8,
  textMax: 4000,
  question: 60,
  details: 4000,
  submitLabel: 16,
  label: 40,
  option: 30,
  /** A rating's end label (`low`, `high`). */
  ratingLabel: 24,
});
/** A rating's largest choice: 2–10, default 5 (stars up to 5, numbered above). */
const RATING = Object.freeze({ min: 2, max: 10, default: 5 });
const TYPES = ['text', 'number', 'integer', 'boolean', 'choice', 'multi_choice', 'rating'] as const;
type AskType = (typeof TYPES)[number];
const FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
// Plain text: no C0/C1 controls other than tab and newline, no bidirectional overrides.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

/** Internal compiled field: what an accepted answer is checked against. */
interface CompiledField {
  name: string;
  type: AskType;
  required: boolean;
  options?: readonly string[];
  minimum?: number;
  maximum?: number;
}
export interface CompiledAsk {
  interaction: InteractiveInteraction;
  fields: readonly CompiledField[];
  /** The link lifetime in seconds, when the question set one. */
  expiresIn?: number;
  /** Only for a question with `respondents` (an Ask). */
  respondents?: CompiledRespondents;
}
interface CompiledRespondents {
  /** The create body's members besides `interaction`, exactly as given (Sess applies the defaults). */
  body: Omit<CreateAskRequest, 'interaction'>;
  /**
   * Round one as each respondent's Session stores it: the interaction, with Sess's "Your name"
   * field before the first field when `name` is true.
   */
  surface: InteractiveInteraction;
}

/** Sess's respondent name field (`respondents.name: true`), exactly as the runtime adds it. */
const NAME_FIELD = Object.freeze({ name: 'name', label: 'Your name', maxLength: 40 });

/** The shortest link lifetime Sess accepts, in seconds (the ceiling is the plan's). */
export const LINK_LIFETIME_FLOOR_SECONDS = 30;

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function invalid(path: string, problem: string): never {
  // Paths and problems only: caller values never enter the message.
  throw new SessError('configuration', `Invalid question: ${path} ${problem}.`, {
    code: 'INVALID_QUESTION',
    outcome: 'not_sent',
  });
}
/** `fields[0].label` → `/fields/0/label`: the JSON pointer of an input path. */
function pointer(path: string): string {
  return `/${path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .join('/')}`;
}
function tooLong(path: string, limit: number, length: number): never {
  // The value itself never enters the message: only its pointer, the limit and its length, in
  // Sess's own sentences.
  throw new SessError('configuration', lengthMessage(pointer(path), limit, length), {
    code: 'INVALID_QUESTION',
    outcome: 'not_sent',
    field: pointer(path),
    limit,
    length,
  });
}
function safeKey(key: string): string {
  return /^[A-Za-z0-9_]{1,40}$/.test(key) ? key : '?';
}

/** Detached copy of plain JSON data: no accessors, symbols, special objects or deep nesting. */
function plain(value: unknown, path: string, depth = 0): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(path, 'must be a finite number');
    return value;
  }
  if (typeof value !== 'object') return invalid(path, 'must be JSON data');
  if (depth >= LIMITS.depth) invalid(path, 'is nested too deeply');
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) invalid(path, 'must be a plain array');
    const out: Json[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (!descriptor || !('value' in descriptor)) invalid(`${path}[${i}]`, 'must be a plain element');
      out.push(plain(descriptor.value, `${path}[${i}]`, depth + 1));
    }
    return out;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(path, 'must be a plain object');
  if (Object.getOwnPropertySymbols(value).length) invalid(path, 'must not have symbol keys');
  const out: JsonObject = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if (RESERVED.has(key)) invalid(path, 'has a reserved key');
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor) || !descriptor.enumerable) invalid(path, 'must have plain data properties');
    // An optional property given as undefined is omitted, as in request serialization.
    if (descriptor.value === undefined) continue;
    out[key] = plain(descriptor.value, path ? `${path}.${safeKey(key)}` : safeKey(key), depth + 1);
  }
  return out;
}

function object(value: Json | undefined, path: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return invalid(path, 'must be an object');
  return value;
}
function closed(value: JsonObject, path: string, allowed: readonly string[], required: readonly string[]) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) invalid(path, `has an unsupported property "${safeKey(key)}"`);
  for (const key of required) if (!Object.hasOwn(value, key)) invalid(path, `needs "${key}"`);
}
const codePoints = (value: string) => [...value].length;
function text(value: Json | undefined, path: string, max: number): string {
  if (typeof value !== 'string') return invalid(path, 'must be a string');
  if (!value.isWellFormed()) invalid(path, 'must be well-formed Unicode');
  const length = codePoints(value);
  if (length > max) tooLong(path, max, length);
  if (length < 1) invalid(path, `must be 1–${max} characters`);
  if (!/\S/.test(value)) invalid(path, 'must not be blank');
  if (CONTROL.test(value)) invalid(path, 'contains control or bidirectional override characters');
  return value;
}
function finite(value: Json | undefined, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return invalid(path, 'must be a finite number');
  return value;
}

/** Whether `value` is valid for the field: a proposal before creation or an accepted value after. */
function validValue(field: CompiledField, value: unknown): boolean {
  switch (field.type) {
    case 'text':
      // The runtime bounds a string field without maxLength to 4000 code points.
      return typeof value === 'string' && value.isWellFormed() && codePoints(value) <= LIMITS.textMax;
    case 'number':
    case 'integer':
    case 'rating':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (field.type === 'number' || Number.isInteger(value)) &&
        (field.minimum === undefined || value >= field.minimum) &&
        (field.maximum === undefined || value <= field.maximum)
      );
    case 'boolean':
      return typeof value === 'boolean';
    case 'choice':
      return typeof value === 'string' && field.options!.includes(value);
    case 'multi_choice':
      return (
        Array.isArray(value) &&
        value.every((item) => typeof item === 'string' && field.options!.includes(item)) &&
        new Set(value).size === value.length
      );
  }
}

function compileField(raw: Json, path: string, names: Set<string>) {
  const f = object(raw, path);
  closed(
    f,
    path,
    [
      'name',
      'label',
      'type',
      'required',
      'options',
      'default',
      'multiline',
      'minimum',
      'maximum',
      'max',
      'low',
      'high',
    ],
    ['name', 'label', 'type'],
  );
  if (typeof f.name !== 'string' || !FIELD_NAME.test(f.name) || RESERVED.has(f.name))
    invalid(`${path}.name`, 'must match ^[a-z][a-z0-9_]{0,63}$');
  const name = f.name;
  if (names.has(name)) invalid(`${path}.name`, 'duplicates another field name');
  names.add(name);
  const label = text(f.label, `${path}.label`, LIMITS.label);
  const type = f.type as AskType;
  if (!TYPES.includes(type)) invalid(`${path}.type`, `must be one of ${TYPES.join(', ')}`);
  const choice = type === 'choice' || type === 'multi_choice';
  if (choice !== (f.options !== undefined))
    invalid(
      `${path}.options`,
      choice ? 'is required for choice fields' : 'is only allowed for choice fields',
    );
  if (f.multiline !== undefined && type !== 'text') invalid(`${path}.multiline`, 'is only allowed for text');
  if ((f.minimum !== undefined || f.maximum !== undefined) && type !== 'number' && type !== 'integer')
    invalid(path, 'minimum/maximum are only allowed for number and integer');
  if ((f.max !== undefined || f.low !== undefined || f.high !== undefined) && type !== 'rating')
    invalid(path, 'max/low/high are only allowed for rating');
  for (const key of ['required', 'multiline'] as const)
    if (f[key] !== undefined && typeof f[key] !== 'boolean') invalid(`${path}.${key}`, 'must be a boolean');
  const required = f.required === undefined ? type !== 'boolean' : f.required === true;
  const compiled: CompiledField = { name, type, required };
  let schema: FieldSchema;
  let rating: { low?: string; high?: string } | undefined;
  switch (type) {
    case 'rating': {
      const max = f.max === undefined ? RATING.default : f.max;
      if (typeof max !== 'number' || !Number.isInteger(max) || max < RATING.min || max > RATING.max)
        invalid(`${path}.max`, `must be a whole number from ${RATING.min} to ${RATING.max}`);
      compiled.minimum = 1;
      compiled.maximum = max;
      // Sess's rating: exactly this schema, and the end labels only when given.
      schema = { type: 'integer', minimum: 1, maximum: max };
      rating = {
        ...(f.low !== undefined ? { low: text(f.low, `${path}.low`, LIMITS.ratingLabel) } : {}),
        ...(f.high !== undefined ? { high: text(f.high, `${path}.high`, LIMITS.ratingLabel) } : {}),
      };
      break;
    }
    case 'text':
      schema = { type: 'string' };
      break;
    case 'number':
    case 'integer': {
      const minimum = f.minimum === undefined ? undefined : finite(f.minimum, `${path}.minimum`);
      const maximum = f.maximum === undefined ? undefined : finite(f.maximum, `${path}.maximum`);
      if (minimum !== undefined && maximum !== undefined && minimum > maximum)
        invalid(`${path}.minimum`, 'must not exceed maximum');
      if (minimum !== undefined) compiled.minimum = minimum;
      if (maximum !== undefined) compiled.maximum = maximum;
      schema = {
        type,
        ...(minimum !== undefined ? { minimum } : {}),
        ...(maximum !== undefined ? { maximum } : {}),
      };
      break;
    }
    case 'boolean':
      schema = { type: 'boolean' };
      break;
    case 'choice':
    case 'multi_choice': {
      const options = f.options;
      if (!Array.isArray(options) || options.length < 1 || options.length > LIMITS.options)
        invalid(`${path}.options`, `must list 1–${LIMITS.options} options`);
      const values = options.map((option, i) => text(option, `${path}.options[${i}]`, LIMITS.option));
      if (new Set(values).size !== values.length) invalid(`${path}.options`, 'must be unique');
      compiled.options = Object.freeze([...values]);
      schema =
        type === 'choice'
          ? { type: 'string', enum: values }
          : { type: 'array', items: { type: 'string', enum: [...values] }, uniqueItems: true };
      break;
    }
  }
  if (f.default !== undefined && !validValue(compiled, f.default))
    invalid(`${path}.default`, 'is not a valid value for this field');
  const component: SurfaceComponent = {
    type: 'field',
    name,
    label,
    required,
    schema,
    ...(f.multiline !== undefined ? { multiline: f.multiline as boolean } : {}),
    ...(rating !== undefined ? { rating } : {}),
    ...(f.default !== undefined ? { value: f.default } : {}),
  };
  return { component, compiled: Object.freeze(compiled) };
}

/**
 * The one deterministic simple-field compiler: validates a question locally, without network,
 * credential or clock access, and expands it into the ordinary interactive Surface.
 */
export function compileAsk(input: unknown): CompiledAsk {
  const a = object(plain(input, ''), 'input');
  closed(
    a,
    'input',
    ['question', 'details', 'fields', 'submit_label', 'expires_in', 'respondents'],
    ['question', 'fields'],
  );
  if (a.respondents !== undefined && a.expires_in !== undefined)
    invalid('expires_in', 'is for one person’s link; with respondents, use respondents.expires_in');
  const expiresIn = a.expires_in;
  if (
    expiresIn !== undefined &&
    (typeof expiresIn !== 'number' ||
      !Number.isSafeInteger(expiresIn) ||
      expiresIn < LINK_LIFETIME_FLOOR_SECONDS)
  )
    invalid('expires_in', `must be a whole number of seconds, at least ${LINK_LIFETIME_FLOOR_SECONDS}`);
  const title = text(a.question, 'question', LIMITS.question);
  const details = a.details === undefined ? undefined : text(a.details, 'details', LIMITS.details);
  const submit =
    a.submit_label === undefined ? 'Send' : text(a.submit_label, 'submit_label', LIMITS.submitLabel);
  const fields = a.fields;
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > LIMITS.fields)
    invalid('fields', `must contain 1–${LIMITS.fields} fields`);
  const components: SurfaceComponent[] = [];
  if (details !== undefined) components.push({ type: 'text', text: details });
  const names = new Set<string>();
  const compiled: CompiledField[] = [];
  fields.forEach((field, i) => {
    const result = compileField(field, `fields[${i}]`, names);
    components.push(result.component);
    compiled.push(result.compiled);
  });
  const interaction: InteractiveInteraction = {
    mode: 'interactive',
    title,
    source: { kind: 'sess_surface', components },
    actions: [{ id: 'submit', label: submit, intent: 'submit' }],
  };
  if (Buffer.byteLength(JSON.stringify(interaction), 'utf8') > SURFACE_LIMIT_BYTES)
    invalid('input', `exceeds the ${SURFACE_LIMIT_BYTES}-byte Surface limit`);
  if (a.respondents === undefined)
    return {
      interaction,
      fields: Object.freeze(compiled),
      ...(expiresIn !== undefined ? { expiresIn: expiresIn as number } : {}),
    };
  const respondents = compileRespondents(a.respondents, names);
  const named = respondents.respondents.name === true;
  return {
    interaction,
    fields: Object.freeze(
      named
        ? [Object.freeze({ name: NAME_FIELD.name, type: 'text', required: true } as const), ...compiled]
        : compiled,
    ),
    respondents: {
      body: respondents,
      surface: named ? withNameField(interaction) : interaction,
    },
  };
}

function lifetime(value: Json | undefined, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < LINK_LIFETIME_FLOOR_SECONDS)
    invalid(path, `must be a whole number of seconds, at least ${LINK_LIFETIME_FLOOR_SECONDS}`);
  return value;
}

/** `respondents`: the floor of `max` and of each lifetime is checked here; every ceiling is the plan's. */
function compileRespondents(raw: Json, names: ReadonlySet<string>): Omit<CreateAskRequest, 'interaction'> {
  const r = object(raw, 'respondents');
  closed(r, 'respondents', ['max', 'name', 'expires_in', 'respondent_expires_in', 'auto_complete'], ['max']);
  if (typeof r.max !== 'number' || !Number.isSafeInteger(r.max) || r.max < ASK_RESPONDENTS_FLOOR)
    invalid('respondents.max', `must be a whole number, at least ${ASK_RESPONDENTS_FLOOR}`);
  for (const key of ['name', 'auto_complete'] as const)
    if (r[key] !== undefined && typeof r[key] !== 'boolean')
      invalid(`respondents.${key}`, 'must be a boolean');
  if (r.name === true && names.has(NAME_FIELD.name))
    invalid('respondents.name', 'adds a field named "name"; rename the field that has it');
  const expiresIn = lifetime(r.expires_in, 'respondents.expires_in');
  const respondentExpiresIn = lifetime(r.respondent_expires_in, 'respondents.respondent_expires_in');
  // Only what was given is sent: Sess applies the decision's defaults (no name field, the plan's
  // lifetime, what remains of the Ask, auto-complete).
  return {
    respondents: { max: r.max, ...(r.name !== undefined ? { name: r.name as boolean } : {}) },
    ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
    ...(respondentExpiresIn !== undefined ? { respondent_expires_in: respondentExpiresIn } : {}),
    ...(r.auto_complete !== undefined ? { auto_complete: r.auto_complete as boolean } : {}),
  };
}

/** Sess's "Your name" field, before the first field of round one (the runtime's own insertion). */
function withNameField(interaction: InteractiveInteraction): InteractiveInteraction {
  const components = interaction.source.components;
  const at = components.findIndex((c) => c.type === 'field');
  const next = [...components];
  next.splice(at < 0 ? next.length : at, 0, {
    type: 'field',
    name: NAME_FIELD.name,
    label: NAME_FIELD.label,
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: NAME_FIELD.maxLength },
  });
  return { ...interaction, source: { ...interaction.source, components: next } };
}

/**
 * Checks verified answer data against the compiled fields and returns a frozen copy in field
 * order. It follows the runtime decoding: a checkbox is always present, a multiple choice is
 * always a list, and an empty optional value is absent.
 */
export function checkAnswer(
  fields: readonly CompiledField[],
  data: unknown,
): Readonly<Record<string, unknown>> {
  const mismatch = () =>
    new SessError('protocol', 'The verified answer does not match the question’s fields.', {
      code: 'INVALID_RESPONSE',
    });
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw mismatch();
  const source = data as Record<string, unknown>;
  const known = new Set(fields.map((f) => f.name));
  for (const key of Object.keys(source)) if (!known.has(key)) throw mismatch();
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (!Object.hasOwn(source, field.name)) {
      if (field.required || field.type === 'boolean' || field.type === 'multi_choice') throw mismatch();
      continue;
    }
    const value = source[field.name];
    if (!validValue(field, value) || value === '') throw mismatch();
    out[field.name] = Array.isArray(value) ? Object.freeze([...value]) : value;
  }
  return Object.freeze(out);
}

/** The replay identity of the completion, saved before its first dispatch. */
interface Completion {
  eventId: string;
  ifMatch: string;
  idempotencyKey: string;
  uncertain: boolean;
  /** The agent's result the completion carries, when a result function gave one. */
  result?: AgentResult;
}

class Handle<T> implements AskHandle<T> {
  readonly sessionId: string;
  readonly revision: number;
  readonly expiresAt: string | null;
  #link: string;
  #sessions: Sessions;
  #receipts: ReceiptResource;
  #expectedWorkspaceId: string | undefined;
  #fields: readonly CompiledField[];
  #surface: string;
  #result: { value: T } | undefined;
  #settling: Promise<T> | undefined;
  #completion: Completion | undefined;
  /** What a result function returned for the answer: kept, so the work never runs twice. */
  #given: { result: AgentResult | undefined } | undefined;

  constructor(context: {
    sessionId: string;
    revision: number;
    expiresAt: string | null;
    link: string;
    sessions: Sessions;
    receipts: ReceiptResource;
    expectedWorkspaceId: string | undefined;
    compiled: CompiledAsk;
  }) {
    this.sessionId = context.sessionId;
    this.revision = context.revision;
    this.expiresAt = context.expiresAt;
    this.#link = context.link;
    this.#sessions = context.sessions;
    this.#receipts = context.receipts;
    this.#expectedWorkspaceId = context.expectedWorkspaceId;
    this.#fields = context.compiled.fields;
    // The runtime stores the interaction with its only response policy.
    this.#surface = canonicalJson({ ...context.compiled.interaction, response_policy: 'first' });
    this.answer = this.answer.bind(this);
    // Bound like `answer`, and not enumerable: the handle lists the members it always has.
    Object.defineProperty(this, 'progress', { value: this.progress.bind(this), enumerable: false });
    Object.freeze(this);
  }

  get link(): string {
    return this.#link;
  }

  async progress(options?: RequestOptions): Promise<AskProgress> {
    const s = (await this.#sessions.retrieveStatus(this.sessionId, options)).data;
    return Object.freeze({
      status: s.status,
      revision: s.revision,
      answeredRevision: s.answered_revision,
      currentAnswered: s.answered_revision === s.revision,
      linkState: s.link_state,
    });
  }

  async answer(options: AskAnswerOptions<T> = {}): Promise<T> {
    if (!options || typeof options !== 'object')
      throw new SessError('configuration', 'answer options must be an object.', { outcome: 'not_sent' });
    const { timeoutMs, intervalMs, signal, result: resultFor } = options;
    if (resultFor !== undefined && typeof resultFor !== 'function')
      throw new SessError('configuration', 'answer options result must be a function.', {
        outcome: 'not_sent',
      });
    if (this.#result) return this.#result.value;
    const waited = await this.#sessions.waitForResponse(this.sessionId, {
      revision: this.revision,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    // Another call may have settled this handle during the wait.
    const settled = this.#result as { value: T } | undefined;
    if (settled) return settled.value;
    // One logical settlement per handle, shared by concurrent callers. It is not bound to the
    // signal of any caller: an abort ends only that local wait.
    this.#settling ??= this.#settle(waited.response, resultFor).finally(() => {
      this.#settling = undefined;
    });
    if (!signal) return this.#settling;
    try {
      return await withSignal(this.#settling, signal);
    } catch (error) {
      if (signal.aborted)
        throw new SessError('aborted', 'Waiting for the answer was aborted. The Session remains available.', {
          sessionId: this.sessionId,
          revision: this.revision,
        });
      throw error;
    }
  }

  async #settle(accepted: AcceptedResponse, resultFor: AskAnswerOptions<T>['result']): Promise<T> {
    const verified = await this.#receipts.verifyResponse({
      sessionId: this.sessionId,
      response: accepted,
      ...(this.#expectedWorkspaceId !== undefined ? { expectedWorkspaceId: this.#expectedWorkspaceId } : {}),
    });
    const response = verified.response;
    if (
      response.event_id !== accepted.event_id ||
      response.revision !== this.revision ||
      response.action_id !== 'submit' ||
      verified.surface.id !== this.sessionId ||
      verified.surface.revision !== this.revision ||
      canonicalJson(verified.surface.interaction) !== this.#surface
    )
      throw new SessError('receipt_verification', 'The verified answer is not bound to this question.', {
        code: 'RECORD_BINDING_MISMATCH',
      });
    const value = checkAnswer(this.#fields, response.data) as T;
    await this.#complete(response.event_id, value, resultFor);
    this.#result = { value };
    return value;
  }

  /**
   * Completed at exactly this revision, still retaining exactly this accepted event, and, once a
   * result function has given its result, holding exactly that result (none when it gave none).
   * Without a result function nothing about the result is checked, as before.
   */
  #completedHere(session: InteractiveSession, eventId: string): boolean {
    return (
      session.status === 'completed' &&
      session.revision === this.revision &&
      session.responses.some((r) => r.event_id === eventId && r.revision === this.revision) &&
      (this.#given === undefined ||
        canonicalJson(session.result ?? null) === canonicalJson(this.#given.result ?? null))
    );
  }

  #notConfirmed(outcome?: 'unknown'): SessError {
    return new SessError('protocol', 'Completion was not confirmed at the answered revision.', {
      code: 'INVALID_RESPONSE',
      operation: 'sessions.complete',
      ...(outcome ? { outcome } : {}),
    });
  }

  async #complete(
    eventId: string,
    value: T,
    resultFor: AskAnswerOptions<T>['result'] | undefined,
  ): Promise<void> {
    if (this.#completion && this.#completion.eventId !== eventId)
      throw new SessError('receipt_verification', 'A different answer was already used for this question.', {
        code: 'RECORD_BINDING_MISMATCH',
      });
    // Currentness after verification: a historically valid answer alone does not allow progression.
    const current = await this.#sessions.retrieve(this.sessionId);
    const session = current.data;
    if (!isInteractiveSession(session))
      throw this.#ended('NOT_INTERACTIVE', 'A display Session has no accepted human responses.');
    if (this.#completedHere(session, eventId)) {
      // Completed elsewhere before a result function ran: its work and result were never part of
      // this completion, so it is not confirmed.
      if (this.#given === undefined && resultFor !== undefined && !this.#completion)
        throw this.#notConfirmed();
      return;
    }
    const retained = session.responses.some((r) => r.event_id === eventId && r.revision === this.revision);
    if (!retained || session.revision !== this.revision || session.status !== 'responded')
      throw this.#ended('REVISION_SUPERSEDED', 'The answered revision is no longer the current step.');
    // The work runs once the answer is verified and still the current step, before the first
    // completion is sent, and at most once: its result is kept and every replay sends it again.
    if (this.#given === undefined && !this.#completion && resultFor !== undefined) {
      const returned = await resultFor(value);
      this.#given = {
        result: returned === undefined ? undefined : (snapshotJson(returned) as AgentResult),
      };
    }
    const given = this.#given?.result;
    // Saved before the first dispatch and replayed after any uncertainty: never a fresh identity.
    this.#completion ??= {
      eventId,
      ifMatch: current.meta.etag,
      idempotencyKey: `sess-ask:${randomUUID()}`,
      uncertain: false,
      ...(given !== undefined ? { result: given } : {}),
    };
    const pending = this.#completion;
    let result: Awaited<ReturnType<Sessions['complete']>>;
    try {
      result = await this.#sessions.complete(this.sessionId, {
        ifMatch: pending.ifMatch,
        idempotencyKey: pending.idempotencyKey,
        ...(pending.result !== undefined ? { result: pending.result } : {}),
      });
    } catch (error) {
      if (error instanceof SessError && error.code === 'SESSION_COMPLETED') {
        // Already completed: confirmed only by reading it back at this revision with this event
        // (and the result given).
        const readback = await this.#sessions.retrieve(this.sessionId);
        if (isInteractiveSession(readback.data) && this.#completedHere(readback.data, eventId)) return;
        throw error;
      }
      // A definite rejection of an identity that was never uncertain wrote nothing; anything else
      // keeps the identity for an exact replay on the next call.
      if (error instanceof SessError && error.outcome === 'rejected' && !pending.uncertain)
        this.#completion = undefined;
      else pending.uncertain = true;
      throw error;
    }
    // Sess took this very completion, whatever of the Session it returned can be read here.
    const { data } = result;
    if ('unreadable' in data ? data.revision !== this.revision : !this.#completedHere(data, eventId)) {
      pending.uncertain = true;
      throw this.#notConfirmed('unknown');
    }
  }

  #ended(code: string, message: string): SessError {
    return new SessError('wait_ended', message, { code, sessionId: this.sessionId, revision: this.revision });
  }

  /** The private link is omitted from serialization and inspection. */
  toJSON(): object {
    return { sessionId: this.sessionId, revision: this.revision };
  }

  [inspect.custom](): object {
    return this.toJSON();
  }
}

/** At most this many respondents' receipts are verified at once during one read. */
const VERIFY_CONCURRENCY = 4;

class RespondentsHandle<T> implements AskRespondentsHandle<T> {
  readonly askId: string;
  readonly max: number;
  readonly expiresAt: string;
  #link: string;
  #asks: Asks;
  #sessions: Sessions;
  #receipts: ReceiptResource;
  #expectedWorkspaceId: string | undefined;
  #fields: readonly CompiledField[];
  #surface: string;
  /** Answers already verified, by Session and event, with the exact accepted record they came from. */
  #verified = new Map<string, { record: string; value: T }>();

  constructor(context: {
    created: CreateAskResponse;
    asks: Asks;
    sessions: Sessions;
    receipts: ReceiptResource;
    expectedWorkspaceId: string | undefined;
    compiled: CompiledAsk;
  }) {
    this.askId = context.created.id;
    this.max = context.created.max;
    this.expiresAt = context.created.action_expires_at;
    this.#link = context.created.human_url;
    this.#asks = context.asks;
    this.#sessions = context.sessions;
    this.#receipts = context.receipts;
    this.#expectedWorkspaceId = context.expectedWorkspaceId;
    this.#fields = context.compiled.fields;
    // Each respondent's Session stores round one with its only response policy.
    this.#surface = canonicalJson({ ...context.compiled.respondents!.surface, response_policy: 'first' });
    this.read = this.read.bind(this);
    this.close = this.close.bind(this);
    this.progress = this.progress.bind(this);
    this.readRevision = this.readRevision.bind(this);
    Object.freeze(this);
  }

  get link(): string {
    return this.#link;
  }

  async read(options: AskReadOptions = {}): Promise<AskRead<T>> {
    if (!options || typeof options !== 'object')
      throw new SessError('configuration', 'read options must be an object.', { outcome: 'not_sent' });
    const page = (await this.#asks.retrieve(this.askId, options)).data;
    const signal = options.signal;
    const respondents: AskRespondent<T>[] = new Array(page.sessions.length);
    let next = 0;
    const work = async () => {
      while (next < page.sessions.length) {
        const index = next++;
        const record = page.sessions[index]!;
        respondents[index] = Object.freeze({
          sessionId: record.id,
          status: record.status,
          revision: record.revision,
          startedAt: record.started_at,
          completedAt: record.completed_at,
          answer: await this.#answer(record, signal),
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, page.sessions.length) }, work));
    return Object.freeze({
      ...summary(page),
      respondents: Object.freeze(respondents),
      nextCursor: page.next_cursor,
    });
  }

  async progress(options?: RequestOptions): Promise<AskRespondentsProgress> {
    const ask = (await this.#asks.retrieveStatus(this.askId, options)).data;
    return Object.freeze({
      ...summary(ask),
      respondents: Object.freeze(
        ask.sessions.map((s) =>
          Object.freeze({
            sessionId: s.session_id,
            status: s.status,
            revision: s.revision,
            answeredRevision: s.answered_revision,
            currentAnswered: s.status === 'purged' ? null : s.answered_revision === s.revision,
            linkState: s.link_state,
          }),
        ),
      ),
      notListed: ask.counts.started - ask.sessions.length,
    });
  }

  async close(options?: RequestOptions): Promise<AskClosed> {
    return summary((await this.#asks.close(this.askId, options)).data);
  }

  async readRevision(
    sessionId: string,
    revision: number,
    options: RequestOptions = {},
  ): Promise<AskRespondentRevision> {
    if (typeof sessionId !== 'string' || !sessionPattern.test(sessionId))
      throw new SessError('configuration', 'sessionId must be a respondent’s Session ID, as listed.', {
        outcome: 'not_sent',
      });
    if (!Number.isSafeInteger(revision) || revision < 1)
      throw new SessError('configuration', 'revision must be a whole number, at least 1.', {
        outcome: 'not_sent',
      });
    const ask = (await this.#asks.retrieveStatus(this.askId, options)).data;
    const listed = ask.sessions.find((s) => s.session_id === sessionId);
    if (!listed)
      throw new SessError(
        'api',
        ask.counts.started > ask.sessions.length
          ? 'This Ask does not list that respondent: either they are not in it, or a receipt of theirs is restricted. Nothing of theirs was read.'
          : 'This Ask has no respondent with that Session ID. Nothing of theirs was read.',
        { code: 'RESPONDENT_NOT_LISTED', sessionId },
      );
    const result = (
      state: AskRespondentRevision['state'],
      stands: { revision: number; answered: number | null },
      answer: AskRevisionAnswer | null = null,
    ): AskRespondentRevision =>
      Object.freeze({
        sessionId,
        revision,
        state,
        answer,
        currentRevision: stands.revision,
        answeredRevision: stands.answered,
        currentAnswered: state === 'purged' ? null : stands.answered === stands.revision,
      });
    const stands = { revision: listed.revision, answered: listed.answered_revision };
    if (listed.status === 'purged') return result('purged', stands);
    if (revision > listed.revision) return result('not_published', stands);
    // The answers are read only when this revision may have one.
    if (listed.answered_revision === null || listed.answered_revision < revision)
      return result(
        revision === listed.revision && listed.status === 'active' && listed.link_state !== 'expired'
          ? 'waiting'
          : 'unanswered',
        stands,
      );
    const session = (await this.#sessions.retrieve(sessionId, options)).data;
    const responses = isInteractiveSession(session) ? session.responses : [];
    // Revisions and answers only ever add up, so a Session without what the check already saw is an
    // earlier one: it would hide the newer request or the latest answer. A later one is fine.
    if (session.revision < listed.revision || !responses.some((r) => r.revision === listed.answered_revision))
      throw new SessError(
        'protocol',
        'The Session read is older than the progress already seen for it. No answer is returned; read the revision again.',
        { code: 'INVALID_RESPONSE', sessionId, revision },
      );
    const now = { revision: session.revision, answered: responses.at(-1)!.revision };
    const accepted = responses.find((r) => r.revision === revision);
    if (!accepted) return result('unanswered', now);
    const { surface, response } = await this.#verify(sessionId, accepted, revision, options);
    if (revision === 1) checkAnswer(this.#fields, response.data);
    return result(
      'answered',
      now,
      Object.freeze({
        question: surface.interaction,
        actionId: response.action_id,
        data: response.data,
        eventId: response.event_id,
        acceptedAt: response.accepted_at,
      }),
    );
  }

  /** An accepted answer, verified by its receipt and bound to its revision; round one to this question. */
  async #verify(
    sessionId: string,
    accepted: AcceptedResponse,
    revision: number,
    options: RequestOptions,
  ): Promise<DeepReadonly<VerifiedResponse>> {
    const verified = await this.#receipts.verifyResponse(
      {
        sessionId,
        response: accepted,
        ...(this.#expectedWorkspaceId !== undefined
          ? { expectedWorkspaceId: this.#expectedWorkspaceId }
          : {}),
      },
      options,
    );
    const { response, surface } = verified;
    if (
      response.event_id !== accepted.event_id ||
      response.revision !== revision ||
      surface.id !== sessionId ||
      surface.revision !== revision ||
      (revision === 1 &&
        (response.action_id !== 'submit' || canonicalJson(surface.interaction) !== this.#surface))
    )
      throw new SessError(
        'receipt_verification',
        'A respondent’s verified answer is not bound to this question.',
        {
          code: 'RECORD_BINDING_MISMATCH',
          sessionId,
        },
      );
    return verified;
  }

  /** A respondent's answer to round one, verified by its receipt and bound to this question. */
  async #answer(record: AskRespondentRecord, signal: AbortSignal | undefined): Promise<T | null> {
    const accepted = record.status === 'purged' ? undefined : record.responses.find((r) => r.revision === 1);
    if (!accepted) return null;
    const key = `${record.id}:${accepted.event_id}`;
    const exact = canonicalJson(accepted);
    const known = this.#verified.get(key);
    if (known) {
      if (known.record !== exact)
        throw new SessError('receipt_verification', 'A respondent’s answer changed after it was verified.', {
          code: 'RECORD_BINDING_MISMATCH',
          sessionId: record.id,
        });
      return known.value;
    }
    const { response } = await this.#verify(record.id, accepted, 1, signal ? { signal } : {});
    const value = checkAnswer(this.#fields, response.data) as T;
    this.#verified.set(key, { record: exact, value });
    return value;
  }

  /** The link is omitted from serialization and inspection. */
  toJSON(): object {
    return { askId: this.askId, max: this.max, expiresAt: this.expiresAt };
  }

  [inspect.custom](): object {
    return this.toJSON();
  }
}

function summary(ask: {
  status: AskRead<never>['status'];
  closed_by: AskRead<never>['closedBy'];
  closed_at: string | null;
  counts: AskCounts;
}): AskClosed {
  return Object.freeze({
    status: ask.status,
    closedBy: ask.closed_by,
    closedAt: ask.closed_at,
    counts: Object.freeze({ ...ask.counts, refused: Object.freeze({ ...ask.counts.refused }) }),
  });
}

/** What `ask` needs from the client. */
export interface AskContext {
  sessions: Sessions;
  receipts: ReceiptResource;
  asks: Asks;
  createAsk(body: CreateAskRequest, options: RequestOptions): Promise<ApiResult<CreateAskResponse>>;
}

/**
 * Validates locally, creates once (the link is available before any wait) and returns the handle:
 * one Session for one person, or with `respondents` one Ask for many.
 */
export async function ask<T>(
  context: AskContext,
  input: unknown,
  options: AskOptions = {},
): Promise<AskHandle<T> | AskRespondentsHandle<T>> {
  const { sessions, receipts } = context;
  const compiled = compileAsk(input);
  if (!options || typeof options !== 'object')
    throw new SessError('configuration', 'ask options must be an object.', { outcome: 'not_sent' });
  const { expectedWorkspaceId, ...requestOptions } = options;
  if (
    expectedWorkspaceId !== undefined &&
    (typeof expectedWorkspaceId !== 'string' || !/^[A-Za-z0-9_:-]{1,128}$/.test(expectedWorkspaceId))
  )
    throw new SessError('configuration', 'expectedWorkspaceId must be a trusted workspace identifier.', {
      outcome: 'not_sent',
    });
  if (compiled.respondents) {
    // One Ask, created once with the whole round one; an uncertain outcome is unknown_outcome.
    const created = await context.createAsk(
      { interaction: compiled.interaction, ...compiled.respondents.body },
      requestOptions,
    );
    return new RespondentsHandle<T>({
      created: created.data,
      asks: context.asks,
      sessions,
      receipts,
      expectedWorkspaceId,
      compiled,
    });
  }
  // Creation carries the whole interaction and is attempted once. An uncertain outcome surfaces as
  // the unknown_outcome error of the client and is never retried here.
  const created = await sessions.create(
    {
      interaction: compiled.interaction,
      ...(compiled.expiresIn !== undefined ? { expires_in: compiled.expiresIn } : {}),
    },
    requestOptions,
  );
  return new Handle<T>({
    sessionId: created.data.id,
    revision: created.data.revision,
    expiresAt: typeof created.data.action_expires_at === 'string' ? created.data.action_expires_at : null,
    link: created.data.human_url,
    sessions,
    receipts,
    expectedWorkspaceId,
    compiled,
  });
}
