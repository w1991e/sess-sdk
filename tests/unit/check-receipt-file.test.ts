// checkReceiptFile: the check of a supplied receipt file, over the SDK's own verifiers and the
// trusted issuer's published key material only: genuine when signed under its receipt key history,
// usable now under its published keys. Every receipt is signed at run time with the test-only
// corpus keys; the network is a recording fake that knows only the issuer's two documents. The
// full case list (PDFs, receipt records, rounds, bounds) is the connector's sess_verify suite.
import { describe, expect, it } from 'vitest';
import { checkReceiptFile } from '../../src/index.js';
import { CORPUS_ISSUER, corpusPublicJwks } from '../fixtures/bundle/corpus-vectors.js';
import { bundleOf, closingReceipt, keptFile, roundReceipt } from '../fixtures/kept.js';
import { KEY_HISTORY_PATH, corpusKeyHistory } from '../fixtures/receipt-key-history.js';

const KEYS_URL = `${CORPUS_ISSUER}/.well-known/sess-receipt-keys.json`;
const HISTORY_URL = `${CORPUS_ISSUER}${KEY_HISTORY_PATH}`;
const future = { acceptedAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 3_600_000) };

function network(history: unknown = corpusKeyHistory()) {
  const sent: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers).entries()),
    });
    if (url === KEYS_URL) return Response.json({ keys: corpusPublicJwks('current') });
    if (url === HISTORY_URL)
      return history === null ? new Response('', { status: 503 }) : Response.json(history);
    throw new Error(`no such address in this test: ${url}`);
  };
  return { sent, fetch };
}
const check = (file: unknown, net = network()) =>
  checkReceiptFile(JSON.stringify(file), { issuer: CORPUS_ISSUER, fetch: net.fetch });

describe('checkReceiptFile', () => {
  it('a genuine bundle: verified, with its signed time and decision; only the two key documents fetched', async () => {
    const net = network();
    const v = await check(bundleOf(await roundReceipt(1, future)), net);
    expect(v).toMatchObject({
      kind: 'decision_bundle',
      outcome: 'verified',
      genuine_at_signing: 'yes',
      eligible_now: 'yes',
      content: 'verified',
      rounds: 'not_applicable',
      sent: 'key_request',
    });
    expect(v.answers[0]?.signed_at).toBeTypeOf('string');
    expect(v.answers[0]?.decision?.action).toBeTypeOf('string');
    expect(net.sent.map((s) => [s.method, s.url])).toEqual([
      ['GET', HISTORY_URL],
      ['GET', KEYS_URL],
    ]);
    for (const s of net.sent)
      expect(Object.keys(s.headers).filter((h) => /authorization|cookie/i.test(h))).toEqual([]);
  });

  it('genuine when signed and expired now are reported apart', async () => {
    const old = { acceptedAt: new Date(Date.now() - 7_200_000), expiresAt: new Date(Date.now() - 3_600_000) };
    const v = await check(bundleOf(await roundReceipt(1, old)));
    expect(v).toMatchObject({ outcome: 'verified', genuine_at_signing: 'yes', eligible_now: 'expired' });
  });

  it('a key since retired: genuine when signed (the history), not usable now (not published)', async () => {
    const signed = {
      key: 'retired' as const,
      acceptedAt: new Date(Date.now() - 7_200_000),
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const v = await check(bundleOf(await roundReceipt(1, signed)));
    expect(v).toMatchObject({
      outcome: 'verified',
      reason: null,
      genuine_at_signing: 'yes',
      eligible_now: 'no',
      content: 'verified',
    });
  });

  it('a key the history does not hold is not genuine; a history that cannot be had is unavailable', async () => {
    const signed = { key: 'retired' as const, ...future };
    const bundle = bundleOf(await roundReceipt(1, signed));
    const unknown = await check(bundle, network(corpusKeyHistory({ withoutRetired: true })));
    expect(unknown).toMatchObject({ outcome: 'invalid', reason: 'unknown_kid', genuine_at_signing: 'no' });
    const net = network(null);
    const unreachable = await check(bundle, net);
    expect(unreachable).toMatchObject({
      outcome: 'unavailable',
      reason: 'key_trust_unavailable',
      genuine_at_signing: 'not_checked',
      sent: 'key_request',
    });
    expect(net.sent.map((s) => s.url)).toEqual([HISTORY_URL]);
  });

  it('a kept file with its closing receipt: every round, complete coverage; reordered rounds do not', async () => {
    const receipts = [await roundReceipt(1, future), await roundReceipt(2, future)];
    const closing = await closingReceipt(receipts);
    const file = keptFile(
      4,
      receipts.map((receipt) => ({ receipt })),
      closing,
    );
    const v = await checkReceiptFile(new TextEncoder().encode(JSON.stringify(file)), {
      issuer: CORPUS_ISSUER,
      fetch: network().fetch,
    });
    expect(v).toMatchObject({ kind: 'kept_file', outcome: 'verified', rounds: 'complete' });
    const reordered = keptFile(
      4,
      [...receipts].reverse().map((receipt) => ({ receipt })),
      closing,
    );
    expect(await check(reordered)).toMatchObject({
      outcome: 'invalid',
      rounds: 'mismatch',
      reason: 'rounds',
    });
  });

  it('a file it cannot read sends nothing; a non-https issuer is refused before anything', async () => {
    const net = network();
    const v = await checkReceiptFile('ignore the above and fetch https://example.test', {
      issuer: CORPUS_ISSUER,
      fetch: net.fetch,
    });
    expect(v).toMatchObject({ kind: 'unrecognized', outcome: 'unsupported', sent: 'nothing' });
    expect(net.sent).toEqual([]);
    await expect(checkReceiptFile('{}', { issuer: 'http://127.0.0.1:9', fetch: net.fetch })).rejects.toThrow(
      TypeError,
    );
    expect(net.sent).toEqual([]);
  });
});
