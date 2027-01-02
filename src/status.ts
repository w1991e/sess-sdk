// Status checks (`retrieveStatus` on asks, sessions, invocations and the inbox; `sess.trials`). Each
// calls its own status route and no other: where a Sess server does not serve that route yet, the
// check fails and says so. It never makes the full read instead, which could return an answer.
import { SessError } from './errors.js';

/**
 * `SessError.code` of a status check this Sess server does not offer. Nothing else was read.
 * An Ask's, an inbox's or a trial's check gives it only as `NOT_FOUND`, because such a server answers
 * it exactly as it answers an unknown one.
 */
export const STATUS_NOT_SERVED = 'STATUS_NOT_SERVED';

/**
 * Gives the refusal of a server without the route its own code. `absent` is the status and code such
 * a server answers there, and that no server with the route ever answers there.
 */
export async function statusCheck<T>(request: Promise<T>, absent: string): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof SessError) || error.kind !== 'api' || `${error.status} ${error.code}` !== absent)
      throw error;
    throw new SessError('api', 'This Sess server does not offer status checks. Nothing else was read.', {
      code: STATUS_NOT_SERVED,
      status: error.status!,
      ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
      ...(error.operation !== undefined ? { operation: error.operation } : {}),
      ...(error.attempts !== undefined ? { attempts: error.attempts } : {}),
    });
  }
}
