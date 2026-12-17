// What @sess.si/mcp/http promises: its runtime exports, by name, and (L-1069) that the answer
// store's rules it exports are the connector's own, so a hosted store built from this entry applies
// exactly the rules the connector's own stores do. The contract suite runs on such a store: the
// hosted-style store of @sess.si/mcp/testing (src/testing/fakes.ts MemoryAnswerBackend) takes its
// rules only from this entry (tests/answer.test.ts, 'hosted-style store').
import { describe, expect, it } from 'vitest';
import * as store from '../src/answer-store.js';
import * as http from '../src/http.js';
import type {
  AnswerAdmissionRecord,
  AnswerAliasRecord,
  AnswerSaveContext,
  OwnAddressResolution,
  OwnAddresses,
} from '../src/http.js';

/** Every runtime export of ./http, sorted. A change here is a change to the package's promise. */
const HTTP_EXPORTS = [
  'ANSWER_CONSENT_LINE',
  'ANSWER_RECORD_SCHEMA',
  'ANSWER_RETENTION_MS',
  'ANSWER_SCOPE',
  'AUTHORITY_ID_PATTERN',
  'AdapterError',
  'AnswerAliasConflict',
  'AnswerIntentStale',
  'AnswerLockBusy',
  'AnswerReadSpent',
  'AnswerStartSpent',
  'DEFAULT_MAX_BODY_BYTES',
  'DEFAULT_REQUEST_TIMEOUT_MS',
  'MAX_ACTIVE_RECORDS',
  'MAX_OWN_LINKS',
  'MAX_UNRESOLVED_ANSWERS',
  'OWN_LINK_RETENTION_MS',
  'RECORD_SCHEMA',
  'WORKSPACE_ID_PATTERN',
  'admissionExpired',
  'admissionOf',
  'admissionReleased',
  'aliasDecision',
  'aliasKey',
  'aliasOf',
  'answerKey',
  'assertBindingAccess',
  'checkClaimable',
  'claimDecision',
  'createSessMcpHttpHandler',
  'decodeAdmission',
  'decodeAlias',
  'decodeAnswerIntent',
  'decodeLinkRead',
  'decodeOwnLink',
  'decodeRecord',
  'generateHandle',
  'grantBinding',
  'isStoreError',
  'mergeOwnMark',
  'ownLinkDigest',
  'ownLinkExpired',
  'ownLinkKey',
  'readKey',
  'readSaveAllowed',
  'readSaveRecord',
  'unresolved',
  'updateAllowed',
];

/** L-1069: the answer store's rules and errors a hosted store needs, beyond those of 0.10. */
const STORE_RULES_0_11 = [
  'AnswerAliasConflict',
  'AnswerStartSpent',
  'admissionExpired',
  'admissionOf',
  'admissionReleased',
  'aliasDecision',
  'aliasKey',
  'aliasOf',
  'decodeAdmission',
  'decodeAlias',
  'isStoreError',
  'mergeOwnMark',
  'readSaveRecord',
] as const;

describe('@sess.si/mcp/http exports', () => {
  it('are exactly the pinned names', () => {
    expect(Object.keys(http).sort()).toEqual([...HTTP_EXPORTS].sort());
  });

  it('L-1069: the store rules a hosted store applies are the connector’s own, not copies', () => {
    for (const name of STORE_RULES_0_11) {
      expect(typeof http[name], name).toBe('function');
      expect(http[name], name).toBe(store[name]);
    }
    // isStoreError tells each by name, so a hosted store may bring its own class of the same name.
    expect(http.isStoreError(new http.AnswerStartSpent(), 'AnswerStartSpent')).toBe(true);
    expect(http.isStoreError(new http.AnswerAliasConflict(), 'AnswerAliasConflict')).toBe(true);
    expect(http.isStoreError(new Error('other'), 'AnswerStartSpent')).toBe(false);
  });

  it('L-1069: the record types a hosted store writes and reads are named by ./http', () => {
    // Type-level: these compile only while ./http exports the types (tsconfig.check.json).
    const admission: AnswerAdmissionRecord['type'] = 'sess.answer-admission';
    const alias: AnswerAliasRecord['type'] = 'sess.answer-alias';
    const own: OwnAddresses = { marks: [], digestOnly: false };
    const resolution: Pick<OwnAddressResolution, 'fallback'> = { fallback: false };
    const context: AnswerSaveContext = {};
    expect([admission, alias, own.digestOnly, resolution.fallback, context]).toEqual([
      'sess.answer-admission',
      'sess.answer-alias',
      false,
      false,
      {},
    ]);
  });
});
