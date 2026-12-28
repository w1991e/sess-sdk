// sess_response's `recent`: bounded discovery of this connection's own exchanges and group Asks,
// from its handle store, metadata only, with no Sess request, credential, lock or write; then the
// existing handle-and-revision read for the one the person chooses.
import { chmodSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterError } from '../src/errors.js';
import { createSessMcpServer } from '../src/server.js';
import { RECENT_MESSAGES, RECENT_RESULT, RECENT_RULE } from '../src/recent-words.js';
import {
  ProfileHandleStore,
  RECENT_PAGE_SIZE,
  generateHandle,
  grantBinding,
  type HandleStore,
  type RecentPage,
} from '../src/store.js';
import {
  recentCreateRecord,
  recentExchangeRecord,
  recentGroupAskRecord,
  recentStoreContract,
  recentTime,
} from '../src/testing/recent-contract.js';
import { heldGrantRecord, intentRecord } from '../src/testing/start-contract.js';
import { TOOLS } from '../src/tools.js';
import { decodeRecentCursor, encodeRecentCursor, parseResponseQuery } from '../src/validate.js';
import { cachedState } from '../src/operations.js';
import { API_KEY, FakeSess, ORIGIN, ROUND_1, clientFor, env, tempDir } from './helpers.js';
import { modernClient, startHttp, toolPayload, type Harness } from './http-helpers.js';
import { MemoryHandleBackend } from './memory-store.js';

// ---- The store contract, on both stores --------------------------------------------------------

recentStoreContract(
  'local profile store',
  async () => {
    const dir = tempDir();
    const open = (key: string, profile = 'default', origin = ORIGIN) =>
      ProfileHandleStore.open(dir.path, profile, origin, key);
    return {
      open: () => open('synthetic-owner-key-one'),
      other: () => open('synthetic-owner-key-one', 'other'),
      later: () => open('synthetic-owner-key-two'),
      corrupt: async () => {
        const path = join(dir.path, 'profiles', 'default', 'handles', `${generateHandle()}.json`);
        writeFileSync(path, '{"schema":2,"handle":', { mode: 0o600 });
        const bytes = readFileSync(path);
        const mtime = statSync(path).mtimeMs;
        return async () => readFileSync(path).equals(bytes) && statSync(path).mtimeMs === mtime;
      },
      cleanup: dir.cleanup,
    };
  },
  { describe, it, expect },
);

const AUTHORITY = {
  origin: ORIGIN,
  workspaceId: 'wks_synthetic',
  principalId: 'usr_alice',
  clientId: 'https://host-one.test/client.json',
  grantId: 'grt_alice_one',
  grantGeneration: 'gen_1',
};

recentStoreContract(
  'hosted-style store',
  async () => {
    const backend = new MemoryHandleBackend();
    return {
      open: async () => backend.view(grantBinding(AUTHORITY)),
      other: async () =>
        backend.view(grantBinding({ ...AUTHORITY, workspaceId: 'wks_other', principalId: 'usr_carol' })),
      later: async () => backend.view(grantBinding({ ...AUTHORITY, grantGeneration: 'gen_2' })),
      corrupt: async () => {
        const handle = generateHandle();
        backend.rows.set(handle, 'not a record');
        return async () => backend.rows.get(handle) === 'not a record';
      },
      cleanup: () => undefined,
    };
  },
  { describe, it, expect },
);

// ---- Arguments ------------------------------------------------------------------------------------

