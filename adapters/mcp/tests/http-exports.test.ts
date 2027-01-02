// What @sess.si/mcp/http promises: its runtime exports, by name, and that the answer
// store's rules it exports are the connector's own, so a hosted store built from this entry applies
// exactly the rules the connector's own stores do. The contract suite runs on such a store: the
// hosted-style store of @sess.si/mcp/testing (src/testing/hosted-store.ts MemoryAnswerBackend,
// re-exported by fakes.ts) imports runtime values only from this entry and Node built-ins
// (tests/answer.test.ts, 'hosted-style store'; held below).
import { readFileSync } from 'node:fs';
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
  // Changed expectation (sess-mcp-tools/10): the scopes sess_agent and sess_invoke are listed under.
  'AGENTS_SCOPE',
  'INVOKE_SCOPE',
  // Changed expectation (sess-mcp-tools/10, receipts): the scope sess_receipts is listed under.
  'RECEIPTS_SCOPE',
  // Changed expectation (sess-mcp-tools/13): the catalog's read-only view, what a connection with
  // given permissions lists (held against the server's tools/list in catalog.test.ts).
  'INBOX_SCOPE',
  'INTERACT_SCOPE',
  'advertisedTools',
  'hostedTools',
  'ANSWER_CONSENT_LINE',
  'ANSWER_RECORD_SCHEMA',
  'ANSWER_RECOVERY_HEADROOM',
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
  'MAX_ANSWER_RECORDS',
  'MAX_OWN_LINKS',
  'MAX_UNRESOLVED_ANSWERS',
  'OWN_LINK_RETENTION_MS',
  // Changed expectation (sess_response's `recent`): the page size a store's optional `list` keeps.
  'RECENT_PAGE_SIZE',
  'RECORD_SCHEMA',
  'SUBMISSION_ID',
  'WORKSPACE_ID_PATTERN',
  'admissionExpired',
  'admissionOf',
  'admissionReleased',
  'aliasDecision',
  'aliasHome',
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
  'occurrenceDigest',
  'ownLinkDigest',
  'ownLinkExpired',
  'ownLinkKey',
  'parentAdmissionOf',
  'readKey',
  'readSaveAllowed',
  'readSaveRecord',
  // Changed expectation: the spelling a store looks at in the step that finds an address's home.
  'spellingToCheck',
  'submissionOccurrence',
  'unresolved',
  'updateAllowed',
];

/**
 * The answer store's rules and errors ./http gains for the admission fact and the held-address
 * associations. 0.10.0's ./http exported no answer-store names at all; its others were added
 * earlier in 0.11.0's preparation.
 */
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
  'spellingToCheck',
] as const;

/** What ./http gains for named inbox submissions (sess_answer's submission_id). */
const STORE_RULES_SUBMISSIONS = [
  'aliasHome',
  'occurrenceDigest',
  'parentAdmissionOf',
  'submissionOccurrence',
] as const;

describe('@sess.si/mcp/http exports', () => {
  it('are exactly the pinned names', () => {
    expect(Object.keys(http).sort()).toEqual([...HTTP_EXPORTS].sort());
  });

  it('the store rules a hosted store applies are the connector’s own, not copies', () => {
    for (const name of [...STORE_RULES_0_11, ...STORE_RULES_SUBMISSIONS]) {
      expect(typeof http[name], name).toBe('function');
      expect(http[name], name).toBe(store[name]);
    }
    // isStoreError tells each by name, so a hosted store may bring its own class of the same name.
    expect(http.isStoreError(new http.AnswerStartSpent(), 'AnswerStartSpent')).toBe(true);
    expect(http.isStoreError(new http.AnswerAliasConflict(), 'AnswerAliasConflict')).toBe(true);
    expect(http.isStoreError(new Error('other'), 'AnswerStartSpent')).toBe(false);
  });

  it('the record types a hosted store writes and reads are named by ./http', () => {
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

  it('the hosted-style store the contract suite runs on imports runtime values only from ./http and Node built-ins', () => {
    const source = readFileSync(new URL('../src/testing/hosted-store.ts', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^(import|export)\s+(type\s+)?[^;]*?\sfrom\s+'([^']+)';/gm)];
    expect(imports.length).toBeGreaterThan(0);
    // No dynamic import or require either.
    expect(/\bimport\(|\brequire\(/.test(source)).toBe(false);
    for (const [statement, , typeOnly, specifier] of imports) {
      if (typeOnly) continue; // `import type`: erased, no runtime value
      expect(specifier === '../http.js' || specifier!.startsWith('node:'), statement.split('\n')[0]).toBe(
        true,
      );
    }
    // And the store fakes.ts exports is that one.
    const fakes = readFileSync(new URL('../src/testing/fakes.ts', import.meta.url), 'utf8');
    expect(fakes).toContain("export { MemoryAnswerBackend } from './hosted-store.js';");
    expect(/class MemoryAnswerBackend\b/.test(fakes)).toBe(false);
  });
});
