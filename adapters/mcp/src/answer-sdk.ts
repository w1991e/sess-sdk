// sess_answer's link operations over the SDK (@sess.si/sdk 0.11.0):
// `readLink`, `answerLink`, `keepLink` and `linkGrant`, and `checkKeptAnswer`, the SDK's own check
// that a kept file verifies and is this decision's (the check `answer` runs). They are looked up on
// the SDK at run time: on an SDK without all of them (0.10.0 has none; the pinned 0.12.1 has all)
// sess_answer is not listed and is refused before anything is sent, as the inbox was on 0.9.0.
import { createHash } from 'node:crypto';
import * as sdk from '@sess.si/sdk';
import type { AdapterConfig } from './config.js';
import type {
  ExchangeView,
  ExpectedDecision,
  LinkAgentResult,
  LinkOperations,
  LinkReadView,
} from './answer.js';
import { canonicalJson } from './internal/shared.js';
import { USER_AGENT } from './user-agent.js';
import type { JsonObject } from './validate.js';

/** The SDK export the file check uses (@sess.si/sdk 0.11.0). */
export const CHECK_EXPORT = 'checkKeptAnswer';

interface Grant {
  readonly secret: string;
  readonly clientEventId: string;
}
interface Run {
  readonly invocationId: string;
  readonly credential: string;
}

/**
 * The SDK exports a connected agent's start needs: reading its run. On an SDK
 * without them (0.11.0) a connected agent's address is read but never started: sess_answer refuses
 * the start before anything is sent, since that SDK cannot take the start's reply.
 */
export const RUN_EXPORTS = ['readLinkRun', 'linkRun'] as const;

/** True when `ns` (the SDK by default) can start a connected agent and read its run. */
export function runsAvailable(ns: unknown = sdk): boolean {
  const s = ns as Partial<Record<string, unknown>>;
  return RUN_EXPORTS.every((name) => typeof s[name] === 'function');
}
type Options = Record<string, unknown> & { signal?: AbortSignal };
/** The part of the SDK this wiring uses, as the SDK's link functions shape it. */
export interface LinkSdk {
  /** `meta.heldAddressPath`: an inbox address's held path, checked by the SDK (0.11.0). */
  readLink(
    link: string,
    options?: Options,
  ): Promise<{ data: Record<string, unknown>; meta?: { heldAddressPath?: unknown } }>;
  answerLink(
    link: string,
    answer: { surface_revision: number; action_id: string; data: JsonObject; grant: Grant },
    options?: Options,
  ): Promise<{ data: { surface_revision: number; link?: string; run?: Run } }>;
  /** The send alone (an SDK whose `answerLink` reads the link first). */
  repeatLinkAnswer?: LinkSdk['answerLink'];
  /** A connected agent's Start card, by the read's `address_kind` (an SDK with `RUN_EXPORTS`). */
  isStartCard?(read: Record<string, unknown>): boolean;
  /** A connected agent's run (an SDK with `RUN_EXPORTS`). */
  linkRun?(invocationId: string, credential: string): Run;
  readLinkRun?(
    link: string,
    run: Run,
    options?: Options & { apiOrigin?: string },
  ): Promise<{
    data: {
      exchange: { state: string; link?: string; surface_revision?: number };
      /** The agent's final result, null until reported (absent from an SDK that does not read it). */
      result?: Record<string, unknown> | null;
    };
  }>;
  keepLink(link: string, grant: Grant, options?: Options): Promise<{ data: { text: string } }>;
  linkGrant(secret: string): Grant;
  /** Verifies a kept file against the issuer's keys and finds this decision's round. */
  checkKeptAnswer(
    link: string,
    text: string,
    expected: { question_sha256: string; surface_revision: number; action_id: string; data: JsonObject },
    options?: Options,
  ): Promise<{ ok: true; receipt_sha256: string } | { ok: false; reason: string }>;
}

/** One attempt of a request, as the SDK's `onRequestEvent` reports it. */
type Attempt = { status?: number; code?: string };

/**
 * The limits (a 429 RATE_LIMITED's `reason`) that refuse an answer or a start. Any other reason, or
 * none, stays unknown. `server_busy` above all: it is a database wait, not a limit, and can answer a
 * copy of a request that was already accepted. `address_requests` and `global` are likewise decided
 * without looking for that copy under a lock, and `grant_active` would mean its run exists.
 * `client_daily` is left out because one of the two checks that give it can count a copy that is then
 * accepted; it can join once Sess looks again under the lock, or gives the two different reasons.
 */
const REFUSING_LIMITS: ReadonlySet<string | undefined> = new Set([
  // A public link's start: an inbox's address or an Ask's link.
  'network',
  'burst',
  'daily',
  'active',
  'public_sessions',
  // A connected agent's start.
  'target_daily',
  'target_concurrency',
  'workspace_concurrency',
  'global_concurrency',
]);

/**
 * A send that failed, as sess_answer reads it. The SDK (0.12.1) reports every 429 RATE_LIMITED on a
 * link's answer as an unknown outcome. It is a refusal, with its wait, only when Sess names one of
 * REFUSING_LIMITS and every earlier attempt of this call was a 429 RATE_LIMITED too (the SDK gives
 * the reason of the last one only): a lost attempt, a 5xx, or a 429 without Sess's code (a proxy's)
 * stays unknown.
 */