describe('sess_response recent: arguments', () => {
  const code = (raw: unknown) => {
    try {
      parseResponseQuery(raw);
    } catch (error) {
      expect(error).toBeInstanceOf(AdapterError);
      return (error as AdapterError).code;
    }
    return undefined;
  };

  it('takes recent alone, or with a cursor it returned', () => {
    expect(parseResponseQuery({ recent: true })).toEqual({ kind: 'recent' });
    const position = { createdAt: '2026-12-19T10:02:11.123456Z', handle: generateHandle() };
    const cursor = encodeRecentCursor(position);
    expect(cursor.length).toBeLessThanOrEqual(200);
    expect(parseResponseQuery({ recent: true, cursor })).toEqual({ kind: 'recent', before: position });
  });

  it('refuses recent beside a handle, revision, wait, inbox selector, view or name check', () => {
    for (const extra of [
      { handle: generateHandle() },
      { revision: 1 },
      { wait_ms: 0 },
      { inbox: 'chemistry-4b' },
      { list_inboxes: true },
      { view: 'all' },
      { check_names: ['chemistry-4b'] },
    ])
      expect(code({ recent: true, ...extra }), JSON.stringify(extra)).toBe('INVALID_ARGUMENTS');
    expect(code({ recent: false })).toBe('INVALID_ARGUMENTS');
    expect(code({ recent: 'yes' })).toBe('INVALID_ARGUMENTS');
  });

  it('refuses a cursor it did not return: another version, a changed byte, a malformed position, an inbox cursor', () => {
    const good = encodeRecentCursor({ createdAt: recentTime(5), handle: generateHandle() });
    const body = good.slice(3);
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
    const json = (value: unknown) => `r1.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
    const bad = [
      `r2.${body}`,
      body,
      `r1.${flip(body, 5)}`,
      `r1.${body}=`,
      `r1.${body}.`,
      'c1',
      json({ t: 'yesterday', h: generateHandle() }),
      json({ t: recentTime(1), h: 'sh_short' }),
      json({ t: recentTime(1), h: generateHandle(), x: 1 }),
      json({ t: '2026-02-30T00:00:00.000Z', h: generateHandle() }),
      json([recentTime(1), generateHandle()]),
    ];
    for (const cursor of bad) {
      expect(decodeRecentCursor(cursor), cursor).toBeUndefined();
      expect(code({ recent: true, cursor }), cursor).toBe('INVALID_ARGUMENTS');
    }
    try {
      parseResponseQuery({ recent: true, cursor: 'c1' });
    } catch (error) {
      expect((error as AdapterError).message).toBe(RECENT_MESSAGES.badCursor);
    }
  });

  it('maps each recorded state once, and leaves out a state it does not show', () => {
    expect(
      ['waiting', 'needs_resume', 'answered', 'publish_pending', 'complete_pending', 'completed'].map((s) =>
        cachedState('exchange', s, false),
      ),
    ).toEqual(['waiting', 'waiting', 'answered', 'change_pending', 'change_pending', 'completed']);
    expect(cachedState('exchange', 'blocked', true)).toBe('expired');
    expect(cachedState('exchange', 'blocked', false)).toBe('needs_review');
    expect(cachedState('group_ask', 'waiting', false)).toBe('open');
    expect(cachedState('group_ask', 'completed', false)).toBe('closed');
    for (const s of ['create_intent', 'create_unknown', 'other'])
      expect(cachedState('exchange', s, false)).toBeUndefined();
    expect(cachedState('group_ask', 'answered', false)).toBeUndefined();
  });
});

// ---- The catalog -----------------------------------------------------------------------------------

describe('sess_response recent: the catalog', () => {
  it('adds a selector to sess_response, which stays read-only; no tool is added', () => {
    // The six base tools; the sixteen of the full hosted catalog are held by catalog.test.ts.
    expect(TOOLS).toHaveLength(6);
    const tool = TOOLS.find((t) => t.name === 'sess_response')!;
    expect((tool.inputSchema.properties as Record<string, unknown>).recent).toMatchObject({ const: true });
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(tool.description).toContain(RECENT_RULE);
    // The receipt check stays last.
    expect(tool.description.indexOf(RECENT_RULE)).toBeLessThan(tool.description.length - RECENT_RULE.length);
    expect(tool.outputSchema.anyOf).toContainEqual({
      required: ['recent', 'next_cursor'],
    });
  });

  it('says what each kind is in the signed words, never as a person (signed 2026-12-19)', () => {
    // Changed expectation: was "exchange: one person. group_ask: one link for many people."
    // And its last sentence, as every list of values that a later release may add to.
    expect(RECENT_RESULT.kind).toBe(
      'exchange: one private link. group_ask: one link many can answer. These are the values in this release.',
    );
    const tool = TOOLS.find((t) => t.name === 'sess_response')!;
    expect(JSON.stringify(tool.outputSchema)).toContain(JSON.stringify(RECENT_RESULT.kind));
  });
});

// ---- A local server --------------------------------------------------------------------------------

/** Every file under `root`: its bytes and modification time. */
function snapshot(root: string): Map<string, { bytes: string; mtime: number }> {
  const out = new Map<string, { bytes: string; mtime: number }>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.set(path, { bytes: readFileSync(path, 'base64'), mtime: statSync(path).mtimeMs });
    }
  };
  walk(root);
  return out;
}

describe('sess_response recent: a local server', () => {
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    dir.cleanup();
  });

  async function connect(fake: FakeSess, name = 'test-client') {
    const created = createSessMcpServer({
      env: env(dir.path),
      createClient: clientFor(fake),
      diagnostics: () => undefined,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await created.connect(serverTransport);
    const client = new Client({ name, version: '0.0.0' });
    await client.connect(clientTransport);
    return client;
  }
  const call = async (client: Client, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'sess_response', arguments: args });
    return {
      result,
      payload: JSON.parse((result.content as { text: string }[])[0]!.text.split('\n\n').at(-1)!),
    };
  };

  it('lists what an earlier conversation made, with no request, credential or write, then reads the chosen one', async () => {
    const fake = new FakeSess();
    const earlier = await connect(fake);
    const made = await earlier.callTool({ name: 'sess_request', arguments: { interaction: ROUND_1 } });
    const { handle, revision } = (made.structuredContent as any).interaction;
    await earlier.close();

    // A fresh conversation: a new server process on the same profile.
    const fresh = await connect(fake);
    const calls = fake.calls.length;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const before = snapshot(dir.path);
    const { result, payload } = await call(fresh, { recent: true });
    expect(result.isError).toBeFalsy();
    expect(payload).toEqual({
      recent: [
        {
          handle,
          kind: 'exchange',
          created_at: expect.any(String),
          revision,
          cached_state: 'waiting',
          cached_at: expect.any(String),
        },
      ],
      next_cursor: null,
    });
    expect(result.structuredContent).toEqual(payload);
    expect(JSON.stringify(payload)).not.toContain(fake.humanUrl);
    expect(JSON.stringify(payload)).not.toContain('ses_');
    // Nothing was sent to Sess and nothing on disk changed.
    expect(fake.calls.length).toBe(calls);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(snapshot(dir.path)).toEqual(before);

    // The person chooses it: the existing read, which goes to Sess.
    const read = await fresh.callTool({ name: 'sess_response', arguments: { handle, revision, wait_ms: 0 } });
    expect((read.structuredContent as any).interaction.state).toBe('waiting');
    expect(fake.calls.length).toBeGreaterThan(calls);
  });

  it('pages by cursor, newest first; another profile and a rotated key are never listed; corrupt files are left as they are', async () => {
    const mine = await ProfileHandleStore.open(dir.path, 'default', ORIGIN, API_KEY);
    const records = Array.from({ length: RECENT_PAGE_SIZE + 3 }, (_, n) =>
      n === 0
        ? recentGroupAskRecord(mine.binding, recentTime(n))
        : recentExchangeRecord(mine.binding, recentTime(n)),
    );
    for (const r of records) await mine.save(r);
    // Ties: two more at one later instant.
    const tied = [
      recentExchangeRecord(mine.binding, recentTime(RECENT_PAGE_SIZE + 9)),
      recentExchangeRecord(mine.binding, recentTime(RECENT_PAGE_SIZE + 9)),
    ];
    for (const r of tied) await mine.save(r);
    // Never listed: a start, a held grant, failed and blocked creates, a corrupt file.
    await mine.save(intentRecord(mine.binding, 'recent-start-00000009'));
    await mine.save(heldGrantRecord(mine.binding));
    await mine.save(recentCreateRecord(mine.binding, recentTime(1), 'create_unknown'));
    await mine.save(recentCreateRecord(mine.binding, recentTime(2), 'blocked'));
    const corrupt = join(dir.path, 'profiles', 'default', 'handles', `${generateHandle()}.json`);
    writeFileSync(corrupt, 'garbage', { mode: 0o600 });
    // Another origin's and a rotated key's records in the same profile; another profile's.
    const otherOrigin = await ProfileHandleStore.open(dir.path, 'default', 'https://api.other.test', API_KEY);
    const rotated = await ProfileHandleStore.open(dir.path, 'default', ORIGIN, 'synthetic-owner-key-two');
    const otherProfile = await ProfileHandleStore.open(dir.path, 'other', ORIGIN, API_KEY);
    const foreign = [
      recentExchangeRecord(otherOrigin.binding, recentTime(50)),
      recentExchangeRecord(rotated.binding, recentTime(51)),
      recentExchangeRecord(otherProfile.binding, recentTime(52)),
    ];
    await otherOrigin.save(foreign[0]!);
    await rotated.save(foreign[1]!);
    await otherProfile.save(foreign[2]!);
    // Another profile's directory cannot even be opened: listing never tries.
    const otherDir = join(dir.path, 'profiles', 'other');
    chmodSync(otherDir, 0o000);
    try {
      const fake = new FakeSess();
      const client = await connect(fake);
      const listed: any[] = [];
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const { result, payload } = await call(client, cursor ? { recent: true, cursor } : { recent: true });
        expect(result.isError).toBeFalsy();
        expect(payload.recent.length).toBeLessThanOrEqual(RECENT_PAGE_SIZE);
        listed.push(...payload.recent);
        cursor = payload.next_cursor;
        pages++;
      } while (cursor);
      expect(pages).toBe(2);
      const expected = [...records, ...tied].map((r) => r.handle);
      expect(listed.map((i) => i.handle).sort()).toEqual(expected.sort());
      // Newest first; the two tied by handle, descending.
      expect(listed.slice(0, 2).map((i) => i.handle)).toEqual(
        tied
          .map((r) => r.handle)
          .sort()
          .reverse(),
      );
      expect(listed.at(-1)).toMatchObject({
        handle: records[0]!.handle,
        kind: 'group_ask',
        cached_state: 'open',
      });
      expect(readFileSync(corrupt, 'utf8')).toBe('garbage');
      expect(fake.calls).toEqual([]);
    } finally {
      chmodSync(otherDir, 0o700);
    }
  });

  it('gives the same list to two clients of any name: no client-specific path', async () => {
    const mine = await ProfileHandleStore.open(dir.path, 'default', ORIGIN, API_KEY);
    for (let n = 0; n < 3; n++) await mine.save(recentExchangeRecord(mine.binding, recentTime(n)));
    const fake = new FakeSess();
    const one = await call(await connect(fake, 'claude-ai'), { recent: true });
    const two = await call(await connect(fake, 'openai-mcp'), { recent: true });
    expect(two.payload).toEqual(one.payload);
    expect(one.payload.recent).toHaveLength(3);
  });

  it('shows a link that lapsed while recorded as waiting as waiting, with when it was seen; the chosen read says expired', async () => {
    const mine = await ProfileHandleStore.open(dir.path, 'default', ORIGIN, API_KEY);
    const expired = recentExchangeRecord(mine.binding, recentTime(10), 'blocked', {
      blockedReason: 'LINK_EXPIRED',
    });
    const waiting = recentExchangeRecord(mine.binding, recentTime(11));
    await mine.save(expired);
    await mine.save(waiting);
    const fake = new FakeSess();
    const { payload } = await call(await connect(fake), { recent: true });
    expect(payload.recent.map((i: any) => [i.handle, i.cached_state, i.cached_at])).toEqual([
      [waiting.handle, 'waiting', waiting.updatedAt],
      [expired.handle, 'expired', expired.updatedAt],
    ]);
    expect(fake.calls).toEqual([]);
  });
});

// ---- A hosted connection ----------------------------------------------------------------------------

describe('sess_response recent: a hosted connection', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  const recent = async (token: string, args: Record<string, unknown> = { recent: true }) => {
    const client = await modernClient(h!.url, token);
    try {
      const result = await client.callTool({ name: 'sess_response', arguments: args });
      return { result, payload: toolPayload(result) };
    } finally {
      await client.close();
    }
  };

  it('lists the connection’s own work, never asks for its credential, survives a refresh and shows nothing to another connection, host or generation', async () => {
    let minted = 0;
    h = await startHttp({ credential: (who) => () => (minted++, who.sessCredential) });
    const client = await modernClient(h.url, 'mcp-token-alice');
    const made = await client.callTool({ name: 'sess_request', arguments: { interaction: ROUND_1 } });
    await client.close();
    const exchange = (made.structuredContent as any).interaction.handle;
    // A group Ask this connection made later (its record, as sess_ask with respondents saves it).
    const view = h.backend.view(h.backend.opened[0]!);
    const later = new Date(Date.parse((await view.load(exchange)).createdAt) + 1000).toISOString();
    const askRecord = recentGroupAskRecord(view.binding, later);
    await view.save(askRecord);
    const group = askRecord.handle;
    const calls = Object.values(h.fakes).map((f) => f.calls.length);
    minted = 0;

    const { result, payload } = await recent('mcp-token-alice');
    expect(result.isError).toBeFalsy();
    expect(payload.recent.map((i: any) => [i.handle, i.kind, i.cached_state])).toEqual([
      [group, 'group_ask', 'open'],
      [exchange, 'exchange', 'waiting'],
    ]);
    expect(payload.next_cursor).toBeNull();
    // No credential, no request to Sess.
    expect(minted).toBe(0);
    expect(Object.values(h.fakes).map((f) => f.calls.length)).toEqual(calls);
    // A refreshed token of the same grant lists the same.
    expect((await recent('mcp-token-alice-refreshed')).payload).toEqual(payload);
    // Another user, another workspace, the same user through a second host, and a re-issued grant
    // see none of it.
    for (const token of [
      'mcp-token-bob',
      'mcp-token-carol',
      'mcp-token-alice-host-two',
      'mcp-token-alice-regranted',
    ])
      expect((await recent(token)).payload, token).toEqual({ recent: [], next_cursor: null });
    expect(minted).toBe(0);
  });

  /** A hosted store's view with `list` replaced (the Sess runtime's seam, structurally). */
  const withList = (list: HandleStore['list'] | undefined) => {
    const backend = new MemoryHandleBackend();
    return startHttp({
      backend,
      overrides: {
        handleStore: (binding) => {
          const view = backend.view(binding);
          const { list: _own, ...rest } = view;
          return (list ? { ...rest, list } : rest) as HandleStore;
        },
      },
    });
  };

  it('maps the hosted seam’s page: microsecond times, every state once, an unknown state left out, the position passed back exactly', async () => {
    const seen: unknown[] = [];
    const handles = Array.from({ length: 9 }, () => generateHandle());
    const at = (n: number) => `2026-12-19T10:00:0${n}.123456Z`;
    const page: RecentPage = {
      items: [
        ['waiting', false, 'exchange'],
        ['answered', false, 'exchange'],
        ['complete_pending', false, 'exchange'],
        ['completed', false, 'exchange'],
        ['blocked', true, 'exchange'],
        ['blocked', false, 'exchange'],
        ['waiting', false, 'group_ask'],
        ['completed', false, 'group_ask'],
        ['create_unknown', false, 'exchange'],
      ].map(([state, linkExpired, kind], n) => ({
        handle: handles[n]!,
        kind: kind as 'exchange' | 'group_ask',
        createdAt: at(9 - n),
        revision: 1,
        state: state as string,
        linkExpired: linkExpired as boolean,
        updatedAt: at(9 - n),
      })),
      next: { createdAt: at(1), handle: handles[8]! },
    };
    h = await withList(async (query) => {
      seen.push(query);
      return page;
    });
    const first = await recent('mcp-token-alice');
    expect(first.payload.recent.map((i: any) => i.cached_state)).toEqual([
      'waiting',
      'answered',
      'change_pending',
      'completed',
      'expired',
      'needs_review',
      'open',
      'closed',
    ]);
    expect(first.payload.recent[0]).toEqual({
      handle: handles[0],
      kind: 'exchange',
      created_at: at(9),
      revision: 1,
      cached_state: 'waiting',
      cached_at: at(9),
    });
    expect(first.payload.next_cursor).toMatch(/^r1\./);
    await recent('mcp-token-alice', { recent: true, cursor: first.payload.next_cursor });
    expect(seen).toEqual([{}, { before: { createdAt: at(1), handle: handles[8] } }]);
  });

  it('refuses NOT_CONFIGURED on a store that cannot list, with nothing read', async () => {
    h = await withList(undefined);
    const { result, payload } = await recent('mcp-token-alice');
    expect(result.isError).toBe(true);
    expect(payload.error).toMatchObject({ code: 'NOT_CONFIGURED', message: RECENT_MESSAGES.notConfigured });
    expect(h.fakes['sess-cred-alice']!.calls).toEqual([]);
  });

  it('refuses WORKSPACE_SUSPENDED when the store says the workspace is switched off, and INVALID_ARGUMENTS for a position it refuses, in its own words', async () => {
    class HostedStoreError extends Error {
      constructor(readonly code: string) {
        super(`store words for ${code}`);
      }
    }
    let next = 'WORKSPACE_SUSPENDED';
    h = await withList(async () => {
      throw new HostedStoreError(next);
    });
    let got = await recent('mcp-token-alice');
    expect(got.payload.error).toMatchObject({
      code: 'WORKSPACE_SUSPENDED',
      message: RECENT_MESSAGES.suspended,
    });
    next = 'INVALID_ARGUMENTS';
    got = await recent('mcp-token-alice');
    expect(got.payload.error).toMatchObject({
      code: 'INVALID_ARGUMENTS',
      message: RECENT_MESSAGES.badCursor,
    });
    next = 'STATE_STORE_ERROR';
    got = await recent('mcp-token-alice');
    expect(got.payload.error).toMatchObject({
      code: 'STATE_STORE_ERROR',
      message: RECENT_MESSAGES.unavailable,
    });
    expect(JSON.stringify(got.payload)).not.toContain('store words');
  });
});
