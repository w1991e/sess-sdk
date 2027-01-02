// Progress checks on the installed SDK, which has none: nothing of them is listed, and a call is refused
// before anything is asked of Sess. When the pin moves to an SDK that has them, this file goes.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { InvocationApi, RunOperations } from '../src/agents.js';
import { hostedTools } from '../src/http.js';
import { createSessMcpServer } from '../src/server.js';
import { statusAvailable } from '../src/status-sdk.js';
import { STATUS_MESSAGES } from '../src/status-words.js';
import { ProfileHandleStore } from '../src/store.js';
import { ROUND_1, tempDir } from './helpers.js';
import { modernClient, startHttp, toolPayload } from './http-helpers.js';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

describe('status on an SDK without status checks', () => {
  it('is not listed', () => {
    expect(statusAvailable()).toBe(false);
    const tools = hostedTools(['sess:interact', 'sess:inboxes', 'sess:invoke']);
    for (const name of ['sess_response', 'sess_read_run']) {
      const tool = tools.find((t) => t.name === name)!;
      for (const field of ['status', 'session_id'])
        expect(Object.keys(tool.inputSchema.properties)).not.toContain(field);
      for (const result of ['progress', 'respondent'])
        expect(Object.keys(tool.outputSchema.properties)).not.toContain(result);
    }
  });

  it('is refused, and the answer is not read instead', async () => {
    const h = await startHttp();
    closers.push(() => h.close());
    const client = await modernClient(h.url, 'mcp-token-alice');
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) =>
      toolPayload(await client.callTool({ name, arguments: args }));
    const { handle } = (await call('sess_request', { interaction: ROUND_1 })).interaction;
    const sess = h.fakes['sess-cred-alice']!;
    const before = sess.calls.length;
    expect((await call('sess_response', { handle, status: true })).error).toMatchObject({
      code: 'NOT_CONFIGURED',
      message: STATUS_MESSAGES.notConfigured,
    });
    expect((await call('sess_response', { inbox: 'team-lunch', status: true })).error).toMatchObject({
      code: 'NOT_CONFIGURED',
      message: STATUS_MESSAGES.notConfigured,
    });
    // One respondent's read needs the same check. This handle is a private one, so it is refused as that.
    expect(
      (await call('sess_response', { handle, revision: 1, session_id: 'ses_00000000000000000000000009' }))
        .error.code,
    ).toBe('INVALID_ARGUMENTS');
    expect(sess.calls).toHaveLength(before);
  });

  it('is refused for a run, active or completed, through a client that checks results', async () => {
    const at = new Date().toISOString();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const agent = `tgt_${'0'.repeat(25)}1`;
    const origin = 'https://mcp.sess.test';
    const inv: InvocationApi = {
      id: `inv_${'0'.repeat(25)}1`,
      status: 'dispatched',
      reason: null,
      target_version: 1,
      created_at: at,
      expires_at: later,
      finished_at: null,
      result: null,
    };
    let reads = 0;
    const unused = async () => {
      throw new Error('not used');
    };
    // The run operations of an SDK without status checks: no `status`.
    const runs: RunOperations = {
      runnable: async () => [],
      issueGrant: async () => ({
        grant: {
          id: `tgr_${'0'.repeat(25)}1`,
          target_id: agent,
          target_version: 1,
          audience: origin,
          expires_at: later,
          revoked_at: null,
        },
        secret: `sess_gr_${'A'.repeat(43)}`,
      }),
      revokeGrant: unused,
      start: async () => ({
        invocation: structuredClone(inv),
        replayed: false,
        participantCredential: `sess_pc_${'C'.repeat(43)}`,
      }),
      retrieve: async () => {
        reads++;
        return structuredClone(inv);
      },
      cancel: unused,
    };
    const dir = tempDir();
    closers.push(async () => dir.cleanup());
    const store = await ProfileHandleStore.open(
      dir.path,
      'default',
      'https://api.sess.test',
      'synthetic-owner-key-one',
    );
    const { connect } = createSessMcpServer({
      context: async () => ({
        client: { sessions: {} as never, receipts: {} as never, runs },
        store,
        maxWaitMs: 0,
        startOrigin: origin,
      }),
      diagnostics: () => {},
      invoking: true,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await connect(serverSide);
    const client = new Client({ name: 'status-pinned-test', version: '0.0.0' });
    await client.connect(clientSide);
    closers.push(() => client.close());
    // The client checks a result against the listed output schema only once it has the list.
    await client.listTools();
    const call = async (name: string, args: Record<string, unknown>) =>
      toolPayload((await client.callTool({ name, arguments: args })) as { structuredContent?: unknown });
    const run = { action: 'run', start_id: 'start-status-pinned-01' };
    await call('sess_invoke', { action: 'allow_start', agent });
    await call('sess_invoke', { ...run, action: 'start', agent, input: {} });
    const refused = { code: 'NOT_CONFIGURED', message: STATUS_MESSAGES.notConfigured };
    expect((await call('sess_read_run', { ...run, status: true })).error).toMatchObject(refused);
    expect(reads).toBe(0);
    // Read to its end: the run is now answered from this connection's own record.
    Object.assign(inv, { status: 'completed', result: { summary: 'done' }, finished_at: at });
    expect((await call('sess_read_run', run)).run.result).toEqual({ summary: 'done' });
    expect(reads).toBe(1);
    expect((await call('sess_read_run', { ...run, status: true })).error).toMatchObject(refused);
    expect(reads).toBe(1);
  });
});