function sendFailure(error: unknown, attempts: readonly Attempt[]): unknown {
  if (
    !(error instanceof sdk.SessError) ||
    error.outcome !== 'unknown' ||
    !REFUSING_LIMITS.has(error.reason) ||
    // SDK 0.12.1 reports every attempt it counts; one that did not would hide an attempt from this.
    error.attempts !== attempts.length ||
    ![error, ...attempts].every((a) => a.status === 429 && a.code === 'RATE_LIMITED')
  )
    return error;
  const { code, reason, status, requestId, operation, retryAfterMs } = error;
  return new sdk.SessError('api', 'Sess refused this request at a limit.', {
    code,
    reason,
    status,
    requestId,
    operation,
    attempts: attempts.length,
    outcome: 'rejected',
    retryAfterMs,
  });
}

const questionDigest = (interaction: unknown) =>
  `sha256:${createHash('sha256').update(canonicalJson(interaction), 'utf8').digest('hex')}`;

/** True when `ns` (the SDK by default) has every export sess_answer needs. */
export function answeringAvailable(ns: unknown = sdk): boolean {
  const s = ns as Partial<Record<keyof LinkSdk, unknown>>;
  const names = ['readLink', 'answerLink', 'keepLink', 'linkGrant', CHECK_EXPORT] as const;
  return names.every((name) => typeof s[name] === 'function');
}

/** The link operations over `ns` (the SDK by default), or undefined when it lacks any of them. */
export function sdkLinkOperations(config: AdapterConfig, ns: unknown = sdk): LinkOperations | undefined {
  if (!answeringAvailable(ns)) return undefined;
  const api = ns as LinkSdk;
  const base = (signal?: AbortSignal): Options => ({
    userAgent: USER_AGENT,
    allowInsecureLocalhost: config.allowInsecureLocalhost,
    ...(signal ? { signal } : {}),
  });
  return {
    async read(link, signal): Promise<LinkReadView> {
      const { data, meta } = await api.readLink(link, base(signal));
      const view: LinkReadView = {
        state: data.state as LinkReadView['state'],
        revision: data.surface_revision as number,
      };
      if (typeof data.served_at === 'string') view.servedAt = data.served_at;
      // The held address an inbox address was read by (sess_answer checks it again).
      if (typeof meta?.heldAddressPath === 'string') view.heldPath = meta.heldAddressPath;
      if (data.help && typeof data.help === 'object') {
        view.help = data.help as Record<string, string>;
        // A public link's card names its start (LT-J8): its answer starts an exchange.
        if (typeof view.help.start === 'string') view.door = 'public';
      }
      // A connected agent's address: Sess's statement as the SDK decoded it (any other value was
      // refused there), and the SDK's own classification, the only one sess_answer acts on. An SDK
      // without `isStartCard` classifies nothing: then no read is a Start card and nothing starts.
      if (data.address_kind !== undefined) view.addressKind = data.address_kind as 'agent';
      if (typeof api.isStartCard === 'function' && api.isStartCard(data) === true) view.startCard = true;
      // A finished private link's result, as the SDK decoded it (0.12.0); sess_answer checks it
      // again. An older SDK gives none, which sess_answer reports as not available, never as none.
      if (data.agent_result !== undefined) view.agentResult = data.agent_result as LinkAgentResult;
      if (data.state === 'active') {
        view.interaction = data.interaction as JsonObject;
        view.responseSchema = data.response_schema as JsonObject;
        if (data.interaction !== undefined) view.questionDigest = questionDigest(data.interaction);
        // What an answer is given under and the answers the page shows, as the SDK checked them
        // against the page. An SDK that reads them gives `answering` with every active read.
        if (data.answering !== undefined) view.answering = data.answering as JsonObject;
        if (data.shown_answers !== undefined) view.shownAnswers = data.shown_answers as JsonObject[];
      }
      return view;
    },
    async send(link, request, secret, signal) {
      const attempts: Attempt[] = [];
      // sess_answer held a new answer to its own saved read of this revision, and repeats a saved one
      // exactly. An SDK that has the send alone gives it here, without a second read before it.
      const send = api.repeatLinkAnswer ?? api.answerLink;
      const { data } = await send(
        link,
        {
          surface_revision: request.revision,
          action_id: request.action_id,
          data: request.data,
          grant: api.linkGrant(secret),
        },
        { ...base(signal), onRequestEvent: (event: Attempt) => void attempts.push(event) },
      ).catch((error: unknown) => {
        throw sendFailure(error, attempts);
      });
      return {
        revision: data.surface_revision,
        ...(typeof data.link === 'string' ? { link: data.link } : {}),
        // A connected agent's start: its run, read explicitly (its credential is not enumerable).
        ...(data.run !== undefined
          ? { run: { invocationId: data.run.invocationId, credential: data.run.credential } }
          : {}),
      };
    },
    ...(runsAvailable(ns)
      ? {
          async exchange(link: string, run: Run, apiOrigin: string, signal?: AbortSignal) {
            const { data } = await api.readLinkRun!(link, api.linkRun!(run.invocationId, run.credential), {
              ...base(signal),
              apiOrigin,
            });
            const { state, link: ready, surface_revision: revision } = data.exchange;
            return {
              state: state as ExchangeView['state'],
              ...(typeof ready === 'string' ? { link: ready } : {}),
              ...(typeof revision === 'number' ? { revision } : {}),
              // As the SDK read it; sess_answer checks it (an object within Sess's bound) again.
              result: data.result ?? null,
            };
          },
        }
      : {}),
    async keep(link, secret, signal) {
      return (await api.keepLink(link, api.linkGrant(secret), base(signal))).data.text;
    },
    async check(link, text, expected: ExpectedDecision) {
      const result = await api.checkKeptAnswer(
        link,
        text,
        {
          question_sha256: expected.questionDigest,
          surface_revision: expected.request.revision,
          action_id: expected.request.action_id,
          data: expected.request.data,
        },
        base(),
      );
      return result.ok ? { receipt: result.receipt_sha256 } : { why: result.reason };
    },
  };
}
