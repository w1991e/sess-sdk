// sess_complete's words for closing a group early (close_group), in one place.
//
// SIGNED, 19 December 2026, as wording, with the signer's changes: the description's group
// paragraph, the argument lines, the notes, every message in CLOSE_GROUP_MESSAGES and the title
// below, which takes the place of "Finish the Sess exchange" now that closing a group ships. The
// private exchange's sentences of the description are the signed ones, unchanged. Change a word
// only here, and only with a new signature; the tool, its refusals and the tests read them from
// this file.
//
// Two rules for every line: closing a group keeps every accepted answer and reads none of them;
// and "Nothing was sent" only where no request left the connector.

/**
 * Signed. sess_complete's title (and annotation title) now that closing a group is one of its two
 * actions. It replaces "Finish the Sess exchange", which named only the private exchange, since a
 * host's consent page shows the title beside a destructive action that can also close a group.
 */
export const COMPLETE_TITLE = 'Finish an exchange or close a group';

/** sess_complete's description: the signed private sentences, then the signed group paragraph. */
export const COMPLETE_PRIVATE_DESCRIPTION =
  'Required once you are done with the person’s answer: until you call it, their page keeps waiting for your next step. ' +
  'It closes the page to new answers and does not delete what was given. ' +
  // Signed 25 December 2026.
  "Once the completion is confirmed, this server drops the answer's contents and keeps which action was chosen. " +
  'Call it after you have checked the answer and confirm the completed state. ' +
  'If the outcome is unknown, repeat the identical call.';

/** Signed. The group paragraph of sess_complete's description. */
export const CLOSE_GROUP_DESCRIPTION =
  'To close a group early (a handle from sess_ask with respondents), pass that handle and close_group: true, and nothing else. ' +
  'Do it only when your owner clearly asks you to close the group now; never to tidy up, and never because the answers look complete. ' +
  'It cannot be undone: no one new can start, and anyone who started but has not answered can no longer send an answer. ' +
  'Answers already accepted are kept; read them with sess_response. ' +
  'If the group had already closed itself, because it was full or its deadline passed, nothing changes and the result says so. ' +
  'If the outcome is unknown, make the identical call once more.';

export const COMPLETE_DESCRIPTION = `${COMPLETE_PRIVATE_DESCRIPTION}\n\n${CLOSE_GROUP_DESCRIPTION}`;

/** Signed. The lines of the arguments. */
export const CLOSE_GROUP_FIELD_LINES = {
  handle: 'Opaque handle from sess_request, or with close_group from sess_ask with respondents.',
  close_group:
    'true to close the group of a handle from sess_ask with respondents now, only when your owner clearly asks. Give it with handle only.',
  note: 'Only after close_group: what closing did, in a sentence or two.',
} as const;

/** The counts a close returns (Sess's AskCloseResponse counts). */
export interface CloseCounts {
  started: number;
  answered: number;
}

/** Signed. What the result says after a close, by what closed the group. A start is never a person. */
export function closeGroupNote(closedBy: 'owner' | 'max' | 'deadline', counts: CloseCounts): string {
  const exchanges = counts.started === 1 ? 'exchange' : 'exchanges';
  const tally = `${counts.started} ${exchanges} started and ${counts.answered} answered.`;
  if (closedBy === 'owner')
    return `The group is closed. No one new can start, and exchanges started but not answered have ended. Accepted answers are kept: ${tally} Read them with sess_response.`;
  if (closedBy === 'deadline')
    return `The group had already closed itself: its deadline passed, so no more answers can come. Nothing was changed. ${tally} Read the answers with sess_response.`;
  return counts.started > counts.answered
    ? `The group had already closed itself: every place was taken. Nothing was changed. ${tally} Some who started may still be answering: read their answers with sess_response later.`
    : `The group had already closed itself: every place was taken. Nothing was changed. ${tally} Read the answers with sess_response.`;
}

/** Signed. sess_complete's refusals and uncertain outcome for close_group. */
export const CLOSE_GROUP_MESSAGES = {
  notConfigured:
    'This Sess MCP server cannot close a group: its Sess SDK has no Ask close. Update @sess.si/mcp. Nothing was sent.',
  notGroup:
    'This handle is one person’s exchange, not a group: close_group takes a handle from sess_ask with respondents. To finish this exchange, call sess_complete with its expected_revision and response_event_id instead. Nothing was sent.',
  notFound:
    'This connection cannot close that group: Sess does not know it as an Ask this connection may close. Nothing was closed. Do not repeat the call; tell your owner.',
  accessEnded:
    'Sess refused this connection’s access, so the group was not closed. Tell your owner: they may need to connect Sess again in their agent’s settings, or, on a server they run, check its API key.',
  suspended: 'This workspace is switched off, so the group was not closed. Tell your owner.',
  notAllowed: 'Sess refused to let this connection close the group, so it was not closed. Tell your owner.',
  rateLimited:
    'Sess asked for fewer calls for now, so the group was not closed. Make the same call again shortly.',
  refused: (code: string | undefined) =>
    `Sess refused to close the group${code ? ` (${code})` : ''}, so it was not closed. Tell your owner.`,
  unknown:
    'Sess did not confirm the close, so the group may or may not be closed. Make the identical sess_complete call once more: it closes nothing twice and returns the same outcome.',
} as const;
