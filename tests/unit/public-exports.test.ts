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
    // Decision 0009 Amendment 10: the link timing types (rc.8).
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
    // Sess Decision 0011 (0.2.0): the Ask, `respondents` in sess.ask, and `sess.asks`.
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
    // Decision 0016 (unreleased): the closing receipt beside a Session's Events, a type only.
    'SessionClosing',
    // Sess Decision 0019 (unreleased): the agent's result on completion, types only.
    'AgentResult',
    'CompleteOptions',
    'CompleteSessionRequest',
    // Sess Decision 0012 Amendment 5 (unreleased): the inbox, `sess.inbox`, types only.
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
    // L-1030 (ASTRA 7758264803 item 1, unreleased): the opt-in metadata of single-inbox results.
    'InboxResolution',
    'WithMeta',
    // Sess Decision 0022 car d (unreleased): reading and answering a person's private link.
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
    // For the connector's sess_answer (Sess car e): answer's own check of a kept file.
    'KeptAnswerCheck',
    'KeptAnswerExpectation',
    'checkKeptAnswer',
    // L-1047 (unreleased): the type of an owner's exported decision bundle, the generated body.
    'ExportedDecisionBundle',
    'keepLink',
    'linkGrant',
    'linkStatus',
    'newLinkGrant',
    'readLink',
    'waitLink',
    'invoice',
    'items',
    'lintText',
    'money',
    'purchaseOrder',
    'quote',
    'receipt',
    'refund',
  ],
  // Decision 0009 Amendment 13 (rc.8): renderer identities on a signed list.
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
    // Decision 0016 (unreleased): the closing receipt verifier, its one runtime export, and types.
    'ClosingCause',
    'ClosingReceiptClaims',
    'VerifiedClosing',
    'VerifyClosingInput',
    'VerifyClosingReceiptInput',
    'VerifyClosingReceiptOptions',
    'verifyClosingReceipt',
    // Sess L-198, the key history's car 4 (unreleased): the historical check, a function of its
    // own (ASTRA-93-1), its options and result, the history's types and the four key-standing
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
    // Commerce B adds only its pure builders and their constants (no client or network). Sess
    // Decision 0022 car d adds the link functions: they hold no key and send none.
    expect(Object.keys(root).sort()).toEqual([
      'COMMERCE_DEFAULTS',
      'ITEMS_DEFAULT_LABELS',
      'ITEMS_LIMITS',
      'Sess',
      'SessError',
      'answer',
      'answerLink',
      'checkKeptAnswer',
      'invoice',
      'isInteractiveSession',
      'isInteractiveSurface',
      'items',
      'keepLink',
      'linkGrant',
      'linkStatus',
      'lintText',
      'money',
      'newLinkGrant',
      'purchaseOrder',
      'quote',
      'readLink',
      'receipt',
      'refund',
      'waitLink',
    ]);
    expect(Object.keys(receipts).sort()).toEqual([
      'BUNDLED_RENDERER_IDENTITIES',
      'BUNDLED_RENDERER_LIST',
      'BUNDLE_LIMITS',
      // Sess L-198 (unreleased): the key history's four reasons, as values.
      'KEY_STANDING_REJECTIONS',
      // Sess L-198 (unreleased): the historical checks (ASTRA-93-1, ASTRA-93-2).
      'checkClosingAuthenticity',
      'checkReceiptAuthenticity',
      'newerRendererList',
      // Decision 0016 (unreleased): the closing receipt verifier.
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

  it('keep every existing client resource and add only the ask method, the Ask read/close and the inbox', () => {
    const sess = new Sess({ apiKey: API_KEY, fetch: () => Promise.reject(new Error('no network')) });
    // Sess Decision 0011: `asks` reads and closes an Ask by ID; it has no create (one verb: ask).
    // Sess Decision 0012 Amendment 5 §6: `inbox` creates one when called, and manages and reads it.
    expect(Object.keys(sess)).toEqual(['sessions', 'webhooks', 'receipts', 'asks', 'inbox']);
    expect(typeof sess.inbox).toBe('function');
    expect(Object.keys(sess.inbox).sort()).toEqual([
      'ack',
      'checkNames',
      'list',
      'pause',
      'read',
      'retire',
      'retrieve',
      'share',
    ]);
    expect(Object.isFrozen(sess.inbox)).toBe(true);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sess.asks)).sort()).toEqual([
      'close',
      'constructor',
      'retrieve',
    ]);
    expect(Object.getOwnPropertyNames(Sess.prototype).sort()).toEqual(['ask', 'constructor']);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sess.sessions)).sort()).toEqual([
      'complete',
      'constructor',
      'create',
      // L-1047 (unreleased): the owner's export of one accepted answer's decision bundle.
      'exportDecisionBundle',
      'listDeliveries',
      'listEvents',
      'publish',
      'redeliverEvent',
      'retrieve',
      'retrieveSurface',
      'waitForResponse',
    ]);
    // Decision 0016 (unreleased): verifyClosing beside verifyResponse.
    expect(Object.keys(sess.receipts)).toEqual(['verifyResponse', 'verifyClosing']);
  });
});
