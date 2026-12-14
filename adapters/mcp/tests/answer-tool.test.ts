// sess_answer as a tool (Sess Decision 0022 car e): listed and callable only where answering is
// allowed (the local server once the SDK has what it needs; a hosted grant only with ANSWER_SCOPE
// and an answer store), its two call shapes, and the SDK wiring's refusal on an SDK without it.
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answeringAvailable, sdkLinkOperations } from '../src/answer-sdk.js';
import { A4_RULES, ANSWER_DESCRIPTION, ANSWER_SCOPE } from '../src/answer-words.js';
import type { AdapterConfig } from '../src/config.js';
import { stderrDiagnostics } from '../src/errors.js';
import { createSessMcpServer } from '../src/server.js';
import { ANSWER_TOOL, TOOL_NAMES } from '../src/tools.js';
import { FakeLink, MemoryAnswerBackend } from './answer-fakes.js';
import { FakeSess, clientFor, env, tempDir } from './helpers.js';
import { PRINCIPALS, SCOPE, legacyV1Client, startHttp } from './http-helpers.js';

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());

async function local(link: FakeLink, answering: boolean | undefined) {
  const lines: string[] = [];
  const created = createSessMcpServer({
    env: env(dir.path),
    createClient: clientFor(new FakeSess()),
    createLinks: () => link.operations(),
    diagnostics: stderrDiagnostics(
      (line) => lines.push(line),
      () => [],
    ),
    ...(answering === undefined ? {} : { answering }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await created.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, lines };
}

const parsed = (result: unknown) =>
  JSON.parse((result as { content: { text: string }[] }).content[0]!.text) as Record<string, any>;

describe('sess_answer on the local server', () => {
  it('is listed and answers a link through its two calls, the file saved', async () => {
    const link = new FakeLink();
    const { client, lines } = await local(link, true);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES, 'sess_answer']);
    const read = await client.callTool({ name: 'sess_answer', arguments: { link: link.href } });
    expect(read.isError).toBeFalsy();
    expect(parsed(read).link).toMatchObject({ state: 'active', revision: 1 });
    expect(link.sends).toBe(0);
    const answer = await client.callTool({
      name: 'sess_answer',
      arguments: { link: link.href, revision: 1, action: 'approve', data: { note: 'fine' } },
    });
    expect(answer.isError).toBeFalsy();
    const result = parsed(answer).answer;
    expect(result).toMatchObject({
      outcome: 'accepted',
      acknowledged: true,
      file_verified: true,
      file_saved: true,
    });
    expect(readFileSync(result.file.path, 'utf8')).toContain('fake.kept');
    expect(link.events).toHaveLength(1);
    // No diagnostic line carries the link.
    expect(lines.join('\n')).not.toContain(link.href.split('/').pop()!);
  });

  it('is not listed by default, and a call to it is refused before anything is read', async () => {
    const link = new FakeLink();
    for (const answering of [undefined, false]) {
      const { client } = await local(link, answering);
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
      const refused = await client.callTool({ name: 'sess_answer', arguments: { link: link.href } });
      expect(refused.isError).toBe(true);
      expect(parsed(refused).error.code).toBe('NOT_ALLOWED');
    }
    expect(link.sends).toBe(0);
  });

  it('refuses a mix of the two call shapes before anything is read', async () => {
    const link = new FakeLink();
    const { client } = await local(link, true);
    for (const args of [
      { link: link.href, revision: 1 },
      { link: link.href, revision: 1, action: 'approve' },
      { link: link.href, action: 'approve', data: {} },
      { revision: 1, action: 'approve', data: {} },
      { link: link.href, extra: true },
    ]) {
      const refused = await client.callTool({ name: 'sess_answer', arguments: args });
      expect(parsed(refused).error.code).toBe('INVALID_ARGUMENTS');
      expect(JSON.stringify(parsed(refused))).not.toContain(link.href.split('/').pop()!);
    }
    expect(link.sends).toBe(0);
  });
});

