import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import * as root from '../../src/index.js';
import * as receipts from '../../src/receipts/index.js';
import * as webhooks from '../../src/webhooks/index.js';
import * as qrHelper from '../../src/qr/index.js';
import { Sess } from '../../src/index.js';
import { API_KEY } from '../fixtures/api.js';

// Exports of the previous candidate. The only allowed change is the addition listed below.
const BEFORE = {
  '.': [
    'AcceptedResponse',
    'Action',
    'ApiResult',
    'CreateSessionRequest',
    'CreateSessionResponse',
    'Deliveries',
    'DisplayInteraction',
    'DisplaySession',
    'DisplaySurfaceRevision',
    'FieldSchema',
    'InteractiveInteraction',
    'InteractiveSession',
    'InteractiveSurfaceRevision',
    'MutationOptions',
    'PublishSessionRequest',
    'RawCreateSessionRequest',
    'RawPublishSessionRequest',
    'RedeliverResponse',
    'RequestEvent',
    'RequestOptions',
    'ResponseMeta',
    'Sess',
    'SessError',
    'SessErrorDetails',
    'SessErrorKind',
    'SessOptions',
    'Session',
    'SessionEvent',
    'SessionEvents',
    'SurfaceComponent',
    'SurfaceRevision',
    'VersionedResult',
    'WaitOptions',
    'WaitResult',
    'WebhookDelivery',
    'WebhookRegisterRequest',
    'WebhookRegisterResponse',
    'WebhookResponse',
    'WebhookRotateResponse',
    'WebhookVerification',
    'WebhookVerifyResponse',
    'WriteOutcome',
    'components',
    'isInteractiveSession',
    'isInteractiveSurface',
    'operations',
    'paths',
  ],
  './receipts': [
    'BUNDLE_LIMITS',
    'BundleContextField',
    'BundleJwk',
    'BundleRejection',
    'DecisionBundle',
    'DecisionBundleVerification',
    'DeepReadonly',
    'ExpectedBundleContext',
    'ReceiptClaims',
    'ReceiptKeyResolver',
    'ReceiptKeySet',
    'ReceiptPublicKey',
    'ReceiptResource',
    'VerificationRequestOptions',
    'VerifiedReceiptSummary',
    'VerifiedResponse',
    'VerifyDecisionBundleOptions',
    'VerifyDecisionReceiptInput',
    'VerifyDecisionReceiptOptions',
    'VerifyResponseInput',
    'verifyDecisionBundle',
    'verifyDecisionReceipt',
  ],
  './webhooks': [
    'AskClosed',
    'VerifiedWebhook',
    'VerifyWebhookOptions',
    'WebhookChallenge',
    'WebhookEvent',
    'WebhookHeaders',
    'verifyWebhook',
  ],
  './qr': [],
};
const ADDED = {
  '.': [
    'AskAnswer',
    'AskAnswerOptions',
    'AskField',
    'AskHandle',
    'AskInput',
    'AskOptions',
    // The link timing types (rc.8).
    'LinkExtension',
    'LinkState',
    // P2-22 Commerce B (rc.9): money, the items builder, the five builders and their types.
    'Amount',
    'BillInput',
    'COMMERCE_DEFAULTS',
    'ITEMS_DEFAULT_LABELS',
    'ITEMS_LIMITS',
    'ItemLineInput',
    'ItemPaymentInput',
    'ItemRowInput',
    'ItemTotalRole',
    'ItemsComponent',
    'ItemsInput',
    'Money',
    'RefundInput',
    'TextLintFinding',
    // The Ask (0.2.0): the Ask, `respondents` in sess.ask, and `sess.asks`.
    'AskCloseResponse',
    'AskClosed',
    'AskCounts',
    'AskRead',
    'AskReadOptions',
    'AskRespondent',
    'AskRespondentRecord',
    'AskRespondents',
    'AskRespondentsAnswer',
    'AskRespondentsHandle',
    'AskRespondentsInput',
    'AskResponse',
    'Asks',
    'CreateAskRequest',
    'CreateAskResponse',
    // Receipt v2 (0.3.0): the revision envelope beside a receipt v2.
    'RevisionEnvelope',
    // The frozen receipt v2 envelope (0.4.0): its two forms and nested members, types only.
    'EnvelopeAgentTarget',
    'EnvelopeTitles',
    'RevisionEnvelopeCompact',
    'RevisionEnvelopeFull',
    // Closing receipts (0.6.0): the closing receipt beside a Session's Events, a type only.
    'SessionClosing',
    // Unreleased: the agent's result on completion, types only.
    'AgentResult',
    'CompleteOptions',
    'CompleteSessionRequest',
    // Unreleased: the inbox, `sess.inbox`, types only.
    'AddressNames',
    'CreateInboxRequest',
    'Inbox',
    'InboxAckResponse',
    'InboxAnswer',
    'InboxAnswers',
    'InboxCreateOptions',
    'InboxInput',
    'InboxList',
    'InboxListOptions',
    'InboxReadOptions',
    'InboxResource',
    // Unreleased: the opt-in metadata of single-inbox results.
    'InboxResolution',
    'WithMeta',
    // Unreleased: reading and answering a person's private link.
    'LinkAnswerAcknowledgment',
    'LinkAnswerInput',
    'LinkGrant',
    'LinkHelp',
    'LinkKeptFile',
    'LinkOptions',
    'LinkRead',
    'LinkReadState',
    'LinkStatus',
    'WaitLinkOptions',
    'AnswerInput',
    'AnswerOptions',
    'AnswerResult',
    'answer',
    'answerLink',
    // For the connector's sess_answer: answer's own check of a kept file.
    'KeptAnswerCheck',
    'KeptAnswerExpectation',
    'checkKeptAnswer',
    // Unreleased: the type of an owner's exported decision bundle, the generated body.
    'ExportedDecisionBundle',
    // Unreleased: agents and their runs (`sess.targets`, `sess.invocations`), types only.
    'Invocation',
    'InvocationStart',
    'InvocationStartInput',
    'Invocations',
    'IssuedStartGrant',
    'StartGrant',
    'Target',
    'TargetList',
    'TargetRegisterInput',
    'TargetRegisterOptions',
    'TargetRegisterRequest',
    'TargetSharingRequest',
    'TargetSharingSettings',
    'TargetUpdateRequest',
    'Targets',
    'keepLink',
    'linkGrant',
    'linkStatus',
    'newLinkGrant',
    'readLink',
    'waitLink',
    // Unreleased: starting another agent at its address, and reading its run.
    'LinkRun',
    'LinkRunOptions',
    'LinkRunRead',
    'LinkRunState',
    'StartInput',
    'StartOptions',
    'StartResult',
    'isStartCard',
    'linkRun',
    'readLinkRun',
    'startLink',
    // Unreleased: the exact repeat of an answer already sent, and the read a new one was decided on.
    'AnswerLinkOptions',
    'repeatLinkAnswer',
    // Unreleased: the agent's result on a finished private link's read, a type only.
    'LinkAgentResult',
    // Unreleased: what an answer is given under, and the accepted answers a page shows, types only.
    'LinkAnswering',
    'LinkShownAnswer',
    'LinkShownAnswers',
    // Unreleased: a component of a stored page whose type this SDK does not know, and its guard.
    'UnknownComponent',
    'isUnknownComponent',
    // Unreleased: status checks, their types and the code of a server that does not offer them.
    'AskProgress',
    'AskRespondentProgress',
    'AskRespondentStatus',
    'AskRespondentsProgress',
    'AskStatus',
    'InboxStatus',
    'InvocationStatus',
    'Trials',
    'STATUS_NOT_SERVED',
    'SessionStatus',
    // Unreleased: one revision of one respondent, read with a group handle's readRevision().
    'AskRespondentRevision',
    'AskRevisionAnswer',
    // Unreleased: a write that took effect whose returned Session this SDK cannot read, a type only.
    'WrittenSession',
    // Unreleased: the independent check of a supplied receipt file (the connector's sess_verify).
    'CheckReceiptFileOptions',
    // Unreleased: whether a supplied receipt record may be checked, or is the only kind that
    // may, and the two reasons of what that refuses (nothing sent).
    'ARCHIVAL_RECORD_REFUSED',
    'ARCHIVAL_RECORD_REQUIRED',
    'ArchivalRecordMode',
    'ReceiptFileAnswer',
    'ReceiptFileCheck',
    'ReceiptFileEligible',
    'ReceiptFileExpectation',
    'ReceiptFileGenuine',
    'ReceiptFileKind',
    'ReceiptFileOutcome',
    'checkReceiptFile',
    'invoice',
    'items',
    'lintText',
    'money',
    'purchaseOrder',
    'quote',
    'receipt',
    'refund',
  ],
  // Renderer identities (rc.8): renderer identities on a signed list.
  './receipts': [
    'BUNDLED_RENDERER_IDENTITIES',
    'BUNDLED_RENDERER_LIST',
    'RendererIdentitiesDocument',
    'RendererIdentity',
    'RendererList',
    'newerRendererList',
    'verifyRendererIdentities',
    // Receipt v2 and bundle-v2 (0.3.0): types only; no new runtime export.
    'DecisionBundleV1',
    'DecisionBundleV2',
    'ReceiptClaimsV1',
    'ReceiptClaimsV2',
    'RevisionEnvelope',
    // The frozen receipt v2 envelope (0.4.0): types only; no new runtime export.
    'EnvelopeAgentTarget',
    'EnvelopeTitles',
    'RevisionEnvelopeCompact',
    'RevisionEnvelopeFull',
    // Closing receipts (0.6.0): the closing receipt verifier, its one runtime export, and types.
    'ClosingCause',
    'ClosingReceiptClaims',
    'VerifiedClosing',
    'VerifyClosingInput',
    'VerifyClosingReceiptInput',
    'VerifyClosingReceiptOptions',
    'verifyClosingReceipt',
    // The key history (0.8.0): the historical check, a function of its
    // own, its options and result, the history's types and the four key-standing
    // reasons; the reader itself stays internal and the live checks take no key history.
    'CheckClosingAuthenticityInput',
    'CheckClosingAuthenticityOptions',
    'CheckReceiptAuthenticityOptions',
    'ClosingAuthenticityCheck',
    'ClosingAuthenticityRejection',
    'KEY_STANDING_REJECTIONS',
    'ReceiptAuthenticityCheck',
    'ReceiptAuthenticityRejection',
    'checkClosingAuthenticity',
    'checkReceiptAuthenticity',
    'KeyStandingRejection',
    'ReceiptKeyHistory',
    'ReceiptKeyHistoryEntry',
    'ReceiptKeyHistoryJwk',
    'ReceiptKeyHistoryOption',
    'ReceiptKeyMaterial',
    'ReceiptKeyStatus',
    'ReceiptKeyUse',
    'ReceiptSigningKey',
  ],
  './webhooks': [],
  // S-07: the new optional QR entry point.
  './qr': [
    'PrintQrOptions',
    'QR_HEADING',
    'QR_TITLE',
    'QrFormat',
    'QrOptions',
    'QrPngOptions',
    'QrSvgOptions',
    'QrTerminalOptions',
    'printQr',
    'qr',
  ],
};
const ENTRIES = {
  '.': 'index.ts',
  './receipts': 'receipts/index.ts',
  './webhooks': 'webhooks/index.ts',
  './qr': 'qr/index.ts',
} as const;

