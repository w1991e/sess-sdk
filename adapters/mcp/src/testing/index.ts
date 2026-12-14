// @sess.si/mcp/testing: the answer store's contract suite, sess_answer's scenarios and the fakes
// they use, for another AnswerStore implementation (Sess's hosted store) to be held to the same
// tests at the same version. Test code only: it imports vitest, which the consumer provides, and no
// runtime entry (the server, the bin, ./http) imports it.
export * from './fakes.js';
export * from './contract.js';
export * from './scenarios.js';
export {
  newOwnLinkReservation,
  ownLinkDigest,
  ownLinkExpired,
  ownLinkKey,
  decodeOwnLink,
  answerKey,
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
