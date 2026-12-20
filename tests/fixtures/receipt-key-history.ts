// The corpus issuer's receipt key history (test-only public keys), as the runtime publishes it at
// `<issuer>/.well-known/sess-receipt-key-history.json`: `current` active, `previous` retired after
// an overlap, and `retired` retired at `retiredAt`. Each entry is the corpus key's public JWK.
import { CORPUS_ISSUER, corpusPublicJwks } from './bundle/corpus-vectors.js';

export const KEY_HISTORY_PATH = '/.well-known/sess-receipt-key-history.json';

const jwk = (name: 'current' | 'previous' | 'retired') =>
  name === 'retired'
    ? corpusPublicJwks('retired')[0]!
    : corpusPublicJwks('current')[name === 'current' ? 0 : 1]!;

const entry = (name: 'current' | 'previous' | 'retired', retiredAt: string | null) => ({
  kid: jwk(name).kid,
  issuer: CORPUS_ISSUER,
  uses: ['receipt', 'archival_core'],
  public_jwk: jwk(name),
  activated_at: '2020-01-01T00:00:00.000Z',
  retired_at: retiredAt,
  status: retiredAt === null ? 'active' : 'retired',
  reason: retiredAt === null ? 'Current.' : 'Rotated.',
  material: 'published',
});

/**
 * The history document. `retired` is listed unless `withoutRetired`, retired at `retiredAt`
 * (default: an hour ago); `previous` is retired a day from now (still inside its window).
 */
export function corpusKeyHistory(o: { retiredAt?: Date; withoutRetired?: boolean } = {}) {
  const retiredAt = (o.retiredAt ?? new Date(Date.now() - 3_600_000)).toISOString();
  return {
    version: 1,
    revision: 1,
    keys: [
      entry('current', null),
      entry('previous', new Date(Date.now() + 86_400_000).toISOString()),
      ...(o.withoutRetired ? [] : [entry('retired', retiredAt)]),
    ],
  };
}
