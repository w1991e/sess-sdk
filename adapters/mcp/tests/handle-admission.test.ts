// The handle store's bound (MAX_ACTIVE_RECORDS unfinished exchanges per
// authority) is admitted atomically by `save` of a new record, for the local profile store and the
// hosted-style store alike: two different creates at the last place never both get it.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_ACTIVE_RECORDS,
  ProfileHandleStore,
  RECORD_SCHEMA,
  generateHandle,
  grantBinding,
  type HandleRecord,
  type HandleStore,
} from '../src/store.js';
import { tempDir } from './helpers.js';
import { MemoryHandleBackend } from './memory-store.js';

const NOW = '2026-12-15T00:00:00.000Z';

function intent(store: HandleStore, state: HandleRecord['state'] = 'create_intent'): HandleRecord {
  return {
    schema: RECORD_SCHEMA,
    handle: generateHandle(),
    binding: store.binding,
    state,
    createdAt: NOW,
    updatedAt: NOW,
    requestDigest: randomBytes(32).toString('hex'),
    revision: 1,
    processed: [],
  } as HandleRecord;
}

const stores: [string, () => Promise<{ store: HandleStore; other: HandleStore; cleanup(): void }>][] = [
  [
    'local profile store',
    async () => {
      const dir = tempDir();
      const store = await ProfileHandleStore.open(dir.path, 'default', 'https://api.sess.si', 'sess_sk_test');
      // Another view of the same profile (another call), sharing its directory.
      const other = await ProfileHandleStore.open(dir.path, 'default', 'https://api.sess.si', 'sess_sk_test');
      return { store, other, cleanup: dir.cleanup };
    },
  ],
  [
    'hosted-style store',
    async () => {
      const backend = new MemoryHandleBackend();
      const binding = grantBinding({
        origin: 'https://api.sess.si',
        workspaceId: 'ws_1',
        principalId: 'p_1',
        clientId: 'c_1',
        grantId: 'g_1',
        grantGeneration: '1',
      });
      return { store: backend.view(binding), other: backend.view(binding), cleanup: () => undefined };
    },
  ],
];

for (const [label, open] of stores)
  // Filling the profile store to its bound three times takes about 17 seconds in a full run, more on a
  // busy machine. Both cases are about counts; neither has a wait of its own to bound.
  describe(`handle admission (${label})`, { timeout: 60_000 }, () => {
    it('two different new records at the last place: exactly one is saved, the other refused STATE_STORE_FULL', async () => {
      for (let round = 0; round < 3; round++) {
        const { store, other, cleanup } = await open();
        try {
          for (let i = 0; i < MAX_ACTIVE_RECORDS - 1; i++) await store.save(intent(store));
          // Both pass the early, advisory check: only `save` admits.
          await store.assertCapacity();
          await other.assertCapacity();
          const one = intent(store);
          const two = intent(other);
          const outcomes = await Promise.allSettled([store.save(one), other.save(two)]);
          expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
          const refused = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
          expect(refused.reason).toMatchObject({ code: 'STATE_STORE_FULL' });
          // Exactly the bound is kept: the refused record was not saved.
          const loser = outcomes[0]!.status === 'rejected' ? one : two;
          await expect(store.load(loser.handle)).rejects.toMatchObject({ code: 'HANDLE_NOT_FOUND' });
          await expect(store.assertCapacity()).rejects.toMatchObject({ code: 'STATE_STORE_FULL' });
        } finally {
          cleanup();
        }
      }
    });

    it('at the bound, a new record is refused and updating an existing one needs no place', async () => {
      const { store, cleanup } = await open();
      try {
        const records: HandleRecord[] = [];
        for (let i = 0; i < MAX_ACTIVE_RECORDS; i++) {
          const r = intent(store);
          records.push(r);
          await store.save(r);
        }
        await expect(store.save(intent(store))).rejects.toMatchObject({ code: 'STATE_STORE_FULL' });
        await store.save({ ...records[0]!, updatedAt: '2026-12-15T00:00:01.000Z' });
        expect((await store.load(records[0]!.handle)).updatedAt).toBe('2026-12-15T00:00:01.000Z');
      } finally {
        cleanup();
      }
    });
  });
