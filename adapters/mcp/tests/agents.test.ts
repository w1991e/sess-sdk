// sess_agent and sess_invoke (sess-mcp-tools/10): scope-gated listing, management with the
// connection's own credential, and private starts whose recovery never mints a new grant or
// request ID. A fake Sess agent API stands in for the routes (its replay key is the grant and the
// request ID, as Sess's is); the stores are the local profile store and the hosted-style store.
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SessError } from '@sess.si/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { agentsAvailableOn, runnableReader, sdkAgentOperations, sdkRunOperations } from '../src/agent-sdk.js';
import {
  AGENTS_SCOPE,
  AGENT_MESSAGES,
  INVOKE_SCOPE,
  READER_MESSAGES,
  RUN_UNKNOWN_NOTE,
} from '../src/agent-words.js';
import {
  AGENT_ACTION_HINTS,
  INVOKE_ACTION_HINTS,
  agentReader,
  runnableOf,
  type AgentReadOperations,
  type RunReadOperations,
  type AgentOperations,
  type InvocationApi,
  type RunOperations,
  type TargetApi,
} from '../src/agents.js';
import { createSessMcpServer } from '../src/server.js';
import { ProfileHandleStore, grantBinding, startHandle, type HandleStore } from '../src/store.js';
import { startStoreContract } from '../src/testing/start-contract.js';
import {
  AGENT_TOOL,
  INVOKE_TOOL,
  READ_AGENT_TOOL,
  READ_RUN_TOOL,
  TOOL_CATALOG,
  agentResultSchema,
  invokeResultSchema,
  listedTools,
} from '../src/tools.js';
import { tempDir } from './helpers.js';
import { PRINCIPALS, SCOPE, modernClient, startHttp, toolPayload, type Harness } from './http-helpers.js';
import { MemoryHandleBackend } from './memory-store.js';

