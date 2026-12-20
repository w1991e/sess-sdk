// @sess.si/mcp/testing: the answer store's contract suite, sess_answer's scenarios and the fakes
// they use, for another AnswerStore implementation (Sess's hosted store) to be held to the same
// tests at the same version. Test code only: the caller passes its test API ({ describe, it, expect }
// from vitest), so nothing here imports a test runner at runtime (vitest's types are named in the
// declarations), and no runtime entry (the server, the bin, ./http) imports this.
export * from './fakes.js';
export * from './contract.js';
export * from './scenarios.js';
// sess_invoke's records on a HandleStore (sess-mcp-tools/10), for the hosted handle store too.
export * from './start-contract.js';
// sess_response's `recent` on a HandleStore (its optional `list`), for the hosted handle store too.
export * from './recent-contract.js';
export * from './submissions.js';
export * from './connected.js';
export {
  newOwnLinkReservation,
  ownLinkDigest,
  ownLinkExpired,
  ownLinkKey,
  decodeOwnLink,
  answerKey,
  observeRead,
  commitment,
  freshSecret,
  linkDigest,
  requestDigest,
  settled,
  unresolved,
  MAX_OWN_LINKS,
  MAX_UNRESOLVED_ANSWERS,
  OWN_LINK_RETENTION_MS,
  type AnswerIntentRecord,
  type AnswerStore,
  type LinkReadRecord,
  type OwnLinkRecord,
  type OwnLinkReservation,
} from '../answer-store.js';
