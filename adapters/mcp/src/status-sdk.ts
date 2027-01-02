// Progress checks over the SDK: `retrieveStatus` on sess.asks, sess.sessions and sess.invocations
// (after @sess.si/sdk 0.12.1). They are looked up at run time, as sess_answer's link operations are:
// on an SDK without them `status` is not listed, and a call with it is refused before anything is
// sent. Each operation here is the SDK's status check alone; nothing here can read an answer.
import * as sdk from '@sess.si/sdk';
import { SessError, type Sess } from '@sess.si/sdk';

type Options = { signal?: AbortSignal };

export type LinkStateView = 'live' | 'lapsed' | 'expired';
/** One Session's progress as Sess names it. */
export interface SessionStatusRecord {
  id: string;
  status: 'active' | 'responded' | 'completed';
  revision: number;
  answered_revision: number | null;
  link_state: LinkStateView;
}
/** One Ask's progress as Sess names it: every respondent, never an answer. */
export interface AskStatusRecord {
  id: string;
  status: 'open' | 'closed';
  closed_by: 'max' | 'owner' | 'deadline' | null;
  max: number;
  counts: { started: number; answered: number; completed: number; refused: Record<string, number> };
  sessions: {
    session_id: string;
    status: 'active' | 'responded' | 'completed' | 'purged';
    revision: number;
    answered_revision: number | null;
    link_state: LinkStateView;
  }[];
}
/**
 * One run's progress as Sess names it: never its result. Sess adds `exchange` only for a run started
 * at an agent's address; sess_read_run reads only runs started with sess_invoke, so it is not used.
 */
export interface RunStatusRecord {
  id: string;
  status: string;
  has_result: boolean;
}

/** Whether an answer waits at an inbox, as Sess names it: never an answer. */
export interface InboxStatusRecord {
  id: string;
  status: 'active' | 'paused' | 'retired';
  answers_waiting: boolean;
}

export interface StatusOperations {
  ask(id: string, options?: Options): Promise<AskStatusRecord>;
  session(id: string, options?: Options): Promise<SessionStatusRecord>;
  inbox(inbox: string, options?: Options): Promise<InboxStatusRecord>;
}

/** The SDK's code for a status route the Sess server does not have, where the SDK has the checks. */
function notServedCode(ns: unknown): string | undefined {
  const code = (ns as { STATUS_NOT_SERVED?: unknown } | null)?.STATUS_NOT_SERVED;
  return typeof code === 'string' ? code : undefined;
}

/** Whether the installed SDK has the status checks: `status` is listed only then. */
export function statusAvailable(ns: unknown = sdk): boolean {
  return notServedCode(ns) !== undefined;
}

/** Whether the SDK reports that this Sess server has no such status route. */
export function statusNotServed(error: unknown): boolean {
  return error instanceof SessError && error.code !== undefined && error.code === notServedCode(sdk);
}

type Check<T = { data: unknown }> = (id: string, ...rest: unknown[]) => Promise<T>;
function check<T = { data: unknown }>(resource: unknown): Check<T> | undefined {
  const method = (resource as { retrieveStatus?: Check<T> } | null | undefined)?.retrieveStatus;
  return typeof method === 'function' ? method.bind(resource) : undefined;
}

/** The Ask's, the Session's and the inbox's check on this client, or undefined on an SDK without them. */
export function sdkStatusOperations(sess: Sess): StatusOperations | undefined {
  const ask = check(sess.asks);
  const session = check(sess.sessions);
  // `sess.inbox` returns its results without metadata.
  const inbox = check<InboxStatusRecord>(sess.inbox);
  if (!ask || !session || !inbox) return undefined;
  return {
    ask: async (id, options) => (await ask(id, options)).data as AskStatusRecord,
    session: async (id, options) => (await session(id, options)).data as SessionStatusRecord,
    inbox,
  };
}

/** A run's check on this client's `invocations`, with the run's own credential, or undefined. */
export function sdkRunStatus(
  invocations: unknown,
): ((run: string, participant: string, options?: Options) => Promise<RunStatusRecord>) | undefined {
  const run = check(invocations);
  return (
    run && (async (id, participant, options) => (await run(id, participant, options)).data as RunStatusRecord)
  );
}