const START_ORIGIN = 'https://mcp.sess.test';
const T0 = Date.parse('2026-12-18T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, '0')}`;
const secretOf = (kind: 'gr' | 'pc') => `sess_${kind}_${randomBytes(32).toString('base64url')}`;
const apiError = (status: number, code: string, reason?: string) =>
  new SessError('api', 'The Sess API returned an error. See the status and code fields.', {
    status,
    code,
    ...(reason ? { reason } : {}),
    outcome: 'rejected',
  });
const lost = () => new SessError('unknown_outcome', 'The outcome is not known.', { outcome: 'unknown' });

type Fault = 'drop_before' | 'drop_after' | 'rate_limited' | 'conflict';
const FINAL = ['completed', 'failed', 'cancelled', 'expired'];

/**
 * A stand-in for Sess's agent routes for one connection: registration keyed by its
 * Idempotency-Key, verification, sharing, one live start grant per connection and agent (an
 * earlier one with a run not ended is never replaced: start_unresolved), and admission keyed by
 * the grant and the request ID (the same input replays 200, another is 409).
 */
class FakeAgentApi {
  now = T0;
  targets = new Map<string, TargetApi & { wellKnownBody?: string }>();
  grants = new Map<
    string,
    {
      id: string;
      secret: string;
      agent: string;
      version: number;
      audience: string;
      expiresAt: number;
      revoked: boolean;
    }
  >();
  runs = new Map<
    string,
    { inv: InvocationApi; grant: string; requestId: string; input: string; participant: string }
  >();
  keys = new Map<string, { body: string; agent: string }>();
  log: string[] = [];
  sends: { grant: string; requestId: string; input: string; origin: string }[] = [];
  faults: Partial<Record<'register' | 'issue' | 'start' | 'verify', Fault[]>> = {};
  /** What Sess says of a shared address's readiness on the next share: set by each test. */
  readiness: { missing: string[]; can_start: boolean } = { missing: [], can_start: true };
  #n = 0;

  #fault(kind: keyof FakeAgentApi['faults']): Fault | undefined {
    return this.faults[kind]?.shift();
  }
  addTarget(
    opts: { verified?: boolean; enabled?: boolean; audiences?: string[]; verifiedFor?: number } = {},
  ): string {
    const agent = id('tgt', ++this.#n);
    const verified = opts.verified ?? true;
    this.targets.set(agent, {
      id: agent,
      endpoint: 'https://agent.example/run',
      version: 1,
      capability: { name: 'weekly-report', version: '1', input_schema: { type: 'object' } },
      grant: { audiences: opts.audiences ?? [START_ORIGIN], lifetime_seconds: 3600 },
      budget: { max_concurrent: 2, max_starts_per_day: 100 },
      enabled: opts.enabled ?? true,
      verification: {
        status: verified ? 'verified' : 'pending',
        token: 'publishable-challenge-text',
        well_known_url: 'https://agent.example/.well-known/sess-target.json',
        verified_at: verified ? new Date(this.now).toISOString() : null,
        expires_at: verified ? new Date(this.now + (opts.verifiedFor ?? 30 * 24 * HOUR)).toISOString() : null,
      },
      counts: { started: 0, completed: 0 },
      sharing: {
        name: null,
        shared: false,
        title: null,
        description: null,
        attribution: null,
        ask_again: false,
        can_start: false,
        missing: [],
      },
      default_expires_in: null,
    });
    return agent;
  }
  #target(agent: string) {
    const t = this.targets.get(agent);
    if (!t) throw apiError(404, 'NOT_FOUND');
    return t;
  }
  admissions(): number {
    return this.runs.size;
  }
  issues(): number {
    return this.log.filter((l) => l === 'issue').length;
  }
  finish(run: string, status = 'completed') {
    const r = this.runs.get(run)!;
    r.inv = {
      ...r.inv,
      status,
      finished_at: new Date(this.now).toISOString(),
      result: status === 'completed' ? { summary: 'done' } : null,
    };
  }

  agents(): AgentOperations {
    return {
      list: async () => [...this.targets.values()].map((t) => structuredClone(t)),
      retrieve: async (agent) => structuredClone(this.#target(agent)),
      register: async (body, { idempotencyKey }) => {
        this.log.push('register');
        const fault = this.#fault('register');
        if (fault === 'drop_before') throw lost();
        const text = JSON.stringify(body);
        const seen = this.keys.get(idempotencyKey);
        if (seen && seen.body !== text) throw apiError(409, 'IDEMPOTENCY_CONFLICT');
        const agent =
          seen?.agent ?? this.addTarget({ verified: false, audiences: (body.grant as any).audiences });
        this.keys.set(idempotencyKey, { body: text, agent });
        if (fault === 'drop_after') throw lost();
        return structuredClone(this.#target(agent));
      },
      update: async (agent, patch) => {
        const t = this.#target(agent);
        if (patch.enabled !== undefined) t.enabled = patch.enabled as boolean;
        if (patch.default_expires_in !== undefined)
          t.default_expires_in = patch.default_expires_in as number | null;
        if (patch.grant) {
          t.grant = patch.grant as never;
          t.version++;
        }
        return structuredClone(t);
      },
      share: async (agent, settings) => {
        const t = this.#target(agent);
        if (settings.name === 'taken-name') throw apiError(409, 'TARGET_NAME_TAKEN');
        t.sharing = {
          ...t.sharing,
          name: (settings.name as string) ?? t.sharing.name,
          title: (settings.title as string) ?? t.sharing.title,
          // Left out keeps what is there; null clears it (Sess's sharing PATCH).
          ...(settings.description !== undefined
            ? { description: settings.description as string | null }
            : {}),
          ...(settings.attribution !== undefined
            ? { attribution: settings.attribution as string | null }
            : {}),
          ...(settings.ask_again !== undefined ? { ask_again: settings.ask_again as boolean } : {}),
          shared: true,
        };
        // A first share names the address and titles it; a fixture without them is not a share Sess
        // takes, so it fails here rather than passing as one.
        if (!t.sharing.name || !t.sharing.title)
          throw new Error('fixture: a first share needs a name and a title');
        // Readiness is the service's to work out; the fake returns what the test says it is.
        t.sharing.missing = [...this.readiness.missing];
        t.sharing.can_start = this.readiness.can_start;
        return structuredClone(t);
      },
      unshare: async (agent) => {
        const t = this.#target(agent);
        t.sharing = { ...t.sharing, shared: false, can_start: false };
        return structuredClone(t);
      },
      verify: async (agent) => {
        const t = this.#target(agent);
        if (this.#fault('verify') === 'conflict')
          throw apiError(422, 'TARGET_VERIFICATION_FAILED', 'bad_answer');
        t.verification = {
          ...t.verification,
          status: 'verified',
          verified_at: new Date(this.now).toISOString(),
          expires_at: new Date(this.now + 30 * 24 * HOUR).toISOString(),
        };
        return structuredClone(t);
      },
    };
  }

  runOps(): RunOperations {
    return {
      runnable: async (origin) =>
        [...this.targets.values()].map((t) => runnableOf(structuredClone(t), origin)),
      issueGrant: async (agent, audience) => {
        this.log.push('issue');
        const t = this.#target(agent);
        if (!t.enabled) throw apiError(409, 'ACTION_NOT_ALLOWED', 'disabled');
        if (t.verification.status !== 'verified') throw apiError(409, 'ACTION_NOT_ALLOWED', 'unverified');
        if (!t.grant.audiences.includes(audience)) throw apiError(400, 'VALIDATION_FAILED', 'audience');
        const live = [...this.grants.values()].filter(
          (g) => g.agent === agent && !g.revoked && g.expiresAt > this.now,
        );
        // Sess's rule: an earlier grant with a run not ended is never replaced.
        if (
          live.some((g) =>
            [...this.runs.values()].some((r) => r.grant === g.id && !FINAL.includes(r.inv.status)),
          )
        )
          throw apiError(409, 'ACTION_NOT_ALLOWED', 'start_unresolved');
        for (const g of live) g.revoked = true;
        const grant = {
          id: id('tgr', ++this.#n),
          secret: secretOf('gr'),
          agent,
          version: t.version,
          audience,
          expiresAt: this.now + HOUR,
          revoked: false,
        };
        this.grants.set(grant.id, grant);
        if (this.#fault('issue') === 'drop_after') throw lost();
        return {
          grant: {
            id: grant.id,
            target_id: agent,
            target_version: t.version,
            audience,
            expires_at: new Date(grant.expiresAt).toISOString(),
            revoked_at: null,
          },
          secret: grant.secret,
        };
      },
      revokeGrant: async (agent, grantId) => {
        const g = this.grants.get(grantId);
        if (!g || g.agent !== agent) throw apiError(404, 'NOT_FOUND');
        g.revoked = true;
        return {
          id: g.id,
          target_id: agent,
          target_version: g.version,
          audience: g.audience,
          expires_at: new Date(g.expiresAt).toISOString(),
          revoked_at: new Date(this.now).toISOString(),
        };
      },
      start: async ({ grant, origin, requestId, input }) => {
        const text = JSON.stringify(input);
        this.sends.push({ grant, requestId, input: text, origin });
        const fault = this.#fault('start');
        if (fault === 'drop_before') throw lost();
        if (fault === 'rate_limited') throw apiError(429, 'RATE_LIMITED', 'client_daily');
        if (fault === 'conflict') throw apiError(409, 'IDEMPOTENCY_CONFLICT');
        const g = [...this.grants.values()].find((x) => x.secret === grant);
        if (!g || g.revoked || g.expiresAt <= this.now || g.audience !== origin)
          throw apiError(404, 'NOT_FOUND');
        const replay = [...this.runs.values()].find((r) => r.grant === g.id && r.requestId === requestId);
        let out;
        if (replay) {
          if (replay.input !== text) throw apiError(409, 'IDEMPOTENCY_CONFLICT');
          out = {
            invocation: structuredClone(replay.inv),
            replayed: true,
            participantCredential: replay.participant,
          };
        } else {
          if (this.#target(g.agent).version !== g.version) throw apiError(409, 'TARGET_VERSION_CONFLICT');
          const inv: InvocationApi = {
            id: id('inv', ++this.#n),
            status: 'admitted',
            reason: null,
            target_version: g.version,
            created_at: new Date(this.now).toISOString(),
            expires_at: new Date(this.now + HOUR).toISOString(),
            finished_at: null,
            result: null,
          };
          const participant = secretOf('pc');
          this.runs.set(inv.id, { inv, grant: g.id, requestId, input: text, participant });
          out = { invocation: structuredClone(inv), replayed: false, participantCredential: participant };
        }
        if (fault === 'drop_after') throw lost();
        return out;
      },
      retrieve: async (run, participant) => {
        const r = this.runs.get(run);
        if (!r || r.participant !== participant) throw apiError(404, 'NOT_FOUND');
        return structuredClone(r.inv);
      },
      cancel: async (run, participant) => {
        const r = this.runs.get(run);
        if (!r || r.participant !== participant) throw apiError(404, 'NOT_FOUND');
        if (FINAL.includes(r.inv.status)) throw apiError(409, 'INVOCATION_TERMINAL');
        r.inv = { ...r.inv, status: 'cancelled', finished_at: new Date(this.now).toISOString() };
        return structuredClone(r.inv);
      },
    };
  }
}

/** Every text a tool returned, and every diagnostic line, for the secrets scan. */
const seen: string[] = [];

interface Tools {
  agent(args: Record<string, unknown>): Promise<any>;
  invoke(args: Record<string, unknown>): Promise<any>;
  /** One tool by its name, as given. */
  call(name: string, args: Record<string, unknown>): Promise<any>;
  list(): Promise<string[]>;
}

/** A connected server over `store` and `api` (one process); a second call is a restart. */
async function connect(
  store: HandleStore,
  api: FakeAgentApi,
  options: { agents?: boolean; invoking?: boolean; startOrigin?: string | null } = {},
): Promise<Tools> {
  const { connect: attach } = createSessMcpServer({
    context: async () => ({
      client: { sessions: {} as never, receipts: {} as never, agents: api.agents(), runs: api.runOps() },
      store,
      maxWaitMs: 0,
      ...(options.startOrigin === null ? {} : { startOrigin: options.startOrigin ?? START_ORIGIN }),
    }),
    diagnostics: (event, fields = {}) => seen.push(`${event} ${JSON.stringify(fields)}`),
    agents: options.agents ?? true,
    invoking: options.invoking ?? true,
    now: () => new Date(api.now),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await attach(serverSide);
  const client = new Client({ name: 'agents-test', version: '0.0.0' });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    seen.push(text);
    const parsed = JSON.parse(text);
    if (result.isError) return parsed;
    expect(result.structuredContent).toEqual(parsed);
    return parsed;
  };
  // The reads go to their readers (sess-mcp-tools/13); every other action to its writer.
  return {
    agent: (args) =>
      call(['list', 'status'].includes(args.action as string) ? 'sess_read_agent' : 'sess_agent', args),
    invoke: (args) =>
      call(['list', 'run'].includes(args.action as string) ? 'sess_read_run' : 'sess_invoke', args),
    call,
    list: async () => (await client.listTools()).tools.map((t) => t.name),
  };
}

const STORES: [string, () => Promise<{ open(): Promise<HandleStore>; cleanup(): void }>][] = [
  [
    'local profile store',
    async () => {
      const dir = tempDir();
      return {
        open: () =>
          ProfileHandleStore.open(dir.path, 'default', 'https://api.sess.test', 'synthetic-owner-key-one'),
        cleanup: dir.cleanup,
      };
    },
  ],
  [
    'hosted-style store',
    async () => {
      const backend = new MemoryHandleBackend();
      const binding = grantBinding({
        origin: 'https://api.sess.test',
        workspaceId: 'wks_synthetic',
        principalId: 'usr_alice',
        clientId: 'https://host-one.test/client.json',
        grantId: 'grt_alice_one',
        grantGeneration: 'gen_1',
      });
      return { open: async () => backend.view(binding), cleanup: () => undefined };
    },
  ],
];

// ---- The store contract, on both stores -------------------------------------------------------

startStoreContract(
  'local profile store',
  async () => {
    const dir = tempDir();
    const open = (key: string, profile = 'default') =>
      ProfileHandleStore.open(dir.path, profile, 'https://api.sess.test', key);
    return {
      open: () => open('synthetic-owner-key-one'),
      other: () => open('synthetic-owner-key-one', 'other'),
      later: () => open('synthetic-owner-key-two'),
      cleanup: dir.cleanup,
    };
  },
  { describe, it, expect },
);
startStoreContract(
  'hosted-style store',
  async () => {
    const backend = new MemoryHandleBackend();
    const authority = {
      origin: 'https://api.sess.test',
      workspaceId: 'wks_synthetic',
      principalId: 'usr_alice',
      clientId: 'https://host-one.test/client.json',
      grantId: 'grt_alice_one',
      grantGeneration: 'gen_1',
    };
    return {
      open: async () => backend.view(grantBinding(authority)),
      other: async () =>
        backend.view(grantBinding({ ...authority, workspaceId: 'wks_other', principalId: 'usr_carol' })),
      later: async () => backend.view(grantBinding({ ...authority, grantGeneration: 'gen_2' })),
      cleanup: () => undefined,
    };
  },
  { describe, it, expect },
);

// ---- Listing and permissions ------------------------------------------------------------------

describe('sess_agent and sess_invoke: listing', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  const hosted = async (scopes: string[], options: { startOrigin?: string; operations?: boolean } = {}) => {
    const api = new FakeAgentApi();
    h = await startHttp({
      overrides: {
        authenticate: (request) => {
          if (request.headers.get('authorization') !== 'Bearer mcp-token-alice') return undefined;
          const { sessCredential, ...rest } = PRINCIPALS['mcp-token-alice']!;
          // With the inbox scope, so the six base tools stay listed whole (the inbox's own
          // visibility is catalog.test.ts's 32-combination table).
          return { ...rest, scopes: [...scopes, 'sess:inboxes'], credential: () => sessCredential };
        },
        createClient: () =>
          (options.operations === false
            ? { sessions: {}, receipts: {} }
            : { sessions: {}, receipts: {}, agents: api.agents(), runs: api.runOps() }) as never,
        ...(options.startOrigin ? { startOrigin: options.startOrigin } : {}),
      },
    });
    const client = await modernClient(h.url, 'mcp-token-alice');
    return { api, client };
  };

  it.each([
    ['neither scope', [SCOPE], []],
    ['the agents scope alone', [SCOPE, AGENTS_SCOPE], ['sess_read_agent', 'sess_agent']],
    ['the invoke scope alone', [SCOPE, INVOKE_SCOPE], ['sess_read_run', 'sess_invoke']],
    [
      'both scopes',
      [SCOPE, AGENTS_SCOPE, INVOKE_SCOPE],
      ['sess_read_agent', 'sess_agent', 'sess_read_run', 'sess_invoke'],
    ],
  ])(
    'a hosted connection with %s lists exactly its tools, and a call to the other is refused before anything is sent',
    async (_label, scopes, listed) => {
      const { api, client } = await hosted(scopes as string[], { startOrigin: START_ORIGIN });
      const agent = api.addTarget();
      const names = (await client.listTools()).tools.map((t) => t.name);
      const family = ['sess_read_agent', 'sess_agent', 'sess_read_run', 'sess_invoke'];
      expect(names.filter((n) => family.includes(n))).toEqual(listed);
      // The six tools are listed on every connection.
      expect(names.slice(0, 6)).toEqual([
        'sess_request',
        'sess_response',
        'sess_publish',
        'sess_complete',
        'sess_ask',
        'sess_inbox',
      ]);
      for (const [tool, args, message] of [
        ['sess_read_agent', { action: 'list' }, AGENT_MESSAGES.agentsNotAllowed],
        ['sess_agent', { action: 'verify', agent }, AGENT_MESSAGES.agentsNotAllowed],
        ['sess_read_run', { action: 'list' }, AGENT_MESSAGES.invokeNotAllowed],
        ['sess_invoke', { action: 'allow_start', agent }, AGENT_MESSAGES.invokeNotAllowed],
      ] as const) {
        const result = await client.callTool({ name: tool, arguments: args });
        const payload = toolPayload(result);
        if ((listed as string[]).includes(tool)) expect(payload.error).toBeUndefined();
        else {
          expect(result.isError).toBe(true);
          expect(payload.error).toMatchObject({ code: 'NOT_ALLOWED', message });
        }
      }
      // Only an allowed call reached Sess.
      expect(api.issues()).toBe((listed as string[]).includes('sess_invoke') ? 1 : 0);
    },
  );

  it('lists sess_invoke only where the composition names the origin it starts from, and neither tool on an SDK without the operations', async () => {
    let { client } = await hosted([SCOPE, AGENTS_SCOPE, INVOKE_SCOPE]);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('sess_agent');
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('sess_invoke');
    await h!.close();
    ({ client } = await hosted([SCOPE, AGENTS_SCOPE, INVOKE_SCOPE], {
      startOrigin: START_ORIGIN,
      operations: false,
    }));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('sess_agent');
    expect(names).not.toContain('sess_invoke');
  });

  it('the catalog lists each tool only with its own scope, and the local server lists neither by default', async () => {
    // Changed expectation (sess_verify and sess_receipts follow them in the catalog): the two entries
    // by name, not as the catalog's last two.
    // sess-mcp-tools/13: each reader with its writer's scope.
    const family = ['sess_read_agent', 'sess_agent', 'sess_read_run', 'sess_invoke'];
    const agentEntries = TOOL_CATALOG.filter((e) => family.includes(e.tool.name));
    expect(agentEntries.map((e) => [e.tool.name, e.scopes, e.listedWith])).toEqual([
      ['sess_read_agent', ['sess:interact', 'sess:agents'], 'sess:agents'],
      ['sess_agent', ['sess:interact', 'sess:agents'], 'sess:agents'],
      ['sess_read_run', ['sess:interact', 'sess:invoke'], 'sess:invoke'],
      ['sess_invoke', ['sess:interact', 'sess:invoke'], 'sess:invoke'],
    ]);
    const names = (o: Parameters<typeof listedTools>[0]) => listedTools(o).map((t) => t.name);
    expect(names({ answering: false })).not.toContain('sess_agent');
    expect(names({ answering: false, agents: true })).toContain('sess_agent');
    expect(names({ answering: false, agents: true })).toContain('sess_read_agent');
    expect(names({ answering: false, agents: true })).not.toContain('sess_invoke');
    expect(names({ answering: false, agents: true })).not.toContain('sess_read_run');
    expect(names({ answering: true, invoking: true }).slice(-4)).toEqual([
      'sess_read_link',
      'sess_answer',
      'sess_read_run',
      'sess_invoke',
    ]);
    const dir = tempDir();
    try {
      const { connect: attach } = createSessMcpServer({
        env: { SESS_API_KEY: 'synthetic-owner-key-one', SESS_MCP_STATE_DIR: dir.path },
      });
      const [c, s] = InMemoryTransport.createLinkedPair();
      await attach(s);
      const client = new Client({ name: 't', version: '0' });
      await client.connect(c);
      const local = (await client.listTools()).tools.map((t) => t.name);
      expect(local).not.toContain('sess_agent');
      expect(local).not.toContain('sess_invoke');
    } finally {
      dir.cleanup();
    }
  });

  it('marks each tool as cautiously as its most cautious action, with its approved title', () => {
    // sess-mcp-tools/13: each tool's hints over its own actions; the readers' are all read-only.
    const of = <K extends string>(
      hints: Record<K, { readOnly: boolean; destructive: boolean; idempotent: boolean }>,
      actions: readonly string[],
    ) => actions.map((a) => hints[a as K]);
    for (const [tool, hints] of [
      [READ_AGENT_TOOL, of(AGENT_ACTION_HINTS, READ_AGENT_TOOL.inputSchema.properties.action.enum)],
      [AGENT_TOOL, of(AGENT_ACTION_HINTS, AGENT_TOOL.inputSchema.properties.action.enum)],
      [READ_RUN_TOOL, of(INVOKE_ACTION_HINTS, READ_RUN_TOOL.inputSchema.properties.action.enum)],
      [INVOKE_TOOL, of(INVOKE_ACTION_HINTS, INVOKE_TOOL.inputSchema.properties.action.enum)],
    ] as const) {
      // Changed expectation: the two readers stay within the connected workspace's own agents and
      // this connection's own runs, so they are not open-world; the writers still are.
      expect(tool.annotations).toEqual({
        title: tool.title,
        readOnlyHint: hints.every((x) => x.readOnly),
        destructiveHint: hints.some((x) => x.destructive),
        idempotentHint: hints.every((x) => x.idempotent),
        openWorldHint: tool === AGENT_TOOL || tool === INVOKE_TOOL,
      });
    }
    expect([READ_AGENT_TOOL, READ_RUN_TOOL].map((t) => t.annotations.readOnlyHint)).toEqual([true, true]);
    expect([AGENT_TOOL, INVOKE_TOOL].map((t) => t.annotations.readOnlyHint)).toEqual([false, false]);
    expect(AGENT_TOOL.title).toBe('Manage your connected agents');
    expect(INVOKE_TOOL.title).toBe('Run agents in your workspace');
    // Every action is one tool's, and only one's.
    expect(
      [
        ...READ_AGENT_TOOL.inputSchema.properties.action.enum,
        ...AGENT_TOOL.inputSchema.properties.action.enum,
      ].sort(),
    ).toEqual(Object.keys(AGENT_ACTION_HINTS).sort());
    expect(
      [
        ...READ_RUN_TOOL.inputSchema.properties.action.enum,
        ...INVOKE_TOOL.inputSchema.properties.action.enum,
      ].sort(),
    ).toEqual(Object.keys(INVOKE_ACTION_HINTS).sort());
  });

  it('takes no API key or credential as an argument, and returns no secret field', () => {
    const keys = (schema: unknown): string[] => {
      if (!schema || typeof schema !== 'object') return [];
      const s = schema as Record<string, unknown>;
      return [
        ...Object.keys((s.properties as object) ?? {}),
        ...Object.values((s.properties as object) ?? {}).flatMap(keys),
        ...keys(s.items),
      ];
    };
    const forbidden =
      /secret|credential|participant|api_?key|request_?id|callback|bearer|password|grant_?id/i;
    for (const schema of [
      agentResultSchema,
      invokeResultSchema,
      AGENT_TOOL.inputSchema,
      INVOKE_TOOL.inputSchema,
    ])
      expect(keys(schema).filter((k) => forbidden.test(k))).toEqual([]);
    // The one token shown is the publishable verification challenge, inside what to publish.
    expect(keys(agentResultSchema).filter((k) => /token/i.test(k))).toEqual(['token']);
  });
});

// ---- sess_agent -------------------------------------------------------------------------------

describe.each(STORES)('sess_agent, %s', (_label, makeStore) => {
  it('registers with one Idempotency-Key: a lost reply and the identical call again, even after a restart, give the one agent registered', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      api.faults.register = ['drop_after'];
      const body = {
        action: 'register',
        endpoint: 'https://agent.example/run',
        capability: { name: 'weekly-report', version: '1', input_schema: { type: 'object' } },
        grant: { audiences: [START_ORIGIN], lifetime_seconds: 3600 },
        budget: { max_concurrent: 2, max_starts_per_day: 100 },
      };
      const first = await (await connect(await s.open(), api)).agent(body);
      expect(first.error).toMatchObject({
        code: 'CREATE_OUTCOME_UNKNOWN',
        retryable: true,
        message: AGENT_MESSAGES.registerUnknown,
      });
      const again = await (await connect(await s.open(), api)).agent(body);
      expect(again.agent.id).toBe([...api.targets.keys()][0]);
      expect(api.targets.size).toBe(1);
      expect(api.keys.size).toBe(1);
      // A different agent is a different key, so a second registration.
      await (await connect(await s.open(), api)).agent({ ...body, endpoint: 'https://agent.example/other' });
      expect(api.targets.size).toBe(2);
      // It is private and unverified: what to publish is shown, with the 30-day rule.
      expect(again.agent.shared).toBe(false);
      expect(again.agent.verification.publish).toEqual({
        url: 'https://agent.example/.well-known/sess-target.json',
        json: { target_id: again.agent.id, token: 'publishable-challenge-text' },
      });
      expect(again.agent.verification.note).toContain('A verification lasts 30 days.');
      expect(again.agent.site).toBe('https://agent.example');
    } finally {
      s.cleanup();
    }
  });

  it('verifies, shows the deadline and how readiness returns, and shows the challenge again only when it is needed', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget({ verified: false });
      const tools = await connect(await s.open(), api);
      api.faults.verify = ['conflict'];
      expect((await tools.agent({ action: 'verify', agent })).error).toMatchObject({
        code: 'AGENT_VERIFICATION_FAILED',
        message: AGENT_MESSAGES.verificationFailed('bad_answer'),
      });
      const verified = (await tools.agent({ action: 'verify', agent })).agent;
      expect(verified.verified).toBe(true);
      expect(verified.verifiedUntil).toBe(new Date(T0 + 30 * 24 * HOUR).toISOString());
      expect(verified.verification.note).toBe(
        `Verified until ${verified.verifiedUntil}. To keep the agent ready, keep the document published and call verify before then. After that date it cannot be started until it is verified again.`,
      );
      expect(verified.verification.publish).toBeUndefined();
      // Lapsing within a week: the challenge is shown again, for this agent only.
      const lapsing = api.addTarget({ verifiedFor: 2 * 24 * HOUR });
      expect(
        (await tools.agent({ action: 'status', agent: lapsing })).agent.verification.publish,
      ).toBeDefined();
      const list = (await tools.agent({ action: 'list' })).agents;
      expect(list).toHaveLength(2);
      for (const item of list) expect(item.verification).toBeUndefined();
    } finally {
      s.cleanup();
    }
  });

  it('shares and unshares only the agent named, and a taken name is refused', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      expect(
        (await tools.agent({ action: 'share', agent, name: 'taken-name', title: 'Weekly' })).error,
      ).toMatchObject({
        code: 'NAME_TAKEN',
      });
      const shared = (
        await tools.agent({ action: 'share', agent, name: 'weekly-report', title: 'Weekly report' })
      ).agent;
      expect([shared.shared, shared.name, shared.canStart]).toEqual([true, 'weekly-report', true]);
      const unshared = (await tools.agent({ action: 'unshare', agent })).agent;
      expect([unshared.shared, unshared.canStart]).toEqual([false, false]);
      expect((await tools.agent({ action: 'status', agent: id('tgt', 99) })).error).toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(
        (await tools.agent({ action: 'share', agent, endpoint: 'https://x.example' })).error,
      ).toMatchObject({
        code: 'INVALID_ARGUMENTS',
      });
    } finally {
      s.cleanup();
    }
  });

  it('status reads back the four settings it writes, as Sess names them; list stays as it was; a reply without them is not Sess’s', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      const fresh = (await tools.agent({ action: 'status', agent })).agent;
      expect([fresh.description, fresh.attribution, fresh.ask_again, fresh.default_expires_in]).toEqual([
        null,
        null,
        false,
        null,
      ]);
      await tools.agent({
        action: 'share',
        agent,
        name: 'weekend',
        title: 'Weekend',
        description: 'Plans a weekend.\n\nIt books nothing.',
        attribution: 'Data: open weather records',
        ask_again: true,
      });
      await tools.agent({ action: 'update', agent, default_expires_in: 3600 });
      const read = (await tools.agent({ action: 'status', agent })).agent;
      expect({
        description: read.description,
        attribution: read.attribution,
        ask_again: read.ask_again,
        default_expires_in: read.default_expires_in,
      }).toEqual({
        description: 'Plans a weekend.\n\nIt books nothing.',
        attribution: 'Data: open weather records',
        ask_again: true,
        default_expires_in: 3600,
      });
      // Left out keeps what is there; null clears it.
      await tools.agent({ action: 'share', agent, title: 'Weekend' });
      expect((await tools.agent({ action: 'status', agent })).agent.description).toBe(
        'Plans a weekend.\n\nIt books nothing.',
      );
      await tools.agent({ action: 'share', agent, description: null });
      await tools.agent({ action: 'update', agent, default_expires_in: null });
      const cleared = (await tools.agent({ action: 'status', agent })).agent;
      expect([cleared.description, cleared.default_expires_in]).toEqual([null, null]);
      // list is unchanged: none of the four.
      const [summary] = (await tools.agent({ action: 'list' })).agents;
      expect(Object.keys(summary).sort()).toEqual(
        [
          'id',
          'name',
          'title',
          'shared',
          'enabled',
          'verified',
          'verifiedUntil',
          'canStart',
          'missing',
        ].sort(),
      );
      // A reply that lacks one is not Sess's: refused, never filled in.
      delete (api.targets.get(agent)!.sharing as Partial<TargetApi['sharing']>).ask_again;
      expect((await tools.agent({ action: 'status', agent })).error).toMatchObject({
        code: 'SESS_PROTOCOL_ERROR',
      });
    } finally {
      s.cleanup();
    }
  });

  it('after share, the result says whether the address can start yet (canStart) and what is missing', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget({ verified: false, enabled: false });
      const tools = await connect(await s.open(), api);
      // A valid first share, and Sess's readiness as it returns it: all four reasons, in its order.
      // Changed expectation: the adapter maps what Sess returns; the fake no longer works it out.
      const ALL_MISSING = ['verified', 'enabled', 'accepts_empty_input', 'sess_site_audience'];
      api.readiness = { missing: ALL_MISSING, can_start: false };
      const waiting = (await tools.agent({ action: 'share', agent, name: 'weekend', title: 'Weekend' }))
        .agent;
      expect([waiting.shared, waiting.name, waiting.title, waiting.canStart, waiting.missing]).toEqual([
        true,
        'weekend',
        'Weekend',
        false,
        ALL_MISSING,
      ]);
      // Each reason on its own, as Sess returns it.
      for (const reason of ALL_MISSING) {
        api.readiness = { missing: [reason], can_start: false };
        const one = (await tools.agent({ action: 'share', agent })).agent;
        expect([one.canStart, one.missing], reason).toEqual([false, [reason]]);
      }
      // Genuinely ready: nothing missing, and Sess says it can start.
      api.readiness = { missing: [], can_start: true };
      const ready = (await tools.agent({ action: 'share', agent })).agent;
      expect([ready.shared, ready.name, ready.title, ready.canStart, ready.missing]).toEqual([
        true,
        'weekend',
        'Weekend',
        true,
        [],
      ]);
    } finally {
      s.cleanup();
    }
  });

  it('a plan limit is named by the limit Sess gives as its reason, never as a bare "a limit"', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      let reason: string | undefined;
      const base = api.agents();
      const refuse = async (): Promise<never> => {
        throw apiError(429, 'PLAN_LIMIT_REACHED', reason);
      };
      api.agents = () => ({ ...base, register: refuse, update: refuse, share: refuse });
      const baseRuns = api.runOps();
      api.runOps = () => ({ ...baseRuns, issueGrant: refuse });
      const tools = await connect(await s.open(), api);
      const registerArgs = {
        action: 'register',
        endpoint: 'https://agent.example/run',
        capability: { name: 'weekly-report', version: '1', input_schema: { type: 'object' } },
        grant: { audiences: [START_ORIGIN], lifetime_seconds: 3600 },
        budget: { max_concurrent: 1, max_starts_per_day: 10 },
      };
      const cases: [string | undefined, () => Promise<any>, string][] = [
        // live_agents is Sess's reason for both counts: agents turned on, and (at a share) addresses.
        ['live_agents', () => tools.agent(registerArgs), 'live_agents register'],
        ['live_agents', () => tools.agent({ action: 'update', agent, enabled: true }), 'live_agents update'],
        [
          'live_agents',
          () => tools.agent({ action: 'share', agent, name: 'weekly-report' }),
          'live_agents share',
        ],
        [
          'address_names',
          () => tools.agent({ action: 'share', agent, name: 'weekly-report' }),
          'address_names share',
        ],
        [
          'five_character_names',
          () => tools.agent({ action: 'share', agent, name: 'weeks' }),
          'five_character_names share',
        ],
        ['live_grants', () => tools.invoke({ action: 'allow_start', agent }), 'live_grants allow_start'],
        [undefined, () => tools.agent({ action: 'update', agent, enabled: true }), 'none update'],
      ];
      const messages: string[] = [];
      for (const [r, call, label] of cases) {
        reason = r;
        const error = (await call()).error;
        expect(error?.code, label).toBe('PLAN_LIMIT_REACHED');
        messages.push(error.message);
      }
      expect(messages).toEqual([
        AGENT_MESSAGES.planLimit('live_agents', 'register'),
        AGENT_MESSAGES.planLimit('live_agents', 'update'),
        AGENT_MESSAGES.planLimit('live_agents', 'share'),
        AGENT_MESSAGES.planLimit('address_names', 'share'),
        AGENT_MESSAGES.planLimit('five_character_names', 'share'),
        AGENT_MESSAGES.planLimit('live_grants', ''),
        AGENT_MESSAGES.planLimit(undefined, 'update'),
      ]);
      // Each limit has its own words: agents turned on, addresses, names, 5-character names, grants.
      expect(new Set(messages.slice(1, 6)).size).toBe(5);
      expect(messages[0]).toBe(messages[1]);
      expect(messages[2]).toMatch(/addresses/);
      expect(messages[1]).toMatch(/agents turned on/);
      expect(messages[3]).toMatch(/address names/);
      expect(messages[4]).toMatch(/5-character names/);
      expect(messages[5]).toMatch(/permissions to start agents/);
      expect(messages[6]).toMatch(/a limit of its plan, so nothing was changed/);
      expect(AGENT_MESSAGES.planLimit(undefined, 'start')).toMatch(/so this run was not started/);
      // Changed expectation (proposed): each says what the limit stopped, and not whom to tell.
      for (const m of messages) expect(m).toMatch(/so (this|nothing)/);
      for (const m of messages) expect(m).not.toMatch(/tell your owner/i);
    } finally {
      s.cleanup();
    }
  });
});

