// A receipt record is sent whole to the issuer's public check, so it is checked against its
// contract's shape first: an unexpected or extra field, a wrong type or a missing required field is
// refused locally, and nothing leaves (the fetch is never called). A record of the right shape still
// goes to the check and verifies. The shape is held to contract/openapi.json.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkReceiptFile } from '../../src/index.js';
import {
  ARCHIVAL_ENVELOPE_SHAPES,
  ARCHIVAL_EVIDENCE_MAX,
  ARCHIVAL_RECEIPT_MAX,
  ARCHIVAL_RECORD_MAX_BYTES,
  archivalEnvelopeProblem,
} from '../../src/receipts/supplied.js';

const ISSUER = 'https://api.sess.test';
const ARCHIVAL_URL = `${ISSUER}/v1/receipts/verify-archival`;
const RECEIPT = 'synthetic-header.synthetic-claims.synthetic-signature';

const core = () => ({
  type: 'sess.archival-envelope',
  version: 1,
  receipt: RECEIPT,
  signed_core: {
    type: 'sess.signed-archival-core',
    version: 1,
    core: {},
    signature: { alg: 'Ed25519', kid: 'k', value: 'v' },
  },
  evidence: [],
});
const person = () => ({
  type: 'sess.archival-person-envelope',
  version: 2,
  receipt: RECEIPT,
  revision_envelope: { sess_revision: 2 },
  signed_projection: {
    type: 'sess.signed-archival-person-projection',
    version: 1,
    projection: {},
    signature: { alg: 'Ed25519', kid: 'k', value: 'v' },
  },
  evidence: [{}],
});

/** A fetch that records every call; the issuer answers a valid record. */
function network() {
  const sent: string[] = [];
  const bodies: string[] = [];
  const fetch = async (url: string, init?: { body?: unknown }) => {
    sent.push(url);
    bodies.push(String(init?.body ?? ''));
    if (url !== ARCHIVAL_URL) throw new Error(`no such address in this test: ${url}`);
    return Response.json({
      signature: { status: 'valid', reason: 'verified' },
      key_trust: { status: 'valid', reason: 'trusted' },
      live_expiry: { status: 'valid', reason: 'unexpired', expires_at: null },
      claims: { session_id: 'ses_x', workspace_id: 'wks_x', accepted_at: '2026-12-01T00:00:00.000Z' },
      signing_key: { status: 'active', material: 'published', retired_at: null },
    });
  };
  return { sent, bodies, fetch };
}
const checkText = async (text: string) => {
  const net = network();
  const v = await checkReceiptFile(text, { issuer: ISSUER, fetch: net.fetch });
  return { v, sent: net.sent, bodies: net.bodies };
};
const check = (record: unknown) => checkText(JSON.stringify(record));

type Change = (r: Record<string, any>) => void;
const changed = (make: () => Record<string, any>, change: Change) => {
  const r = make();
  change(r);
  return r;
};

