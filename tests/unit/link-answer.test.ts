// Sess Decision 0022 §4 A3 (car d): `answer`, the link's three requests in one call, and the CLI
// command `sess answer`, against a mocked fetch and a temporary directory. The grant is stored,
// owner-only, before anything is sent; the file is saved before success is reported; a resend
// carries the same client event ID; an uncertain send is never success; nothing printed or stored
// carries the link.
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answer, SessError } from '../../src/index.js';
import { ANSWER_EXIT, ANSWER_WORDS, runAnswer } from '../../src/cli/answer.js';
import { INTERACTION, json } from '../fixtures/api.js';

const CODE = 'SyntheticLinkCode00001';
const LINK = `https://sess.example/n/${CODE}`;
const ACTIVE = {
  version: 1,
  state: 'active',
  surface_revision: 1,
  interaction: { ...INTERACTION, response_policy: 'first' },
  response_schema: { type: 'object' },
};
const KEPT = `{"type":"sess.kept-conversation","version":4,"rounds":["synthetic"]}`;
const INPUT = { surface_revision: 1, action_id: 'submit', data: { amount: 120 } };

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
function mockFetch(...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (next === undefined) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json({ error: { code, message: 'Refused.', request_id: 'req_1', ...extra } }, status);
const ack = () => json({ status: 'accepted', surface_revision: 1 });
const kept = () => new Response(KEPT, { headers: { 'content-type': 'application/json' } });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sess-link-answer-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function everythingWritten(): Promise<string> {
  const out: string[] = [];
  async function walk(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      out.push(full);
      if (entry.isDirectory()) await walk(full);
      else out.push(await readFile(full, 'utf8'));
    }
  }
  await walk(dir);
  return out.join('\n');
}