// ---- sess_invoke ------------------------------------------------------------------------------

describe.each(STORES)('sess_invoke, %s', (label, makeStore) => {
  const START = 'weekly-2026-w51-run';

  it('allows only an agent that already permits this origin, never widening its audience, and revokes', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const ready = api.addTarget();
      const other = api.addTarget({ audiences: ['https://elsewhere.example'] });
      const unverified = api.addTarget({ verified: false });
      const tools = await connect(await s.open(), api);
      const listed = (await tools.invoke({ action: 'list' })).agents;
      expect(listed.map((a: any) => [a.ready, a.missing, a.allowedUntil])).toEqual([
        [true, [], null],
        [false, ['origin'], null],
        [false, ['verified'], null],
      ]);
      expect((await tools.invoke({ action: 'allow_start', agent: other })).error).toMatchObject({
        code: 'NOT_READY',
        message: AGENT_MESSAGES.notForThisConnection,
      });
      expect(api.targets.get(other)!.grant.audiences).toEqual(['https://elsewhere.example']);
      expect((await tools.invoke({ action: 'allow_start', agent: unverified })).error).toMatchObject({
        code: 'NOT_READY',
      });
      const allowed = (await tools.invoke({ action: 'allow_start', agent: ready })).allowed;
      expect(allowed).toEqual({ agent: ready, until: new Date(T0 + HOUR).toISOString() });
      expect((await tools.invoke({ action: 'list' })).agents[0].allowedUntil).toBe(allowed.until);
      // A start before an allow is refused before anything is sent.
      expect(
        (await tools.invoke({ action: 'start', agent: other, start_id: START, input: {} })).error,
      ).toMatchObject({
        code: 'NOT_READY',
        message: AGENT_MESSAGES.notAllowedYet,
      });
      expect((await tools.invoke({ action: 'revoke_start', agent: ready })).revoked).toEqual({
        agent: ready,
      });
      expect([...api.grants.values()].every((g) => g.revoked)).toBe(true);
      expect(
        (await tools.invoke({ action: 'start', agent: ready, start_id: START, input: {} })).error,
      ).toMatchObject({
        code: 'NOT_READY',
      });
      expect((await tools.invoke({ action: 'revoke_start', agent: ready })).error).toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(api.sends).toHaveLength(0);
      // Never asked to start without an origin.
      const noOrigin = await connect(await s.open(), api, { startOrigin: null });
      expect((await noOrigin.invoke({ action: 'list' })).error).toMatchObject({
        code: 'NOT_ALLOWED',
        message: AGENT_MESSAGES.invokeNoOrigin,
      });
    } finally {
      s.cleanup();
    }
  });

  it('starts once (201), returns the same run for the same start_id and input (replayed, nothing sent), conflicts on a changed input, and starts anew only for a new start_id', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      await tools.invoke({ action: 'allow_start', agent });
      const first = (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }))
        .run;
      expect(first).toMatchObject({ startId: START, agent, status: 'admitted', replayed: false });
      const again = (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }))
        .run;
      expect(again).toEqual({ ...first, replayed: true });
      expect(api.sends).toHaveLength(1);
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 52 } })).error,
      ).toMatchObject({
        code: 'START_CONFLICT',
        message: AGENT_MESSAGES.startConflict,
      });
      expect(
        (await tools.invoke({ action: 'start', agent: id('tgt', 98), start_id: START, input: { week: 51 } }))
          .error,
      ).toMatchObject({
        code: 'START_CONFLICT',
      });
      expect(api.sends).toHaveLength(1);
      // A deliberate new start_id is a new run, identical data included.
      const second = (
        await tools.invoke({ action: 'start', agent, start_id: `${START}-again`, input: { week: 51 } })
      ).run;
      expect(second.id).not.toBe(first.id);
      expect(api.admissions()).toBe(2);
      expect(api.issues()).toBe(1);
    } finally {
      s.cleanup();
    }
  });

  it('an uncertain start is resent identically (same grant, request ID and input): the run it admitted (200) or a first admission, never two', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      await tools.invoke({ action: 'allow_start', agent });
      // Admitted, reply lost.
      api.faults.start = ['drop_after'];
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } })).error,
      ).toMatchObject({
        code: 'START_UNCERTAIN',
        retryable: true,
        message: AGENT_MESSAGES.startUnknown,
      });
      const recovered = (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }))
        .run;
      expect(recovered.replayed).toBe(true);
      // Never reached Sess, then sent again.
      api.faults.start = ['drop_before'];
      const other = `${START}-b`;
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: other, input: { week: 52 } })).error,
      ).toMatchObject({
        code: 'START_UNCERTAIN',
      });
      const made = (await tools.invoke({ action: 'start', agent, start_id: other, input: { week: 52 } })).run;
      expect(made.replayed).toBe(false);
      expect(api.admissions()).toBe(2);
      // Every send of one start was the same combination.
      const byStart = (input: string) => api.sends.filter((x) => x.input === input);
      for (const sends of [byStart('{"week":51}'), byStart('{"week":52}')]) {
        expect(sends).toHaveLength(2);
        expect(sends[1]).toEqual(sends[0]);
        expect(sends[0]!.origin).toBe(START_ORIGIN);
      }
      expect(api.issues()).toBe(1);
    } finally {
      s.cleanup();
    }
  });

  it('a final reply lost after the connector settled the start: a restarted process answers the original run from its record, with no new grant, request or send', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const before = await connect(await s.open(), api);
      await before.invoke({ action: 'allow_start', agent });
      const original = (await before.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }))
        .run;
      // The reply above never reached the model; the process restarts and the model repeats the call.
      const after = await connect(await s.open(), api);
      const repeated = (await after.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }))
        .run;
      expect(repeated).toEqual({ ...original, replayed: true });
      expect(api.sends).toHaveLength(1);
      expect(api.issues()).toBe(1);
      // A send that never settled before the crash: the restart resends that exact start.
      api.faults.start = ['drop_after'];
      const crashed = `${START}-crash`;
      await after.invoke({ action: 'start', agent, start_id: crashed, input: { week: 52 } });
      const restarted = await connect(await s.open(), api);
      const run = (await restarted.invoke({ action: 'start', agent, start_id: crashed, input: { week: 52 } }))
        .run;
      expect(run.replayed).toBe(true);
      expect(api.admissions()).toBe(2);
      expect(api.sends.at(-1)).toEqual(api.sends.at(-2));
    } finally {
      s.cleanup();
    }
  });

  it('a grant that ended while the outcome is unknown leaves the start uncertain: it is never sent again, and no new grant starts it', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      await tools.invoke({ action: 'allow_start', agent });
      api.faults.start = ['drop_before'];
      await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } });
      // A start saved but never sent is definitely not made once its grant ends.
      api.faults.start = ['rate_limited'];
      const unsent = `${START}-unsent`;
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: unsent, input: { week: 50 } })).error,
      ).toMatchObject({
        code: 'RATE_LIMITED',
        retryable: true,
      });
      api.now += 2 * HOUR;
      const sends = api.sends.length;
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } })).error,
      ).toMatchObject({
        code: 'START_UNCERTAIN',
        retryable: false,
        message: AGENT_MESSAGES.startUncertainEnded,
      });
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: unsent, input: { week: 50 } })).error,
      ).toMatchObject({
        code: 'START_NOT_MADE',
      });
      // A new permission does not start the uncertain one either.
      await tools.invoke({ action: 'allow_start', agent });
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } })).error,
      ).toMatchObject({
        code: 'START_UNCERTAIN',
      });
      // Read with sess_read_run: its own line, which sends the agent to its owner, not to start.
      expect((await tools.invoke({ action: 'run', start_id: START })).error).toMatchObject({
        code: 'START_UNCERTAIN',
        message: READER_MESSAGES.runNotConfirmed,
        retryable: false,
      });
      expect(api.sends.length).toBe(sends);
      expect(api.admissions()).toBe(0);
      expect(api.issues()).toBe(2);
    } finally {
      s.cleanup();
    }
  });

  it('a new permission is refused while a start of the earlier one is unresolved (Sess: start_unresolved), and the original is recovered with its own grant', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      await tools.invoke({ action: 'allow_start', agent });
      // Unknown outcome, earlier grant still live: refused here, before anything is sent.
      api.faults.start = ['drop_after'];
      await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } });
      expect((await tools.invoke({ action: 'allow_start', agent })).error).toMatchObject({
        code: 'START_UNRESOLVED',
        message: AGENT_MESSAGES.startUnresolved,
      });
      expect(api.issues()).toBe(1);
      const original = (await tools.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }))
        .run;
      // Admitted and not ended: Sess refuses to replace the grant (409 start_unresolved).
      expect((await tools.invoke({ action: 'allow_start', agent })).error).toMatchObject({
        code: 'START_UNRESOLVED',
      });
      expect(api.issues()).toBe(2);
      // The run is read and recovered with its own credential.
      expect((await tools.invoke({ action: 'run', start_id: START })).run).toMatchObject({
        id: original.id,
        status: 'admitted',
      });
      api.finish(original.id);
      const done = (await tools.invoke({ action: 'run', start_id: START })).run;
      expect(done).toMatchObject({ status: 'completed', result: { summary: 'done' } });
      // Once it has ended, a new permission replaces the earlier one.
      expect((await tools.invoke({ action: 'allow_start', agent })).allowed).toBeDefined();
      // The ended run is kept without its credential, and still answered from the record.
      const record = await (await s.open()).load(startHandle((await s.open()).binding, START));
      expect(record.start?.participantCredential).toBeUndefined();
      expect(record.state).toBe('completed');
      expect((await tools.invoke({ action: 'run', start_id: START })).run.status).toBe('completed');
    } finally {
      s.cleanup();
    }
  });

  it('cancels a run with its own credential; an ended run is read, never reopened; a dispatch Sess could not confirm says so', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      await tools.invoke({ action: 'allow_start', agent });
      const run = (await tools.invoke({ action: 'start', agent, start_id: START, input: {} })).run;
      expect((await tools.invoke({ action: 'cancel', start_id: START })).run.status).toBe('cancelled');
      expect((await tools.invoke({ action: 'cancel', start_id: START })).run.status).toBe('cancelled');
      const other = (await tools.invoke({ action: 'start', agent, start_id: `${START}-2`, input: {} })).run;
      api.finish(other.id, 'failed');
      expect((await tools.invoke({ action: 'cancel', start_id: `${START}-2` })).run.status).toBe('failed');
      const third = (await tools.invoke({ action: 'start', agent, start_id: `${START}-3`, input: {} })).run;
      api.runs.get(third.id)!.inv.status = 'unknown';
      expect((await tools.invoke({ action: 'run', start_id: `${START}-3` })).run).toMatchObject({
        status: 'unknown',
        note: RUN_UNKNOWN_NOTE,
      });
      expect((await tools.invoke({ action: 'run', start_id: 'never-started-0001' })).error).toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(run.id).not.toBe(other.id);
    } finally {
      s.cleanup();
    }
  });

  it('a start refused for good is a spent marker: never sent again under its start_id', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      await tools.invoke({ action: 'allow_start', agent });
      api.faults.start = ['conflict'];
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: START, input: {} })).error,
      ).toMatchObject({
        code: 'START_NOT_MADE',
      });
      // The agent changed: its grant no longer starts it (TARGET_VERSION_CONFLICT), for good.
      await tools.invoke({ action: 'start', agent, start_id: `${START}-v`, input: {} }).then(() => undefined);
      api.targets.get(agent)!.version++;
      expect(
        (await tools.invoke({ action: 'start', agent, start_id: `${START}-w`, input: {} })).error,
      ).toMatchObject({
        code: 'VERSION_CONFLICT',
      });
      const sends = api.sends.length;
      for (const id of [START, `${START}-w`])
        expect((await tools.invoke({ action: 'start', agent, start_id: id, input: {} })).error).toMatchObject(
          {
            code: 'START_NOT_MADE',
          },
        );
      expect(api.sends.length).toBe(sends);
    } finally {
      s.cleanup();
    }
  });

  it('two identical starts at once admit one run, and both answer it', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const store = await s.open();
      // The hosted store's lock is the database's, across views (replicas); the local profile
      // store's is its process's, so both calls go through one view there (stdio lists neither tool).
      const view = label === 'hosted-style store' ? await s.open() : store;
      const [a, b] = [await connect(store, api), await connect(view, api)];
      await a.invoke({ action: 'allow_start', agent });
      const [x, y] = await Promise.all([
        a.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }),
        b.invoke({ action: 'start', agent, start_id: START, input: { week: 51 } }),
      ]);
      expect(x.run.id).toBe(y.run.id);
      expect(api.admissions()).toBe(1);
      expect(new Set(api.sends.map((x) => x.requestId)).size).toBe(1);
    } finally {
      s.cleanup();
    }
  });
});