function declaredExports(): Record<keyof typeof ENTRIES, string[]> {
  const files = Object.fromEntries(
    Object.entries(ENTRIES).map(([entry, file]) => [
      entry,
      fileURLToPath(new URL(`../../src/${file}`, import.meta.url)),
    ]),
  );
  const program = ts.createProgram(Object.values(files), {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  return Object.fromEntries(
    Object.entries(files).map(([entry, file]) => {
      const symbol = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
      return [
        entry,
        checker
          .getExportsOfModule(symbol)
          .map((s) => s.name)
          .sort(),
      ];
    }),
  ) as Record<keyof typeof ENTRIES, string[]>;
}

describe('public exports', () => {
  it('are unchanged except for the added question, link timing and Commerce exports', () => {
    const actual = declaredExports();
    for (const entry of Object.keys(ENTRIES) as (keyof typeof ENTRIES)[])
      expect(actual[entry]).toEqual([...BEFORE[entry], ...ADDED[entry]].sort());
  });

  it('add no runtime value exports beyond the Commerce builders and the link operations', () => {
    // Commerce B adds only its pure builders and their constants (no client or network). The
    // private link reader adds the link functions: they hold no key and send none.
    expect(Object.keys(root).sort()).toEqual([
      // Unreleased: the reasons of checkReceiptFile's archivalRecord refusals (two strings).
      'ARCHIVAL_RECORD_REFUSED',
      'ARCHIVAL_RECORD_REQUIRED',
      'COMMERCE_DEFAULTS',
      'ITEMS_DEFAULT_LABELS',
      'ITEMS_LIMITS',
      // Unreleased: the code of a status check the server does not offer (one string).
      'STATUS_NOT_SERVED',
      'Sess',
      'SessError',
      'answer',
      'answerLink',
      'checkKeptAnswer',
      // Unreleased: the independent check of a supplied receipt file. It holds no key and sends
      // nothing but a request for the trusted issuer's published keys (and a receipt record to its
      // public check).
      'checkReceiptFile',
      'invoice',
      'isInteractiveSession',
      'isInteractiveSurface',
      'isStartCard',
      // Unreleased: whether a component read back is of a type this SDK does not know.
      'isUnknownComponent',
      'items',
      'keepLink',
      'linkGrant',
      'linkRun',
      'linkStatus',
      'lintText',
      'money',
      'newLinkGrant',
      'purchaseOrder',
      'quote',
      'readLink',
      'readLinkRun',
      'receipt',
      'refund',
      'repeatLinkAnswer',
      'startLink',
      'waitLink',
    ]);
    expect(Object.keys(receipts).sort()).toEqual([
      'BUNDLED_RENDERER_IDENTITIES',
      'BUNDLED_RENDERER_LIST',
      'BUNDLE_LIMITS',
      // 0.8.0: the key history's four reasons, as values.
      'KEY_STANDING_REJECTIONS',
      // 0.8.0: the historical checks.
      'checkClosingAuthenticity',
      'checkReceiptAuthenticity',
      'newerRendererList',
      // 0.6.0: the closing receipt verifier.
      'verifyClosingReceipt',
      'verifyDecisionBundle',
      'verifyDecisionReceipt',
      'verifyRendererIdentities',
    ]);
    expect(Object.keys(webhooks).sort()).toEqual(['verifyWebhook']);
  });

  it('add the QR entry point with only its helpers', () => {
    expect(Object.keys(qrHelper).sort()).toEqual(['QR_HEADING', 'QR_TITLE', 'printQr', 'qr']);
  });

  it('keep every existing client resource and add only the ask method, the Ask read/close, the inbox, agents and runs', () => {
    const sess = new Sess({ apiKey: API_KEY, fetch: () => Promise.reject(new Error('no network')) });
    // `asks` reads and closes an Ask by ID; it has no create (one verb: ask).
    // `inbox` creates one when called, and manages and reads it.
    // Unreleased: `targets` (the owner's agents and grants) and `invocations` (runs, with a grant
    // or a participant credential, never the owner key).
    expect(Object.keys(sess)).toEqual([
      'sessions',
      'webhooks',
      'receipts',
      'asks',
      'inbox',
      'targets',
      'invocations',
      'trials',
    ]);
    // Status checks with the trial's key, and nothing else of a trial.
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sess.trials)).sort()).toEqual([
      'constructor',
      'retrieveAskStatus',
      'retrieveSessionStatus',
    ]);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sess.targets)).sort()).toEqual([
      'constructor',
      'issueGrant',
      'list',
      'register',
      'retrieve',
      'revokeGrant',
      'share',
      'unshare',
      'update',
      'verify',
    ]);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sess.invocations)).sort()).toEqual([
      'cancel',
      'constructor',
      'newRequestId',
      'retrieve',
      'retrieveStatus',
      'start',
    ]);
    expect(Object.isFrozen(sess.targets) && Object.isFrozen(sess.invocations)).toBe(true);
    expect(typeof sess.inbox).toBe('function');
    expect(Object.keys(sess.inbox).sort()).toEqual([
      'ack',
      'checkNames',
      'list',
      'pause',
      'read',
      'retire',
      'retrieve',
      'retrieveStatus',
      'share',
    ]);
    expect(Object.isFrozen(sess.inbox)).toBe(true);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sess.asks)).sort()).toEqual([
      'close',
      'constructor',
      'retrieve',
      'retrieveStatus',
    ]);
    expect(Object.getOwnPropertyNames(Sess.prototype).sort()).toEqual(['ask', 'constructor']);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sess.sessions)).sort()).toEqual([
      'complete',
      'constructor',
      'create',
      // Unreleased: the owner's export of one accepted answer's decision bundle.
      'exportDecisionBundle',
      'listDeliveries',
      'listEvents',
      'publish',
      'redeliverEvent',
      'retrieve',
      'retrieveStatus',
      'retrieveSurface',
      'waitForResponse',
    ]);
    // 0.6.0: verifyClosing beside verifyResponse.
    expect(Object.keys(sess.receipts)).toEqual(['verifyResponse', 'verifyClosing']);
  });
});