describe('a receipt record is checked against its contract before anything is sent', () => {
  it.each([
    ['a receipt record', core],
    ['a person’s receipt record', person],
  ])('%s of the right shape goes to the issuer and verifies', async (_label, make) => {
    expect(archivalEnvelopeProblem(make())).toBeUndefined();
    const { v, sent } = await check(make());
    expect(v).toMatchObject({
      kind: 'archival_envelope',
      outcome: 'partially_checked',
      genuine_at_signing: 'yes',
      sent: 'record_to_issuer',
    });
    expect(sent).toEqual([ARCHIVAL_URL]);
  });

  it('what is sent is exactly the record as checked: its contract’s fields, nothing else', async () => {
    const { bodies } = await check(person());
    expect(bodies.length).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual(person());
  });

  it('a duplicate key never carries a second value to the issuer: the checked value is what leaves', async () => {
    const record = JSON.stringify(core());
    // The parser keeps the last `receipt`; the first one, never checked, must not be sent.
    const text = record.replace('"receipt":', '"receipt":"synthetic-shadowed-value","receipt":');
    const { v, sent, bodies } = await checkText(text);
    expect(v).toMatchObject({ kind: 'archival_envelope', sent: 'record_to_issuer' });
    expect(sent).toEqual([ARCHIVAL_URL]);
    expect(bodies[0]).not.toContain('synthetic-shadowed-value');
    expect(JSON.parse(bodies[0]!)).toEqual(core());
  });

  it('a record over the contract’s size is refused locally; nothing is sent', async () => {
    const big = { ...core(), evidence: [{ pad: 'a'.repeat(ARCHIVAL_RECORD_MAX_BYTES) }] };
    const { v, sent } = await check(big);
    expect(v).toMatchObject({
      kind: 'archival_envelope',
      outcome: 'unsupported',
      reason: 'too_large',
      sent: 'nothing',
    });
    expect(sent).toEqual([]);
  });

  it('a prototype key is an extra field: refused locally; nothing is sent', async () => {
    const text = JSON.stringify(core()).replace('{', '{"__proto__":{"polluted":true},');
    const { v, sent } = await checkText(text);
    expect(v).toMatchObject({ outcome: 'invalid', reason: 'malformed', sent: 'nothing' });
    expect(sent).toEqual([]);
  });

  const REFUSED: [string, () => Record<string, any>, Change, string][] = [
    ['an extra top-level field', core, (r) => (r.note = 'x'), '/note'],
    ['an extra synthetic field', person, (r) => (r.synthetic_extra = { any: 1 }), '/synthetic_extra'],
    [
      'the other record’s signed part',
      core,
      (r) => (r.signed_projection = r.signed_core),
      '/signed_projection',
    ],
    ['an extra field in the signed part', core, (r) => (r.signed_core.extra = 1), '/signed_core/extra'],
    [
      'an extra field in the signature',
      core,
      (r) => (r.signed_core.signature.x = 1),
      '/signed_core/signature/x',
    ],
    ['a missing receipt', core, (r) => delete r.receipt, '/receipt'],
    ['missing evidence', core, (r) => delete r.evidence, '/evidence'],
    ['a missing signed part', person, (r) => delete r.signed_projection, '/signed_projection'],
    ['a missing signature', core, (r) => delete r.signed_core.signature, '/signed_core/signature'],
    ['a missing key ID', core, (r) => delete r.signed_core.signature.kid, '/signed_core/signature/kid'],
    ['a version as text', core, (r) => (r.version = '1'), '/version'],
    ['version 3', core, (r) => (r.version = 3), '/version'],
    ['a receipt that is not text', core, (r) => (r.receipt = 1), '/receipt'],
    ['a receipt over its bound', core, (r) => (r.receipt = 'a'.repeat(ARCHIVAL_RECEIPT_MAX + 1)), '/receipt'],
    ['a revision envelope that is a list', person, (r) => (r.revision_envelope = []), '/revision_envelope'],
    ['a signed part of the wrong type', core, (r) => (r.signed_core.type = 'other'), '/signed_core/type'],
    ['a signed part of version 2', core, (r) => (r.signed_core.version = 2), '/signed_core/version'],
    ['a core that is text', core, (r) => (r.signed_core.core = 'x'), '/signed_core/core'],
    ['another algorithm', core, (r) => (r.signed_core.signature.alg = 'RS256'), '/signed_core/signature/alg'],
    [
      'a signature value that is not text',
      core,
      (r) => (r.signed_core.signature.value = 1),
      '/signed_core/signature/value',
    ],
    ['evidence that is not a list', core, (r) => (r.evidence = {}), '/evidence'],
    [
      'too much evidence',
      core,
      (r) => (r.evidence = Array.from({ length: ARCHIVAL_EVIDENCE_MAX + 1 }, () => ({}))),
      '/evidence',
    ],
    ['an evidence entry that is not an object', person, (r) => (r.evidence = [{}, 'x']), '/evidence/1'],
  ];
  it.each(REFUSED)('%s is refused locally; nothing is sent', async (_label, make, change, field) => {
    const record = changed(make, change);
    expect(archivalEnvelopeProblem(record)).toBe(field);
    const { v, sent } = await check(record);
    expect(v).toMatchObject({
      kind: 'archival_envelope',
      outcome: 'invalid',
      reason: 'malformed',
      sent: 'nothing',
    });
    expect(sent).toEqual([]);
  });

  it('a null revision envelope, as the contract describes beside a receipt v1, is taken', () => {
    expect(archivalEnvelopeProblem({ ...core(), revision_envelope: null })).toBeUndefined();
  });
});

describe('drift: the shapes are the contract’s', () => {
  const schemas = JSON.parse(readFileSync(join(__dirname, '../../contract/openapi.json'), 'utf8')).components
    .schemas;
  it.each([
    ['ArchivalEnvelope', 'sess.archival-envelope'],
    ['ArchivalPersonEnvelope', 'sess.archival-person-envelope'],
  ] as const)('%s', (name, type) => {
    const schema = schemas[name];
    const shape = ARCHIVAL_ENVELOPE_SHAPES[type];
    expect(schema.properties.type.const).toBe(type);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(
      ['type', 'version', 'receipt', 'revision_envelope', shape.signed, 'evidence'].sort(),
    );
    expect([...schema.required].sort()).toEqual(
      ['type', 'version', 'receipt', shape.signed, 'evidence'].sort(),
    );
    expect(schema.properties.version.anyOf.map((v: { const: number }) => v.const)).toEqual([1, 2]);
    expect(schema.properties.receipt.maxLength).toBe(ARCHIVAL_RECEIPT_MAX);
    expect(schema.properties.evidence.maxItems).toBe(ARCHIVAL_EVIDENCE_MAX);
    const signed = schema.properties[shape.signed];
    expect(signed.additionalProperties).toBe(false);
    expect([...signed.required].sort()).toEqual(['type', 'version', shape.inner, 'signature'].sort());
    expect(Object.keys(signed.properties).sort()).toEqual(
      ['type', 'version', shape.inner, 'signature'].sort(),
    );
    expect(signed.properties.type.const).toBe(shape.signedType);
    expect(signed.properties.version.const).toBe(1);
    expect(signed.properties[shape.inner].type).toBe('object');
    const signature = signed.properties.signature;
    expect(signature.additionalProperties).toBe(false);
    expect([...signature.required].sort()).toEqual(['alg', 'kid', 'value']);
    expect(signature.properties.alg.const).toBe('Ed25519');
  });
});