describe('no secret reaches a result or a diagnostic', () => {
  it('scans every tool text and diagnostic line these tests produced', () => {
    expect(seen.length).toBeGreaterThan(50);
    for (const text of seen) {
      expect(text).not.toMatch(/sess_(?:gr|pc|cb|sk|hk)_/);
      expect(text).not.toMatch(/request_?id/i);
      expect(text).not.toContain('synthetic-owner-key');
    }
  });
});

// ---- The SDK wiring ---------------------------------------------------------------------------

describe('the SDK wiring (sess.targets and sess.invocations, SDK 0.12.0)', () => {
  const fn = () => async () => ({ data: {} });
  const targets = Object.fromEntries(
    ['list', 'retrieve', 'register', 'update', 'share', 'unshare', 'verify', 'issueGrant', 'revokeGrant'].map(
      (n) => [n, fn()],
    ),
  );
  const invocations = Object.fromEntries(['start', 'retrieve', 'cancel'].map((n) => [n, fn()]));

  // Changed expectation (the registry transitions): the pinned SDK is the published
  // 0.12.1, which has every method (since 0.12.0; 0.11.0 had none), so its client is found. A client
  // missing one method is still not found (below).
  it('is found only on a client that has every method; the pinned SDK 0.12.1 has all', async () => {
    const { Sess } = await import('@sess.si/sdk');
    expect(agentsAvailableOn(new Sess({ apiKey: () => '', baseUrl: 'https://api.sess.test' }))).toBe(true);
    expect(agentsAvailableOn({})).toBe(false);
    expect(agentsAvailableOn({ targets, invocations })).toBe(true);
    expect(agentsAvailableOn({ targets: { ...targets, revokeGrant: undefined }, invocations })).toBe(false);
  });

  it('passes the one Idempotency-Key, the grant, origin, request ID and input through unchanged', async () => {
    const calls: unknown[][] = [];
    const record =
      (name: string, data: unknown) =>
      async (...args: unknown[]) => {
        calls.push([name, ...args]);
        return { data };
      };
    const sess = {
      targets: {
        ...targets,
        register: record('register', { id: 'x' }),
        issueGrant: record('issueGrant', { grant: { id: 'g' }, secret: 's' }),
      },
      invocations: {
        ...invocations,
        start: record('start', { invocation: { id: 'i' }, replayed: true, participantCredential: 'p' }),
      },
    } as never;
    const agents = sdkAgentOperations(sess)!;
    const runs = sdkRunOperations(sess, async () => [])!;
    await agents.register({ endpoint: 'e' }, { idempotencyKey: 'mcp-agent-k' });
    expect(await runs.issueGrant('tgt', START_ORIGIN)).toEqual({ grant: { id: 'g' }, secret: 's' });
    expect(await runs.start({ grant: 'g', origin: START_ORIGIN, requestId: 'r', input: { a: 1 } })).toEqual({
      invocation: { id: 'i' },
      replayed: true,
      participantCredential: 'p',
    });
    expect(calls).toEqual([
      ['register', { endpoint: 'e' }, { idempotencyKey: 'mcp-agent-k' }],
      ['issueGrant', 'tgt', { audience: START_ORIGIN }],
      ['start', { grant: 'g', origin: START_ORIGIN, requestId: 'r', input: { a: 1 } }],
    ]);
  });

  it('reads the run-only view or the owner view as the run-only view, and a refusal by its code and reason only', async () => {
    const api = new FakeAgentApi();
    const full = api.targets.get(api.addTarget())!;
    const runOnly = runnableOf(api.targets.get(api.addTarget({ audiences: [] }))!, START_ORIGIN);
    let answer: Response = Response.json({ targets: [full, runOnly] });
    const asked: { url: string; headers: Headers }[] = [];
    const reader = runnableReader(
      {
        apiKey: () => 'sess_hk_synthetic000000000000000000000',
        baseUrl: 'https://api.sess.test',
        userAgent: 'sess-mcp/test',
      },
      (async (url: string, init: RequestInit) => {
        asked.push({ url, headers: new Headers(init.headers) });
        return answer;
      }) as never,
    );
    const views = await reader(START_ORIGIN);
    expect(views.map((v) => [v.mcp_audience, v.can_run])).toEqual([
      [true, true],
      [false, false],
    ]);
    expect(views[0]).not.toHaveProperty('endpoint');
    expect(asked[0]!.url).toBe('https://api.sess.test/v1/targets');
    expect(asked[0]!.headers.get('authorization')).toBe('Bearer sess_hk_synthetic000000000000000000000');
    answer = Response.json(
      {
        error: {
          code: 'ACTION_NOT_ALLOWED',
          reason: 'invoke_permission_required',
          message: 'sess_hk_synthetic',
        },
      },
      { status: 403 },
    );
    const refused = await reader(START_ORIGIN).catch((e: SessError) => e);
    expect(refused).toBeInstanceOf(SessError);
    expect(refused).toMatchObject({
      kind: 'api',
      status: 403,
      code: 'ACTION_NOT_ALLOWED',
      reason: 'invoke_permission_required',
    });
    expect(JSON.stringify(refused)).not.toContain('sess_hk_');
    expect((refused as Error).message).not.toContain('sess_hk_');
    answer = Response.json({ targets: [full, full] });
    await expect(reader(START_ORIGIN)).rejects.toMatchObject({ kind: 'protocol' });
  });
});

