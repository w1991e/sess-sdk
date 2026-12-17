import { Sess, type AcceptedResponse } from '@sess.si/sdk';
import { verifyDecisionBundle, verifyDecisionReceipt, type ReceiptKeySet } from '@sess.si/sdk/receipts';

/**
 * Exports one accepted answer's decision bundle with the client's API key, then checks it with
 * keys you trust. Share the bundle only when it verifies, and only with those you mean to show it.
 */
export async function exportVerifiedBundle(
  sess: Sess,
  input: { issuer: string; sessionId: string; eventId: string; trustedKeys: ReceiptKeySet },
) {
  const { data: bundle } = await sess.sessions.exportDecisionBundle(input.sessionId, input.eventId);
  const result = await verifyDecisionBundle(bundle, {
    issuer: input.issuer,
    trustedKeys: input.trustedKeys,
    expectedContext: { sessionId: input.sessionId, eventId: input.eventId },
  });
  return { bundle, result };
}

/** The application supplies configuration explicitly; imports do not contact any service. */
export async function verifyAcceptedResponse(
  sess: Sess,
  sessionId: string,
  response: AcceptedResponse,
  expectedWorkspaceId?: string,
) {
  return sess.receipts.verifyResponse({
    sessionId,
    response,
    ...(expectedWorkspaceId ? { expectedWorkspaceId } : {}),
  });
}

/** Explicit keys keep verification offline, including in an archival verifier. */
export async function verifyOffline(input: {
  receipt: string | null;
  issuer: string;
  workspaceId: string;
  sessionId: string;
  response: AcceptedResponse;
  interaction: Parameters<typeof verifyDecisionReceipt>[0]['interaction'];
  trustedKeys: ReceiptKeySet;
}) {
  return verifyDecisionReceipt({
    receipt: input.receipt,
    issuer: input.issuer,
    audience: input.workspaceId,
    expected: {
      sessionId: input.sessionId,
      eventId: input.response.event_id,
      revision: input.response.revision,
      actionId: input.response.action_id,
      acceptedAt: input.response.accepted_at,
    },
    input: input.response.data,
    interaction: input.interaction,
    keys: input.trustedKeys,
  });
}
