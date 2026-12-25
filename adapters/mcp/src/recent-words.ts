// sess_response's `recent` selector: its words, in one place.
//
// SIGNED, 19 December 2026, as wording, with the signer's change to the result's kind line: the
// description sentences, the argument and result lines and every message. Change a word only here,
// and only with a new signature; the tool, its refusals and the tests read them from this file.
//
// Rules for every line: a listed state is what this server last saw, never the current one; only
// the read of the item the person chose is current; the list never chooses for the person, and
// nothing is read, sent or changed by listing.

/**
 * Signed; its last sentence, "Listing reads nothing from Sess and changes nothing.", removed as signed
 * 25 December 2026. sess_response's description sentences for the selector (before the receipt check).
 */
export const RECENT_RULE =
  'To find an exchange or a group question from an earlier conversation, pass recent: true and leave out handle and revision. ' +
  "You get the ones made through this connection, newest first, ten at a time: each one's handle, kind, when it was created, its revision, and cached_state, what this server last saw at cached_at. " +
  'cached_state is not current: never tell the person something was answered or is still open from the list alone. ' +
  'Show the person the list and ask which one they mean; then call sess_response with that handle and revision, which reads its current state. ' +
  'Never read every item to find one: each read can count toward the plan.';

/** Signed. The `recent` argument's line. */
export const RECENT_ARGUMENT =
  'true to list the exchanges and group questions made through this connection, newest first, without reading any of them. Use it instead of handle and revision.';

/** Signed. The `cursor` argument's line (it is shared with the inbox selector). */
export const CURSOR_ARGUMENT =
  'With inbox, list_inboxes or recent: next_cursor from the page before, to read the next page.';

/** Signed. The result's lines. */
export const RECENT_RESULT = Object.freeze({
  list: 'Exchanges and group questions made through this connection, newest first. Metadata only: no link, question or answer.',
  kind: 'exchange: one private link. group_ask: one link many can answer.',
  createdAt: 'When it was created (UTC).',
  revision: 'The revision to pass to sess_response with this handle.',
  cachedState:
    'What this server last saw, at cached_at. It is not current: call sess_response with the handle and revision for the current state.',
  cachedAt: 'When this server last saw it (UTC).',
});

/** Signed. The refusals of the selector. */
export const RECENT_MESSAGES = Object.freeze({
  /** An older hosted runtime whose store cannot list. */
  notConfigured: 'This Sess server cannot list earlier exchanges. Nothing was read or changed.',
  /** A switched-off workspace (a hosted connection). */
  suspended:
    'This workspace is switched off, so its earlier exchanges cannot be listed now. Nothing was read or changed.',
  /** A cursor this server did not return for recent. */
  badCursor: 'cursor: is not a cursor from recent. Leave it out to start again from the newest.',
  /** The store could not be read. */
  unavailable: 'The earlier exchanges could not be listed just now. Nothing was changed. Try again.',
});