// The read/write split (sess-mcp-tools/13): sess_read_agent and sess_read_run read on clients that
// hold only the reads, and the writers take no read. Nothing a reader does sends a start, a grant,
// a revoke, a cancel or a change, in every state a start's record can be in.
describe.each(STORES)('the readers, %s', (_label, makeStore) => {
  const START = 'weekly-2026-w51-read';
  /** Every write the fake Sess saw: starts sent, grants issued, and changes logged. */
  const writes = (api: FakeAgentApi) => ({ sends: api.sends.length, log: [...api.log] });

  it('sess_read_run sends nothing in each state of a start: none, saved with its run, ended, uncertain', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      // No record: refused, nothing sent.
      expect((await tools.call('sess_read_run', { action: 'run', start_id: START })).error).toMatchObject({
        code: 'NOT_FOUND',
        message: AGENT_MESSAGES.runUnknownStart,
      });
      expect(writes(api)).toEqual({ sends: 0, log: [] });
      // A saved start with its run: read with the run's own credential, nothing sent again.
      await tools.call('sess_invoke', { action: 'allow_start', agent });
      const started = (
        await tools.call('sess_invoke', { action: 'start', agent, start_id: START, input: { week: 51 } })
      ).run;
      const before = writes(api);
      expect(before).toEqual({ sends: 1, log: ['issue'] });
      const read = (await tools.call('sess_read_run', { action: 'run', start_id: START })).run;
      expect([read.id, read.status]).toEqual([started.id, 'admitted']);
      expect(writes(api)).toEqual(before);
      // Ended: the reader records what Sess said and drops the run's credential (its bookkeeping);
      // a later read answers from that record, asking Sess nothing.
      api.finish(started.id);
      expect((await tools.call('sess_read_run', { action: 'run', start_id: START })).run.status).toBe(
        'completed',
      );
      api.runs.get(started.id)!.inv = { ...api.runs.get(started.id)!.inv, status: 'admitted' };
      expect((await tools.call('sess_read_run', { action: 'run', start_id: START })).run.status).toBe(
        'completed',
      );
      expect(writes(api)).toEqual(before);
      // Uncertain (the reply lost): the reader says so and resends nothing; only sess_invoke's
      // identical start resolves it.
      const other = `${START}-lost`;
      api.faults.start = ['drop_after'];
      await tools.call('sess_invoke', { action: 'start', agent, start_id: other, input: { week: 52 } });
      const uncertain = writes(api);
      expect(uncertain.sends).toBe(2);
      for (let i = 0; i < 2; i++)
        expect((await tools.call('sess_read_run', { action: 'run', start_id: other })).error).toMatchObject({
          code: 'START_UNCERTAIN',
          message: READER_MESSAGES.runNotConfirmed,
          retryable: false,
        });
      expect(writes(api)).toEqual(uncertain);
      // list reads only, held permissions included.
      expect((await tools.call('sess_read_run', { action: 'list' })).agents).toHaveLength(1);
      expect(writes(api)).toEqual(uncertain);
    } finally {
      s.cleanup();
    }
  });

  it('sess_read_agent reads list and status and changes nothing', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget({ verified: false });
      const tools = await connect(await s.open(), api);
      expect((await tools.call('sess_read_agent', { action: 'list' })).agents.map((a: any) => a.id)).toEqual([
        agent,
      ]);
      expect(
        (await tools.call('sess_read_agent', { action: 'status', agent })).agent.verification.status,
      ).toBe('pending');
      expect(
        (await tools.call('sess_read_agent', { action: 'status', agent: id('tgt', 99) })).error,
      ).toMatchObject({
        code: 'NOT_FOUND',
        message: AGENT_MESSAGES.notFound,
      });
      expect(writes(api)).toEqual({ sends: 0, log: [] });
      expect(api.targets.get(agent)!.verification.status).toBe('pending');
    } finally {
      s.cleanup();
    }
  });

  it('a write sent to a reader, or a read to a writer, is refused before anything is sent, naming the other tool', async () => {
    const s = await makeStore();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const tools = await connect(await s.open(), api);
      for (const [tool, args, message] of [
        [
          'sess_read_agent',
          { action: 'register', endpoint: 'https://agent.example/run' },
          READER_MESSAGES.agentWritesElsewhere,
        ],
        ['sess_read_agent', { action: 'verify', agent }, READER_MESSAGES.agentWritesElsewhere],
        ['sess_read_agent', { action: 'share', agent, name: 'weekly' }, READER_MESSAGES.agentWritesElsewhere],
        // A write argument beside a read action is refused for the argument, before the action.
        [
          'sess_read_agent',
          { action: 'status', agent, enabled: false },
          READER_MESSAGES.agentWritesElsewhere,
        ],
        [
          'sess_read_run',
          { action: 'start', agent, start_id: START, input: {} },
          READER_MESSAGES.runWritesElsewhere,
        ],
        ['sess_read_run', { action: 'allow_start', agent }, READER_MESSAGES.runWritesElsewhere],
        ['sess_read_run', { action: 'cancel', start_id: START }, READER_MESSAGES.runWritesElsewhere],
        ['sess_read_run', { action: 'run', start_id: START, input: {} }, READER_MESSAGES.runWritesElsewhere],
        ['sess_agent', { action: 'list' }, READER_MESSAGES.agentReadsElsewhere],
        ['sess_agent', { action: 'status', agent }, READER_MESSAGES.agentReadsElsewhere],
        ['sess_invoke', { action: 'list' }, READER_MESSAGES.runReadsElsewhere],
        ['sess_invoke', { action: 'run', start_id: START }, READER_MESSAGES.runReadsElsewhere],
      ] as const) {
        expect((await tools.call(tool, args)).error, `${tool} ${JSON.stringify(args)}`).toMatchObject({
          code: 'INVALID_ARGUMENTS',
          message,
        });
      }
      expect(writes(api)).toEqual({ sends: 0, log: [] });
    } finally {
      s.cleanup();
    }
  });
});