describe('answer', () => {
  it('reads, stores the grant owner-only, answers, keeps and saves the file exactly, then returns', async () => {
    const { fetch, calls } = mockFetch(json(ACTIVE), ack(), kept());
    const result = await answer(LINK, INPUT, { fetch, dir });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', LINK],
      ['POST', LINK],
      ['POST', `${LINK}/keep`],
    ]);
    for (const c of calls) {
      expect(c.headers.authorization).toBeUndefined();
      expect(c.headers.cookie).toBeUndefined();
    }
    expect(result.acknowledgment).toEqual({ status: 'accepted', surface_revision: 1 });
    expect(await readFile(result.file, 'utf8')).toBe(KEPT);
    const grant = JSON.parse(await readFile(result.grantFile, 'utf8')) as Record<string, unknown>;
    expect((await stat(result.grantFile)).mode & 0o777).toBe(0o600);
    expect((await stat(result.file)).mode & 0o777).toBe(0o600);
    // The answer carries the commitment; only Keep carries the secret.
    const body = calls[1]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['action_id', 'client_event_id', 'data', 'surface_revision']);
    expect(JSON.stringify(body)).not.toContain(grant.secret as string);
    expect(calls[2]!.body).toEqual({ grants: [grant.secret] });
    // Neither file, nor any path, holds the link.
    expect(await everythingWritten()).not.toContain(CODE);
  });

  it('an unknown string member of the link’s help changes nothing about the answer', async () => {
    const help = {
      what: 'w',
      answer: 'a',
      wait: 'x',
      keep: 'k',
      tools: 't',
      guide: 'g',
      a_later_member: 'z',
    };
    const { fetch, calls } = mockFetch(json({ ...ACTIVE, help }), ack(), kept());
    const result = await answer(LINK, INPUT, { fetch, dir });
    expect(await readFile(result.file, 'utf8')).toBe(KEPT);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'POST']);
    expect(calls[1]!.body).toEqual({ ...INPUT, client_event_id: expect.stringMatching(/^kg-/) });
  });

  it('a second call for the same answer sends the same client event ID and saves the file again', async () => {
    const first = mockFetch(json(ACTIVE), ack(), kept());
    const one = await answer(LINK, INPUT, { fetch: first.fetch, dir });
    const second = mockFetch(ack(), kept());
    const two = await answer(LINK, INPUT, { fetch: second.fetch, dir });
    expect(two.grantFile).toBe(one.grantFile);
    // An earlier grant skips the read: its send may have been accepted.
    expect(second.calls.map((c) => c.method)).toEqual(['POST', 'POST']);
    expect(second.calls[0]!.body).toEqual(first.calls[1]!.body);
  });

  it('refuses another answer with the same grant file before anything is sent', async () => {
    const first = mockFetch(json(ACTIVE), ack(), kept());
    await answer(LINK, INPUT, { fetch: first.fetch, dir });
    const second = mockFetch();
    await expect(
      answer(LINK, { ...INPUT, data: { amount: 1 } }, { fetch: second.fetch, dir }),
    ).rejects.toMatchObject({
      kind: 'configuration',
      code: 'GRANT_MISMATCH',
    });
    expect(second.calls).toHaveLength(0);
  });

  it('a question changed since the read is refused before any grant or send', async () => {
    const { fetch, calls } = mockFetch(json({ ...ACTIVE, surface_revision: 2 }));
    const e = (await answer(LINK, INPUT, { fetch, dir }).catch((x: unknown) => x)) as SessError;
    expect([e.kind, e.code, e.revision, e.outcome]).toEqual([
      'api',
      'SESSION_REVISION_CONFLICT',
      2,
      'not_sent',
    ]);
    expect(calls).toHaveLength(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it('a link that is waiting or completed is sent nothing', async () => {
    const { fetch, calls } = mockFetch(
      json({ version: 1, state: 'waiting', surface_revision: 1, can_receive_next: false }),
    );
    const e = (await answer(LINK, INPUT, { fetch, dir }).catch((x: unknown) => x)) as SessError;
    expect([e.code, e.reason, e.outcome]).toEqual(['LINK_NOT_ACTIVE', 'waiting', 'not_sent']);
    expect(calls).toHaveLength(1);
  });

  it('an uncertain send is proven by Keep, or stays unknown_outcome', async () => {
    const proven = mockFetch(json(ACTIVE), new TypeError('network'), kept());
    const result = await answer(LINK, INPUT, { fetch: proven.fetch, dir, maxRetries: 0 });
    expect(result.acknowledgment).toBeNull();
    expect(await readFile(result.file, 'utf8')).toBe(KEPT);

    await rm(dir, { recursive: true, force: true });
    const unknown = mockFetch(
      json(ACTIVE),
      new TypeError('network'),
      refusal(404, 'NOT_FOUND', { reason: 'no_authorized_rounds' }),
    );
    const e = (await answer(LINK, INPUT, { fetch: unknown.fetch, dir, maxRetries: 0 }).catch(
      (x: unknown) => x,
    )) as SessError;
    expect([e.kind, e.outcome]).toEqual(['unknown_outcome', 'unknown']);
    expect(e.message).not.toContain(CODE);
  });

  it('a refusal of a first send is Sess’s code, with no Keep', async () => {
    const { fetch, calls } = mockFetch(
      json(ACTIVE),
      refusal(422, 'VALIDATION_FAILED', { field: '/data/amount' }),
    );
    const e = (await answer(LINK, INPUT, { fetch, dir }).catch((x: unknown) => x)) as SessError;
    expect([e.kind, e.code, e.field, e.outcome]).toEqual([
      'api',
      'VALIDATION_FAILED',
      '/data/amount',
      'rejected',
    ]);
    expect(calls).toHaveLength(2);
  });

  it('an accepted answer whose file is not saved is FILE_NOT_SAVED, never success', async () => {
    const { fetch } = mockFetch(json(ACTIVE), ack(), refusal(503, 'SERVICE_UNAVAILABLE'));
    const e = (await answer(LINK, INPUT, { fetch, dir, maxRetries: 0 }).catch(
      (x: unknown) => x,
    )) as SessError;
    expect(e.code).toBe('FILE_NOT_SAVED');
  });
});

describe('sess answer', () => {
  function io(fetch: typeof globalThis.fetch, stdin?: string) {
    const out = { stdout: '', stderr: '' };
    return {
      out,
      io: {
        stdout: (t: string) => void (out.stdout += t),
        stderr: (t: string) => void (out.stderr += t),
        fetch,
        dir,
        ...(stdin !== undefined ? { stdin: async () => stdin } : {}),
      },
    };
  }
  const ANSWER_ARGS = ['--revision', '1', '--action', 'submit', '--data', '{"amount":120}'];

  it('reads: prints the link’s JSON and nothing of the link', async () => {
    const { fetch } = mockFetch(json(ACTIVE));
    const run = io(fetch, `${LINK}\n`);
    expect(await runAnswer(['-'], run.io)).toBe(ANSWER_EXIT.ok);
    expect(JSON.parse(run.out.stdout)).toEqual(ACTIVE);
    expect(run.out.stdout + run.out.stderr).not.toContain(CODE);
  });

  it('answers and says so only once the file is saved', async () => {
    const { fetch } = mockFetch(json(ACTIVE), ack(), kept());
    const out = join(dir, 'answer.json');
    const run = io(fetch);
    expect(await runAnswer([LINK, ...ANSWER_ARGS, '--out', out], run.io)).toBe(ANSWER_EXIT.ok);
    expect(run.out.stdout).toBe(`${ANSWER_WORDS.saved(out)}\n`);
    expect(await readFile(out, 'utf8')).toBe(KEPT);
    expect(run.out.stdout + run.out.stderr).not.toContain(CODE);
  });

  it('a stale revision is refused with its code, exit 1', async () => {
    const { fetch } = mockFetch(json({ ...ACTIVE, surface_revision: 2 }));
    const run = io(fetch);
    expect(await runAnswer([LINK, ...ANSWER_ARGS], run.io)).toBe(ANSWER_EXIT.refused);
    expect(run.out.stdout).toContain(ANSWER_WORDS.revision);
    expect(run.out.stdout).toContain('SESSION_REVISION_CONFLICT');
  });

  it('an uncertain send is exit 4 with the words to run it again', async () => {
    const { fetch } = mockFetch(
      json(ACTIVE),
      new TypeError('n'),
      new TypeError('n'),
      new TypeError('n'),
      refusal(404, 'NOT_FOUND'),
    );
    const run = io(fetch);
    expect(await runAnswer([LINK, ...ANSWER_ARGS], run.io)).toBe(ANSWER_EXIT.unknown);
    expect(run.out.stdout).toBe(`${ANSWER_WORDS.unknown}\n`);
  });

  it('an accepted answer whose file is not saved is exit 3', async () => {
    const { fetch } = mockFetch(json(ACTIVE), ack(), refusal(404, 'NOT_FOUND'));
    const run = io(fetch);
    expect(await runAnswer([LINK, ...ANSWER_ARGS], run.io)).toBe(ANSWER_EXIT.notSaved);
  });

  it('usage errors never echo the link', async () => {
    const { fetch, calls } = mockFetch();
    for (const args of [
      [LINK, '--revision', '1'],
      [LINK, ...ANSWER_ARGS.slice(0, 4), '--data', '[1]'],
      [`${LINK}?q=1`, ...ANSWER_ARGS],
      [LINK, LINK],
    ]) {
      const run = io(fetch);
      expect(await runAnswer(args, run.io)).toBe(ANSWER_EXIT.usage);
      expect(run.out.stdout + run.out.stderr).not.toContain(CODE);
    }
    expect(calls).toHaveLength(0);
  });

  it('a grant file holding another answer is a usage error and nothing is sent', async () => {
    const grant = join(dir, 'grant.json');
    await writeFile(
      grant,
      '{"type":"sess.link-grant","version":1,"secret":"x","link_sha256":"y","answer":{}}',
    );
    const { fetch, calls } = mockFetch();
    const run = io(fetch);
    expect(await runAnswer([LINK, ...ANSWER_ARGS, '--grant', grant], run.io)).toBe(ANSWER_EXIT.usage);
    expect(calls).toHaveLength(0);
  });
});
