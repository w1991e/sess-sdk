// Status checks of a no-signup trial, with the trial's own key (`sess_mg_…`). The client's API key is
// never read or sent.
import { SessError } from './errors.js';
import { Transport, pathSegment } from './transport.js';
import { decodeAskStatus, decodeSessionStatus } from './internal/decode.js';
import type { ApiResult, AskStatus, RequestOptions, SessionStatus } from './types.js';

const TRIAL_KEY = /^sess_mg_[A-Za-z0-9_-]{43}$/;

/** The trial's key, checked before anything is sent: an API key is never sent in its place. */
function trialKey(value: unknown): string {
  if (typeof value !== 'string' || !TRIAL_KEY.test(value))
    throw new SessError('configuration', 'trialKey must be the trial key (sess_mg_…) of this trial.', {
      outcome: 'not_sent',
    });
  return value;
}

/** Checks on a no-signup trial, each with the trial's key. They return no answer. */
export class Trials {
  readonly #transport: Transport;
  constructor(transport: Transport) {
    this.#transport = transport;
    Object.freeze(this);
  }

  /**
   * Checks a trial Session without reading its answer, as `sess.sessions.retrieveStatus` does for
   * your own. It calls the status route alone. A 404 `NOT_FOUND` is a Session this key cannot read, or
   * a Sess server that does not offer this check (it answers both alike).
   */
  async retrieveSessionStatus(
    id: string,
    key: string,
    options?: RequestOptions,
  ): Promise<ApiResult<SessionStatus>> {
    const bearer = trialKey(key);
    return this.#transport.request(
      {
        name: 'trials.retrieveSessionStatus',
        method: 'GET',
        path: `/v1/trial/sessions/${pathSegment(id)}/status`,
        status: 200,
        retry: 'safe',
        bearer,
        refusals: {
          '404 NOT_FOUND':
            'Either this trial key cannot read a Session with this ID, or this Sess server does not offer status checks. Nothing else was read.',
        },
        parse: (value) => decodeSessionStatus(value, id),
      },
      options,
    );
  }

  /**
   * Checks a trial's Ask without reading an answer, as `sess.asks.retrieveStatus` does for your own.
   * It takes a key of the trial the Ask belongs to; a key bound to one Session cannot read a group.
   * Its 404 `NOT_FOUND` says as little as the Session's.
   */
  async retrieveAskStatus(id: string, key: string, options?: RequestOptions): Promise<ApiResult<AskStatus>> {
    const bearer = trialKey(key);
    return this.#transport.request(
      {
        name: 'trials.retrieveAskStatus',
        method: 'GET',
        path: `/v1/trial/asks/${pathSegment(id)}/status`,
        status: 200,
        retry: 'safe',
        bearer,
        refusals: {
          '404 NOT_FOUND':
            'Either this trial key cannot read an Ask with this ID, or this Sess server does not offer status checks. Nothing else was read.',
        },
        parse: (value) => decodeAskStatus(value, id),
      },
      options,
    );
  }
}