// sess_read_run reads only the runs this connection started: another connection of the same
// workspace, given the same start_id, finds none and sends nothing, while both list the same
// runnable agents (Sess decides that view, not the connector).
const TWO_CONNECTIONS: [string, () => { open(which: 'a' | 'b'): Promise<HandleStore>; cleanup(): void }][] = [
  [
    'two local profiles',
    () => {
      const dir = tempDir();
      return {
        open: (which) =>
          ProfileHandleStore.open(
            dir.path,
            which === 'a' ? 'default' : 'second',
            'https://api.sess.test',
            'synthetic-owner-key-one',
          ),
        cleanup: dir.cleanup,
      };
    },
  ],
  [
    'two hosted grants',
    () => {
      const backend = new MemoryHandleBackend();
      const binding = (which: 'a' | 'b') =>
        grantBinding({
          origin: 'https://api.sess.test',
          workspaceId: 'wks_synthetic',
          principalId: 'usr_alice',
          clientId: which === 'a' ? 'https://host-one.test/client.json' : 'https://host-two.test/client.json',
          grantId: which === 'a' ? 'grt_alice_one' : 'grt_alice_two',
          grantGeneration: 'gen_1',
        });
      return { open: async (which) => backend.view(binding(which)), cleanup: () => undefined };
    },
  ],
];

