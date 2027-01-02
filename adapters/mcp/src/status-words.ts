// The words of a progress check (`status: true` on sess_response and sess_read_run) and of one
// respondent's read (`session_id` on sess_response), in one place.
//
// Every line in this file was signed on 2 January 2027, both halves: the wording, at 04:42 UTC, and its
// agent-facing review. A connection lists and returns them only where the installed Sess SDK has the
// status checks (src/status-sdk.ts); on the pinned one it lists and returns none of them, but for
// RUN_NOT_READABLE, which a run's read gives on any SDK.
//
// Rules for every line: a check returns no answer, result, receipt or link; `answered` counts people,
// never revisions; `max` is how many may start, never who was asked; a start, or a run sent to an
// agent, is never called an answer, and `dispatched` says nothing of a participant's; a missing result
// is never said to be a result not given; a live link is timing, never permission to answer; and a
// group's status `closed` is no new starts, never the end of its answers.

/**
 * In place of the signed ASK_READ_RULE (src/tools.ts) in sess_response's description, only where
 * `status` is offered: it tells the group's status `closed` from interaction.state `closed`.
 */
export const GROUP_READ_RULE =
  'For sess_ask with respondents (an Ask), read once without waiting. interaction.ask gives the group’s status, counts and each receipt-checked answer to revision 1 only; its status "closed" means only that no one new can start. ' +
  'A group in interaction.state "waiting" can already have replies. ' +
  'Read it again later for more; interaction.state "closed" means no more will come. ' +
  'sess_publish and a plain sess_complete are refused for an Ask. ' +
  'sess_complete with its handle and close_group: true closes the group early, for good.';

/** The `status` argument of sess_response. */
export const STATUS_ARGUMENT =
  'true, with only the handle, to check progress without reading an answer. For a private exchange: its status, its current revision and the latest revision answered. For a group: its counts and where each respondent stands. It marks nothing as read. To read an answer, call again with revision instead.';

/** Added to STATUS_ARGUMENT where the connection may use inboxes. */
export const INBOX_STATUS_ARGUMENT =
  'Or true with only inbox, to check whether an answer not yet marked read waits there, without reading one.';

/** The lines of sess_response's `progress` for an inbox, only where the connection may use inboxes. */
export const INBOX_STATUS_RESULT = Object.freeze({
  status:
    'active: its address takes visitors. paused: it takes none for now. retired: closed for good. In each, an answer may still wait.',
  answersWaiting:
    'Whether at least one answer there is not yet marked read, including one already read here. A start without an answer, a restricted answer and a deleted one do not count.',
});

/** The lines of sess_response's `progress`. */
export const STATUS_RESULT = Object.freeze({
  progress: 'With status: how far the exchange or group is, with no answer.',
  revision: 'The current revision.',
  answeredRevision: 'The latest revision with an accepted answer, or null. It answers that revision only.',
  currentAnswered:
    'Whether the current revision is answered. false with an answeredRevision: a newer question has no answer. null: the content was deleted.',
  exchangeStatus:
    'active: the current revision waits for an answer. responded: it is answered. completed: finished, and it takes no more answers. purged: the content was deleted.',
  groupStatus:
    'closed: no one new can start. Someone who already started may still answer. It is not interaction.state, where closed means no more answers will come.',
  linkState:
    'Timing only, never permission to answer: a completed exchange can still be live. live: before its deadline. lapsed: past it, but more time can still be asked for. expired: it takes no more answers.',
  max: 'How many can start, not how many were asked.',
  counts: 'answered counts each respondent once, whichever revision they answered.',
  notListed: 'Respondents counted but not listed, because a receipt of theirs is restricted.',
});

/** The `session_id` argument of sess_response. */
export const RESPONDENT_ARGUMENT =
  "Only for a group, with handle and revision: one respondent's session_id, to read their answer to that revision. Unlike status, this can mark their answers as received, a later one included. Without it, a group's read returns each respondent's answer to revision 1.";

/** The lines of sess_response's `respondent`. */
export const RESPONDENT_RESULT = Object.freeze({
  respondent:
    'With session_id: that respondent at the revision asked for. response and question are only ever of that revision.',
  state:
    'answered: response has the answer, checked against its receipt and question. waiting: the current revision, with no answer yet. unanswered: it was never answered and takes no answer now. not_published: there is no such revision yet. purged: the content was deleted.',
});

/** The `status` argument of sess_read_run. */
export const RUN_STATUS_ARGUMENT =
  'With run: true to check the run without reading its result. This server then leaves its own record of the run as it was.';

/** The lines of sess_read_run's `progress`. */
export const RUN_STATUS_RESULT = Object.freeze({
  progress: 'With status: how far the run is, without its result.',
  status:
    'completed, failed, cancelled and expired are final. dispatched: sent to the agent; it does not say whether a participant has answered. unknown: Sess could not confirm the agent received it.',
  hasResult:
    'Whether reading the run now returns a result. false on a completed run does not mean the agent gave none: its result may be restricted.',
});

/** sess_read_run, a read or a check: Sess answers 404 for the run. It is not said which reason it is. */
export const RUN_NOT_READABLE = 'This connection cannot find or read that run.';

const NOTHING_READ = 'No answer was read and nothing was changed.';

/** What a check that could not be made says. */
export const STATUS_MESSAGES = Object.freeze({
  /** This server's own Sess SDK has no status checks. */
  notConfigured: 'This Sess MCP server cannot check progress. Nothing was read or changed.',
  /** Sess says it has no such route. */
  notServed: `This Sess server does not offer progress checks. ${NOTHING_READ}`,
  /** Sess answers an unknown group and a missing route alike. */
  groupNotFound: `This connection or key cannot check that group, or this Sess server does not offer progress checks. ${NOTHING_READ}`,
  /** An unknown inbox and a missing route, alike. */
  inboxNotFound: `This connection or key has no such inbox, or this Sess server does not offer progress checks for inboxes. ${NOTHING_READ}`,
  /** A Sess server without the route refuses a connection's credential there. */
  refused: `Sess refused this check: the connection has ended, or this Sess server does not offer progress checks. ${NOTHING_READ}`,
  /** `session_id` with a private exchange's handle. */
  respondentNeedsGroup:
    "session_id goes with a group's handle. For a private exchange, leave it out. Nothing was read.",
  respondentUnknown: `This group has no respondent with that session_id. ${NOTHING_READ}`,
  /** The group counts someone it does not list. */
  respondentNotListed: `This group does not list that respondent: either they are not in it, or a receipt of theirs is restricted. ${NOTHING_READ}`,
});