describe('sess_answer on a hosted connection', () => {
  const withScopes = (token: string, scopes: string[]) => ({
    ...PRINCIPALS[token]!,
    scopes,
  });

  async function hosted(link: FakeLink, scopes: string[], store: boolean) {
    const backend = new MemoryAnswerBackend();
    return startHttp({
      overrides: {
        authenticate: (request) => {
          const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
          if (token !== 'mcp-token-alice') return undefined;
          const { sessCredential, ...rest } = withScopes(token, scopes);
          return { ...rest, credential: () => sessCredential };
        },
        ...(store ? { answerStore: (binding) => backend.view(binding) } : {}),
        createLinks: () => link.operations(),
      },
    });
  }

  it('is listed and answers only for a grant holding the answer scope, the file returned to the host', async () => {
    const link = new FakeLink();
    const h = await hosted(link, [SCOPE, ANSWER_SCOPE], true);
    try {
      const { client } = await legacyV1Client(h.url, 'mcp-token-alice');
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('sess_answer');
      await client.callTool({ name: 'sess_answer', arguments: { link: link.href } });
      const answer = await client.callTool({
        name: 'sess_answer',
        arguments: { link: link.href, revision: 1, action: 'approve', data: { note: 'fine' } },
      });
      const result = parsed(answer).answer;
      expect(result).toMatchObject({ outcome: 'accepted', file_saved: false, file_returned: true });
      expect(result.file.status).toBe('returned');
      expect(result.file.content).toContain('fake.kept');
      expect(JSON.stringify(result)).not.toMatch(/"secret"/);
      await client.close();
    } finally {
      await h.close();
    }
  });

  for (const [label, scopes, store] of [
    ['without the answer scope', [SCOPE], true],
    ['with the scope but no answer store', [SCOPE, ANSWER_SCOPE], false],
  ] as const)
    it(`is not listed ${label}, and a call is refused NOT_ALLOWED with nothing read`, async () => {
      const link = new FakeLink();
      const h = await hosted(link, [...scopes], store);
      try {
        const { client } = await legacyV1Client(h.url, 'mcp-token-alice');
        expect((await client.listTools()).tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
        const refused = await client.callTool({ name: 'sess_answer', arguments: { link: link.href } });
        expect(parsed(refused).error.code).toBe('NOT_ALLOWED');
        expect(link.sends).toBe(0);
        await client.close();
      } finally {
        await h.close();
      }
    });
});

describe('sess_answer words and wiring', () => {
  it('carries A4’s four rules word for word in its description', () => {
    for (const rule of A4_RULES) expect(ANSWER_DESCRIPTION).toContain(rule);
    expect(ANSWER_TOOL.description).toBe(ANSWER_DESCRIPTION);
    expect(ANSWER_DESCRIPTION).toContain('Reading a link is never a reason to answer it.');
  });

  it('is not available on the pinned SDK, which has no link operations', () => {
    expect(answeringAvailable()).toBe(false);
    expect(sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig)).toBeUndefined();
  });

  it('over an SDK with every export, sends the secret only to Keep, as a grant', async () => {
    const calls: { fn: string; args: unknown[] }[] = [];
    const grant = (secret: string) => ({ secret, clientEventId: 'kg-x' });
    const ns = {
      readLink: async (...args: unknown[]) => {
        calls.push({ fn: 'readLink', args });
        return {
          data: { state: 'active', surface_revision: 2, interaction: { actions: [] }, response_schema: {} },
        };
      },
      answerLink: async (...args: unknown[]) => {
        calls.push({ fn: 'answerLink', args });
        return { data: { surface_revision: 2 } };
      },
      keepLink: async (...args: unknown[]) => {
        calls.push({ fn: 'keepLink', args });
        return { data: { text: '{}' } };
      },
      linkGrant: grant,
      checkKeptAnswer: async () => ({ ok: true, receipt_sha256: `sha256:${'a'.repeat(64)}` }),
    };
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, ns)!;
    expect((await ops.read('L')).questionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const secret = 'S'.repeat(43);
    await ops.send('L', { revision: 2, action_id: 'approve', data: {} }, secret);
    await ops.keep('L', secret);
    const answerArgs = calls.find((c) => c.fn === 'answerLink')!.args[1] as Record<string, unknown>;
    expect(Object.keys(answerArgs).sort()).toEqual(['action_id', 'data', 'grant', 'surface_revision']);
    expect(calls.find((c) => c.fn === 'keepLink')!.args[1]).toEqual(grant(secret));
    expect(JSON.stringify(calls.filter((c) => c.fn === 'readLink'))).not.toContain(secret);
    expect(answeringAvailable({ ...ns, checkKeptAnswer: undefined })).toBe(false);
  });
});