describe.each(TWO_CONNECTIONS)('sess_read_run across two connections, %s', (_label, make) => {
  it('a run started on one connection is not read on the other, which sends nothing; both list the same runnable agents', async () => {
    const s = make();
    try {
      const api = new FakeAgentApi();
      const agent = api.addTarget();
      const one = await connect(await s.open('a'), api);
      const two = await connect(await s.open('b'), api);
      const START = 'weekly-2026-w52-two';
      await one.call('sess_invoke', { action: 'allow_start', agent });
      const started = (
        await one.call('sess_invoke', { action: 'start', agent, start_id: START, input: { week: 52 } })
      ).run;
      const before = { sends: api.sends.length, log: [...api.log] };
      // The other connection, the same start_id: no run of its own, and nothing sent.
      expect((await two.call('sess_read_run', { action: 'run', start_id: START })).error).toMatchObject({
        code: 'NOT_FOUND',
        message: AGENT_MESSAGES.runUnknownStart,
      });
      expect({ sends: api.sends.length, log: [...api.log] }).toEqual(before);
      // The connection that started it reads it.
      expect((await one.call('sess_read_run', { action: 'run', start_id: START })).run.id).toBe(started.id);
      // Both list the same runnable agents, as Sess returns them; only allowedUntil, this
      // connection's own permission to start, differs: the first allowed it, the second did not.
      const listOne = (await one.call('sess_read_run', { action: 'list' })).agents;
      const listTwo = (await two.call('sess_read_run', { action: 'list' })).agents;
      expect(listOne.map((a: { allowedUntil: unknown }) => typeof a.allowedUntil)).toEqual(['string']);
      expect(listTwo.map((a: { allowedUntil: unknown }) => a.allowedUntil)).toEqual([null]);
      const without = (list: Record<string, unknown>[]) => list.map(({ allowedUntil: _, ...rest }) => rest);
      expect(without(listTwo)).toEqual(without(listOne));
      expect({ sends: api.sends.length, log: [...api.log] }).toEqual(before);
    } finally {
      s.cleanup();
    }
  });
});

