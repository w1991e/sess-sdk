// Test-only, hosted-style handle store: one shared table keyed by handle (as a database table
// would be), with per-authority views. The durable hosted store lives in the private SESS runtime;
// this exists only to prove the seam's isolation, refresh, generation and restart behaviour.
import { AdapterError } from '../src/errors.js';
import {
  MAX_ACTIVE_RECORDS,
  assertBindingAccess,
  assertRecentQuery,
  decodeRecord,
  generateHandle,
  recentPage,
  recentWorkOf,
  sameBinding,
  type GrantBinding,
  type HandleRecord,
  type HandleStore,
  type RecentWork,
} from '../src/store.js';

export class MemoryHandleBackend {
  /** Serialized records, shared by every authority and every handler instance ("process"). */
  readonly rows = new Map<string, string>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #admissions = new Map<string, Promise<void>>();
  /** The admission step, one at a time per grant (the hosted store's 'sess.mcp.capacity:' lock). */
  readonly #admission = async (grant: string, fn: () => Promise<void>): Promise<void> => {
    const previous = this.#admissions.get(grant) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const chained = previous.then(() => current);
    this.#admissions.set(grant, chained);
    await previous;
    try {
      await fn();
    } finally {
      release();
      if (this.#admissions.get(grant) === chained) this.#admissions.delete(grant);
    }
  };
  opened: GrantBinding[] = [];

  /**
   * A view bound to `binding`. `naive` skips the store's own binding check on load, so a test can
   * prove the operations' independent check still refuses another authority's record.
   */
  view(binding: GrantBinding, options: { naive?: boolean } = {}): HandleStore {
    this.opened.push(binding);
    const rows = this.rows;
    const locks = this.#locks;
    const sameGrant = (b: HandleRecord['binding']) =>
      'kind' in b &&
      b.workspaceId === binding.workspaceId &&
      b.principalId === binding.principalId &&
      b.clientId === binding.clientId &&
      b.grantId === binding.grantId;
    const countActive = () => {
      let active = 0;
      for (const [handle, text] of rows) {
        const record = decodeRecord(JSON.parse(text), handle);
        if (sameGrant(record.binding) && record.state !== 'completed') active++;
      }
      return active;
    };
    const admission = this.#admission;
    return {
      binding,
      newHandle: generateHandle,
      async load(handle) {
        const text = rows.get(handle);
        if (text === undefined) throw new AdapterError('HANDLE_NOT_FOUND', 'Unknown interaction handle.');
        const record = decodeRecord(JSON.parse(text), handle);
        if (!options.naive) assertBindingAccess(record.binding, binding);
        return record;
      },
      async save(record) {
        const snapshot = decodeRecord(JSON.parse(JSON.stringify(record)), record.handle);
        assertBindingAccess(snapshot.binding, binding);
        const existing = rows.get(record.handle);
        if (existing !== undefined) {
          assertBindingAccess(decodeRecord(JSON.parse(existing), record.handle).binding, binding);
          return void rows.set(record.handle, JSON.stringify(snapshot));
        }
        if (snapshot.state === 'completed') return void rows.set(record.handle, JSON.stringify(snapshot));
        // A new unfinished record: count and insert as one step per grant, with a real wait between
        // them (a database round trip's place), as the hosted store does under its advisory lock.
        await admission(binding.grantId, async () => {
          if (!rows.has(record.handle)) {
            const active = countActive();
            await new Promise<void>((resolve) => setTimeout(resolve, 1));
            if (active >= MAX_ACTIVE_RECORDS)
              throw new AdapterError('STATE_STORE_FULL', 'Too many unfinished interactions.');
          }
          rows.set(record.handle, JSON.stringify(snapshot));
        });
      },
      async discard(handle) {
        const existing = rows.get(handle);
        if (existing === undefined) return;
        assertBindingAccess(decodeRecord(JSON.parse(existing), handle).binding, binding);
        rows.delete(handle);
      },
      // sess_response's `recent`: this exact binding's records only (an earlier generation's are
      // invisible), metadata only; unreadable rows are skipped and left as they are.
      async list(query = {}) {
        assertRecentQuery(query);
        const items: RecentWork[] = [];
        for (const [handle, text] of rows) {
          try {
            const record = decodeRecord(JSON.parse(text), handle);
            if (!sameBinding(record.binding, binding)) continue;
            const item = recentWorkOf(record);
            if (item) items.push(item);
          } catch {
            // Not listed.
          }
        }
        return recentPage(items, query);
      },
      async assertCapacity() {
        if (countActive() >= MAX_ACTIVE_RECORDS)
          throw new AdapterError('STATE_STORE_FULL', 'Too many unfinished interactions.');
      },
      async withLock<T>(handle: string, fn: () => Promise<T>): Promise<T> {
        const previous = locks.get(handle) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => (release = resolve));
        const chained = previous.then(() => current);
        locks.set(handle, chained);
        await previous.catch(() => undefined);
        try {
          return await fn();
        } finally {
          release();
          if (locks.get(handle) === chained) locks.delete(handle);
        }
      },
    };
  }

  /** The decoded record for a handle, bypassing any view (test inspection only). */
  record(handle: string): HandleRecord {
    return decodeRecord(JSON.parse(this.rows.get(handle)!), handle);
  }
}