describe('the readers are built from the reads alone', () => {
  it('agentReader forwards only list, retrieve, runnable and retrieve, even when handed whole clients', async () => {
    const api = new FakeAgentApi();
    const agent = api.addTarget();
    const touched: string[] = [];
    const spy = <T extends object>(target: T): T =>
      new Proxy(target, {
        get: (t, key, r) => {
          if (typeof key === 'string') touched.push(key);
          return Reflect.get(t, key, r);
        },
      });
    const s = await STORES[1]![1]();
    try {
      const reader = agentReader({
        store: await s.open(),
        // Whole clients at run time: the reader takes only what its Pick names.
        agents: spy(api.agents()),
        runs: spy(api.runOps()),
        startOrigin: START_ORIGIN,
        now: () => new Date(api.now),
        diagnostics: () => {},
      });
      await reader.agent({ action: 'list' });
      await reader.agent({ action: 'status', agent });
      await reader.invoke({ action: 'list' });
      expect([...new Set(touched)].sort()).toEqual(['list', 'retrieve', 'runnable']);
      expect(writes0(api)).toBe(true);
    } finally {
      s.cleanup();
    }
    // At the type level, a reader's client has no write.
    const reads: AgentReadOperations = api.agents();
    const runReads: RunReadOperations = api.runOps();
    // @ts-expect-error: sess_read_agent's client has no register
    void reads.register;
    // @ts-expect-error: sess_read_run's client has no start
    void runReads.start;
    // @ts-expect-error: sess_read_run's client has no issueGrant
    void runReads.issueGrant;
  });
});

function writes0(api: FakeAgentApi): boolean {
  return api.sends.length === 0 && api.log.length === 0;
}
