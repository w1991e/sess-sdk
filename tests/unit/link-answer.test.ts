// Sess Decision 0022 §4 A3 (car d): `answer`, the link's three requests in one call, and the CLI
// command `sess answer`, against a synthetic Sess and a temporary directory. The signed files are
// real ones: receipts signed with the bundle corpus's public test-only keys, checked by the SDK's
// own verifier. Three facts are held apart: acknowledged, verified, saved. The grant is stored
// before the first byte of the answer; only a verified file of this very answer turns an unknown
// send into success; nothing printed or stored carries the link.
import { CompactSign } from 'jose';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answer, newLinkGrant, SessError, type AnswerInput, type AnswerOptions } from '../../src/index.js';
import { ANSWER_EXIT, ANSWER_WORDS, runAnswer } from '../../src/cli/answer.js';
import { json } from '../fixtures/api.js';
import {
  canonicalJson,
  claimsOf,
  CORPUS_AUDIENCE,
  CORPUS_KEYS,
  corpusPrivateKey,
  corpusPublicJwks,
  jcsDigest,
} from '../fixtures/bundle/corpus-vectors.js';

const CODE = 'SyntheticLinkCode00001';
const LINK = `https://sess.example/n/${CODE}`;
/** A link on `sess.example` trusts its own origin and `api.sess.example`, as sess.si does. */
const ISSUER = 'https://api.sess.example';
const SESSION = 'ses_synthetic_1';
const EVENT = 'evt_synthetic_1';

const QUESTION = {
  mode: 'interactive',
  title: 'Review the synthetic invoice',
  source: {
    kind: 'sess_surface',
    components: [
      { type: 'text', text: 'Synthetic.' },
      { type: 'field', name: 'amount', label: 'Amount', required: true, schema: { type: 'number' } },
      { type: 'field', name: 'urgent', label: 'Urgent', schema: { type: 'boolean' } },
      { type: 'field', name: 'note', label: 'Note', multiline: true, schema: { type: 'string' } },
      {
        type: 'field',
        name: 'topics',
        label: 'Topics',
        schema: { type: 'array', items: { type: 'string', enum: ['price', 'date', 'terms'] } },
      },
      {
        type: 'items',
        name: 'lines',
        currency: 'USD',
        select: 'many',
        editable: 'quantity',
        rows: [
          { name: 'Desk', amount: 200, quantity: { value: 2 } },
          { name: 'Delivery', amount: 10 },
        ],
      },
    ],
  },
  actions: [
    { id: 'submit', label: 'Submit', intent: 'submit' },
    { id: 'decline', label: 'Decline', intent: 'reject' },
  ],
  response_policy: 'first',
};
const ACTIVE = {
  version: 1,
  state: 'active',
  surface_revision: 1,
  interaction: QUESTION,
  response_schema: { type: 'object' },
};
const INPUT = {
  surface_revision: 1,
  action_id: 'submit',
  data: { amount: 120, note: 'One\r\ntwo', topics: ['terms', 'price'], lines: { selected: [1, 0] } },
};
/** What Sess records for INPUT.data on QUESTION, and the receipt signs. */
const RECORDED = {
  amount: 120,
  urgent: false,
  note: 'One\ntwo',
  topics: ['price', 'terms'],
  lines: { selected: [0, 1], quantities: [2, null] },
};

interface FileOptions {
  question?: Record<string, unknown>;
  revision?: number;
  action?: string;
  recorded?: Record<string, unknown>;
  issuer?: string;
  key?: 'current' | 'stranger';
  /** false: the file holds no content for the round. */
  content?: boolean;
  /** The bundle's input, when it is not the signed one. */
  disclosed?: Record<string, unknown>;
  closing?: string;
}
/** A kept file (keep-v4) of one answer, validly signed unless `key` says otherwise. */
async function keptText(o: FileOptions = {}): Promise<string> {
  const question = o.question ?? QUESTION;
  const revision = o.revision ?? 1;
  const input = o.recorded ?? RECORDED;
  const action = QUESTION.actions.find((a) => a.id === (o.action ?? 'submit'))!;
  const acceptedAt = new Date();
  const claims = {
    ...claimsOf({ issuer: o.issuer ?? ISSUER, input, acceptedAt }),
    jti: EVENT,
    event_id: EVENT,
    session_id: SESSION,
    step_id: `rev_${revision}`,
    surface: { revision, hash: jcsDigest(question), renderer_version: 'sess-html-form-3' },
    action: { id: action.id, label: action.label, summary: action.intent },
    actor: { assurance: 'link_holder', subject: `${CORPUS_AUDIENCE}:human_link:${SESSION}` },
  };
  const key = o.key ?? 'current';
  const receipt = await new CompactSign(new TextEncoder().encode(canonicalJson(claims)))
    .setProtectedHeader({ alg: 'EdDSA', kid: CORPUS_KEYS[key].kid, typ: 'sess-receipt+jwt' })
    .sign(corpusPrivateKey(key));
  return JSON.stringify({
    type: 'sess.kept-conversation',
    version: 4,
    issuer: o.issuer ?? ISSUER,
    workspace_id: CORPUS_AUDIENCE,
    session_id: SESSION,
    snapshot: { cutoff_sequence: 1, taken_at: acceptedAt.toISOString() },
    coverage: 'every_accepted_round',
    inventory: [],
    rounds: [
      {
        event_id: EVENT,
        sequence: 1,
        revision,
        accepted_at: acceptedAt.toISOString(),
        receipt,
        revision_envelope: null,
        content:
          o.content === false
            ? { status: 'unavailable' }
            : {
                status: 'included',
                bundle: {
                  type: 'sess.decision-bundle',
                  version: 1,
                  receipt,
                  content: { surface: question, input: o.disclosed ?? input },
                  keys: { keys: corpusPublicJwks('current') },
                },
              },
        preservation: { status: 'not_preserved' },
        holder: { status: 'unenrolled', reason: 'not_preserved' },
      },
    ],
    closing_receipt: o.closing ?? null,
  });
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}
type Reply = Response | Error | string;
type Handler = (call: Call) => Reply | Promise<Reply>;
interface Sess {
  read?: Handler;
  answer?: Handler;
  keep?: Handler;
  keys?: Handler;
}
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json({ error: { code, message: 'Refused.', request_id: 'req_1', ...extra } }, status);
const ack = () => json({ status: 'accepted', surface_revision: 1 });
const noRounds = () => refusal(404, 'NOT_FOUND', { reason: 'no_authorized_rounds' });
const lost = () => new TypeError('network');

/** A synthetic Sess: accepts the answer and returns its signed file, unless told otherwise. */
function sess(over: Sess = {}) {
  const calls: Call[] = [];
  const routes: Required<Sess> = {
    read: () => json(ACTIVE),
    answer: ack,
    keep: () => keptText(),
    keys: () => json({ keys: corpusPublicJwks('current') }),
    ...over,
  };
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    };
    calls.push(call);
    const path = new URL(call.url).pathname;
    const reply = await (
      path.startsWith('/.well-known/')
        ? routes.keys
        : path.endsWith('/keep')
          ? routes.keep
          : call.method === 'POST'
            ? routes.answer
            : routes.read
    )(call);
    if (reply instanceof Error) throw reply;
    return typeof reply === 'string'
      ? new Response(reply, { headers: { 'content-type': 'application/json' } })
      : reply;
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    /** What was asked, in order: read, answer, keep, keys. */
    asked: () =>
      calls.map((c) =>
        c.url.includes('/.well-known/')
          ? 'keys'
          : c.url.endsWith('/keep')
            ? 'keep'
            : c.method === 'POST'
              ? 'answer'
              : 'read',
      ),
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sess-link-answer-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Every file under the directory, as its path and text. */
async function written(): Promise<[string, string][]> {
  const out: [string, string][] = [];
  async function walk(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push([full, await readFile(full, 'utf8')]);
    }
  }
  await walk(dir);
  return out;
}
const grants = async () => (await written()).filter(([path]) => path.startsWith(join(dir, 'grants')));
const keptFiles = async () => (await written()).filter(([path]) => !path.startsWith(join(dir, 'grants')));

const run = (s: ReturnType<typeof sess>, options: AnswerOptions = {}, input: AnswerInput = INPUT) =>
  answer(LINK, input, { fetch: s.fetch, dir, maxRetries: 0, ...options });
async function failure(promise: Promise<unknown>): Promise<SessError> {
  const e = await promise.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(SessError);
  expect(`${JSON.stringify(e)} ${(e as Error).message}`).not.toContain(CODE);
  return e as SessError;
}
const facts = (e: SessError) => [e.kind, e.code, e.outcome];
/** An earlier call whose send was lost, so its grant stays and means "may have been sent". */
async function earlierLostSend(): Promise<void> {
  const e = await failure(run(sess({ answer: lost, keep: noRounds })));
  expect(facts(e)).toEqual(['unknown_outcome', undefined, 'unknown']);
  expect(await grants()).toHaveLength(1);
}
/** An earlier call that was acknowledged and whose file could not be fetched. */
async function earlierAcknowledged(): Promise<void> {
  const e = await failure(run(sess({ keep: () => refusal(503, 'SERVICE_UNAVAILABLE') })));
  expect(e.code).toBe('FILE_NOT_SAVED');
}
const commitment = (secret: string) =>
  `kg-${createHash('sha256').update(`sess.keep-grant/v1\0${secret}`, 'utf8').digest('base64url')}`;

describe('answer', () => {
  it('reads, answers, keeps, verifies and saves the file exactly, then returns', async () => {
    const text = await keptText();
    const s = sess({ keep: () => text });
    const result = await run(s);
    expect(s.calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', LINK],
      ['POST', LINK],
      ['POST', `${LINK}/keep`],
      ['GET', `${ISSUER}/.well-known/sess-receipt-keys.json`],
    ]);
    expect(result.acknowledgment).toEqual({ status: 'accepted', surface_revision: 1 });
    expect(await readFile(result.file, 'utf8')).toBe(text);
    const grant = JSON.parse(await readFile(result.grantFile, 'utf8')) as Record<string, unknown>;
    expect((await stat(result.grantFile)).mode & 0o777).toBe(0o600);
    expect((await stat(result.file)).mode & 0o777).toBe(0o600);
    // The answer carries the commitment; only Keep carries the secret.
    const body = s.calls[1]!.body!;
    expect(Object.keys(body).sort()).toEqual(['action_id', 'client_event_id', 'data', 'surface_revision']);
    expect(JSON.stringify(body)).not.toContain(grant.secret as string);
    expect(s.calls[2]!.body).toEqual({ grants: [grant.secret] });
    // No request carries a credential, and no User-Agent the link or the secret.
    for (const c of s.calls) {
      expect(c.headers.authorization).toBeUndefined();
      expect(c.headers.cookie).toBeUndefined();
      expect(c.headers['user-agent'] ?? '').not.toContain(CODE);
      expect(c.headers['user-agent'] ?? '').not.toContain(grant.secret as string);
    }
    expect(s.calls[1]!.headers['user-agent']).toMatch(/sess-sdk\//);
    // Neither file, nor any path, holds the link; nothing is left half written.
    const all = await written();
    expect(JSON.stringify(all)).not.toContain(CODE);
    expect(all).toHaveLength(2);
  });

  it('the grant is on disk, whole, before the first byte of the answer', async () => {
    let seen: Record<string, unknown> | undefined;
    const s = sess({
      answer: async (call) => {
        const files = await grants();
        expect(files).toHaveLength(1);
        seen = JSON.parse(files[0]![1]) as Record<string, unknown>;
        expect(commitment(seen.secret as string)).toBe(call.body!.client_event_id);
        expect(seen.accepted).toBeUndefined();
        return ack();
      },
    });
    await run(s);
    expect(seen).toBeDefined();
  });

  it('a grant that cannot be written sends no answer', async () => {
    await writeFile(join(dir, 'occupied'), 'a file, not a directory');
    const s = sess();
    const e = await failure(run(s, { grantFile: join(dir, 'occupied', 'grant.json') }));
    expect(facts(e)).toEqual(['configuration', 'INVALID_GRANT_FILE', 'not_sent']);
    expect(s.asked()).not.toContain('answer');
  });

  it('a grant whose write or directory sync fails leaves no file and sends no answer', async () => {
    const handle = await open(join(dir, 'probe'), 'w');
    const prototype = Object.getPrototypeOf(handle) as { sync: () => Promise<void> };
    await handle.close();
    await rm(join(dir, 'probe'));
    await mkdir(join(dir, 'grants'));
    await mkdir(join(dir, 'kept'));
    const real = prototype.sync;
    // Syncs, in order: the check of `out`, then the grant's bytes, then the grant's directory.
    for (const failing of [2, 3]) {
      let n = 0;
      const spy = vi.spyOn(prototype, 'sync').mockImplementation(function (this: unknown) {
        n += 1;
        return n === failing
          ? Promise.reject(Object.assign(new Error('disk'), { code: 'EIO' }))
          : real.call(this as never);
      });
      const s = sess();
      const e = await failure(run(s));
      spy.mockRestore();
      expect(n, 'the failing sync was reached').toBe(failing);
      expect(facts(e)).toEqual(['configuration', 'INVALID_GRANT_FILE', 'not_sent']);
      expect(s.asked()).toEqual(['read']);
      expect(await written()).toEqual([]);
    }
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
    const s = sess({ read: () => json({ ...ACTIVE, help }) });
    await run(s);
    expect(s.calls[1]!.body).toEqual({ ...INPUT, client_event_id: expect.stringMatching(/^kg-/) });
  });

  it('answers with the data as it was when called, and one grant for every spelling of the link', async () => {
    const data = { ...INPUT.data };
    const s = sess({
      read: () => {
        data.amount = 999;
        return json(ACTIVE);
      },
    });
    const one = await answer(LINK, { ...INPUT, data }, { fetch: s.fetch, dir });
    expect(s.calls[1]!.body!.data).toEqual(INPUT.data);
    const again = sess();
    const two = await answer(`https://SESS.example:443/n/${CODE}`, INPUT, { fetch: again.fetch, dir });
    expect(two).toEqual(one);
    expect(again.asked()).not.toContain('answer');
  });

  it('a question changed since the read, a link that takes no answer, and an undeclared action are refused with no grant and nothing sent', async () => {
    for (const [read, input, code] of [
      [{ ...ACTIVE, surface_revision: 2 }, INPUT, 'SESSION_REVISION_CONFLICT'],
      [{ version: 1, state: 'waiting', surface_revision: 1 }, INPUT, 'LINK_NOT_ACTIVE'],
      [ACTIVE, { ...INPUT, action_id: 'approve' }, 'ACTION_NOT_FOUND'],
    ] as const) {
      const s = sess({ read: () => json(read) });
      const e = await failure(run(s, {}, input));
      expect(facts(e)).toEqual(['api', code, 'not_sent']);
      expect(s.asked()).toEqual(['read']);
      expect(await written()).toEqual([]);
    }
  });

  it('refuses another answer with the same grant file before anything is sent', async () => {
    await run(sess());
    const s = sess();
    const e = await failure(run(s, {}, { ...INPUT, data: { ...INPUT.data, amount: 1 } }));
    expect(facts(e)).toEqual(['configuration', 'GRANT_MISMATCH', 'not_sent']);
    expect(s.calls).toHaveLength(0);
  });
});

describe('acknowledged', () => {
  it('is written beside the grant: later calls ask Keep only, whatever the link has become', async () => {
    await earlierAcknowledged();
    expect(JSON.parse((await grants())[0]![1])).toMatchObject({ accepted: { by: 'acknowledgment' } });
    // Keep still fails: still accepted, and no further answer is sent.
    const refused = () => refusal(404, 'NOT_FOUND');
    const failing = sess({ read: refused, answer: refused, keep: refused });
    const e = await failure(run(failing));
    expect([e.code, e.outcome]).toEqual(['FILE_NOT_SAVED', undefined]);
    expect(failing.asked()).toEqual(['keep']);
    // Keep works, after the link closed to reads and answers.
    const s = sess({ read: refused, answer: refused });
    const result = await run(s);
    expect(s.asked()).toEqual(['keep', 'keys']);
    expect(result.acknowledgment).toEqual({ status: 'accepted', surface_revision: 1 });
  });

  it('is on disk before Keep is asked', async () => {
    let accepted: unknown;
    const s = sess({
      keep: async () => {
        accepted = (JSON.parse((await grants())[0]![1]) as Record<string, unknown>).accepted;
        return keptText();
      },
    });
    await run(s);
    expect(accepted).toEqual({ by: 'acknowledgment' });
  });

  it('a save that fails after Keep is FILE_NOT_SAVED, never a refusal; another out recovers it', async () => {
    const kept = join(dir, 'kept');
    const e = await failure(
      run(
        sess({
          keep: async () => {
            await rm(kept, { recursive: true });
            await writeFile(kept, 'in the way');
            return keptText();
          },
        }),
      ),
    );
    expect([e.code, e.reason, e.outcome]).toEqual(['FILE_NOT_SAVED', 'save_failed', undefined]);
    const s = sess();
    const out = join(dir, 'elsewhere', 'answer.json');
    expect((await run(s, { out })).file).toBe(out);
    expect(s.asked()).toEqual(['keep', 'keys']);
  });

  it('a file that does not verify is FILE_NOT_VERIFIED: accepted, and not saved', async () => {
    for (const [over, reason] of [
      [{ keep: () => keptText({ key: 'stranger' }) }, 'signature'],
      [{ keep: () => keptText({ disclosed: { ...RECORDED, amount: 1 } }) }, 'input_mismatch'],
      [{ keep: () => keptText({ action: 'decline' }) }, 'other_answer'],
      [{ keep: () => keptText({ content: false }) }, 'content_unavailable'],
      [{ keep: () => keptText({ closing: 'a.b.c' }) }, 'closing_receipt'],
      [{ keys: () => new TypeError('network') }, 'keys_unavailable'],
    ] as [Sess, string][]) {
      const e = await failure(run(sess(over)));
      expect(facts(e)).toEqual(['receipt_verification', 'FILE_NOT_VERIFIED', undefined]);
      expect(e.reason).toBe(reason);
      expect(await keptFiles()).toEqual([]);
    }
    // Still accepted: the good file is fetched with no further answer.
    const s = sess();
    expect((await run(s)).acknowledgment).not.toBeNull();
    expect(s.asked()).toEqual(['keep', 'keys']);
  });
});

describe('an outcome that is not known', () => {
  it('is resolved by this answer’s verified file, then asks Keep only', async () => {
    const result = await run(sess({ answer: lost }));
    expect(result.acknowledgment).toBeNull();
    expect(await keptFiles()).toHaveLength(1);
    const s = sess();
    expect((await run(s, { out: join(dir, 'second.json') })).acknowledgment).toBeNull();
    expect(s.asked()).toEqual(['keep', 'keys']);
  });

  it('a verified file that cannot be saved is FILE_NOT_SAVED, not a refusal', async () => {
    await earlierLostSend();
    const out = join(dir, 'kept.json');
    const e = await failure(
      run(
        sess({
          answer: () => refusal(409, 'RESPONSE_LIMIT_REACHED'),
          keep: async () => {
            await writeFile(out, 'mine');
            return keptText();
          },
        }),
        { out },
      ),
    );
    expect([e.code, e.reason]).toEqual(['FILE_NOT_SAVED', 'out_exists']);
    expect(await readFile(out, 'utf8')).toBe('mine');
  });

  it.each([
    [404, 'NOT_FOUND'],
    [409, 'SESSION_REVISION_CONFLICT'],
    [409, 'SESSION_COMPLETED'],
    [409, 'RESPONSE_LIMIT_REACHED'],
    [422, 'VALIDATION_FAILED'],
  ])('a later %i %s with no file stays unknown, with its code; the grant stays', async (status, code) => {
    await earlierLostSend();
    const before = await grants();
    const s = sess({ answer: () => refusal(status, code), keep: noRounds });
    const e = await failure(run(s));
    expect(facts(e)).toEqual(['unknown_outcome', code, 'unknown']);
    expect(e.status).toBe(status);
    expect(s.asked()).toEqual(['answer', 'keep']);
    expect(await grants()).toEqual(before);
  });

  it('sends the same body again, and its acknowledgment settles it', async () => {
    const first = sess({ answer: lost, keep: noRounds });
    await failure(run(first));
    const s = sess();
    expect((await run(s)).acknowledgment).not.toBeNull();
    // An earlier grant skips the read: its send may have been accepted.
    expect(s.asked()).toEqual(['answer', 'keep', 'keys']);
    expect(s.calls[0]!.body).toEqual(first.calls[1]!.body);
  });

  const OTHER_QUESTION = { ...QUESTION, title: 'Another link’s question' };
  it.each([
    ['of another link', { question: OTHER_QUESTION }, 'other_answer'],
    ['of another revision', { revision: 2 }, 'other_answer'],
    ['of another action', { action: 'decline' }, 'other_answer'],
    ['of another answer', { recorded: { ...RECORDED, amount: 121 } }, 'other_answer'],
    ['with its content unavailable', { content: false }, 'content_unavailable'],
    ['signed by another key', { key: 'stranger' }, 'signature'],
    ['of another issuer', { issuer: 'https://api.elsewhere.example' }, 'issuer'],
  ] as [string, FileOptions, string][])(
    'is never settled by a file %s',
    async (_name, options: FileOptions, reason) => {
      const e = await failure(run(sess({ answer: lost, keep: () => keptText(options) })));
      expect(facts(e)).toEqual(['unknown_outcome', undefined, 'unknown']);
      expect(e.reason).toBe(reason);
      expect(await keptFiles()).toEqual([]);
      expect(JSON.parse((await grants())[0]![1])).not.toHaveProperty('accepted');
    },
  );

  it('a type string alone, or keys that cannot be fetched, settle nothing', async () => {
    const bare = '{"type":"sess.kept-conversation","version":4,"rounds":["synthetic"]}';
    for (const [over, reason] of [
      [{ keep: () => bare }, 'malformed'],
      [{ keys: () => new Response('', { status: 503 }) }, 'keys_unavailable'],
      [{ keys: () => json({ keys: 'none' }) }, 'keys_unavailable'],
    ] as [Sess, string][]) {
      const e = await failure(run(sess({ answer: lost, ...over })));
      expect(facts(e)).toEqual(['unknown_outcome', undefined, 'unknown']);
      expect(e.reason).toBe(reason);
      expect(await keptFiles()).toEqual([]);
    }
  });

  it('receiptIssuer names the issuer for a deployment of its own, as an https origin', async () => {
    const issuer = 'https://receipts.elsewhere.example';
    const s = sess({ answer: lost, keep: () => keptText({ issuer }) });
    await run(s, { receiptIssuer: issuer });
    expect(s.calls.at(-1)!.url).toBe(`${issuer}/.well-known/sess-receipt-keys.json`);
    for (const receiptIssuer of ['http://receipts.example', `${issuer}/path`, 'receipts']) {
      const refused = sess();
      const e = await failure(run(refused, { receiptIssuer, out: join(dir, 'x.json') }));
      expect(e.kind).toBe('configuration');
      expect(refused.calls).toHaveLength(0);
    }
  });
});

describe('the grant file', () => {
  it.each([
    ['a 422', () => refusal(422, 'VALIDATION_FAILED', { field: '/data/amount' }), 'VALIDATION_FAILED'],
    ['a 400', () => refusal(400, 'ACTION_NOT_FOUND'), 'ACTION_NOT_FOUND'],
    ['a 404', () => refusal(404, 'NOT_FOUND'), 'NOT_FOUND'],
  ])('is removed after %s to a first send, so the corrected answer goes through', async (_n, reply, code) => {
    const s = sess({ answer: reply });
    const e = await failure(run(s));
    expect(facts(e)).toEqual(['api', code, 'rejected']);
    expect(s.asked()).toEqual(['read', 'answer']);
    expect(await written()).toEqual([]);
    const corrected = { ...INPUT, data: { amount: 5 } };
    const recorded = {
      amount: 5,
      urgent: false,
      topics: [],
      lines: { selected: [], quantities: [2, null] },
    };
    const result = await run(sess({ keep: () => keptText({ recorded }) }), {}, corrected);
    expect(result.acknowledgment).not.toBeNull();
  });

  it('is removed when the answer was never sent', async () => {
    // The caller stops the call once the link is read: the grant is made, the answer never leaves.
    const s = sess();
    const stop = new AbortController();
    const e = await failure(run(s, { signal: stop.signal, onRequestEvent: () => stop.abort() }));
    expect([e.kind, e.operation, e.outcome]).toEqual(['aborted', 'links.answer', 'not_sent']);
    expect(s.asked()).toEqual(['read']);
    expect(await written()).toEqual([]);
  });

  it('is kept when a refusal follows an uncertain attempt', async () => {
    let n = 0;
    const s = sess({
      answer: () => (n++ === 0 ? lost() : refusal(422, 'VALIDATION_FAILED')),
      keep: noRounds,
    });
    const e = await failure(run(s, { maxRetries: 1 }));
    expect(facts(e)).toEqual(['unknown_outcome', 'VALIDATION_FAILED', 'unknown']);
    expect(await grants()).toHaveLength(1);
  });
});

describe('out', () => {
  it('an existing file refuses the answer before anything is sent, and is untouched', async () => {
    const out = join(dir, 'mine.json');
    for (const prepare of [
      () => writeFile(out, 'mine'),
      // Even a good file, when no grant says this answer may have been sent.
      async () => writeFile(out, await keptText()),
    ]) {
      await prepare();
      const before = await readFile(out, 'utf8');
      const s = sess();
      const e = await failure(run(s, { out }));
      expect(facts(e)).toEqual(['configuration', 'OUT_EXISTS', 'not_sent']);
      expect(s.calls).toHaveLength(0);
      expect(await written()).toEqual([[out, before]]);
    }
  });

  it('the default path is checked too, and a symlink to nothing is something', async () => {
    const result = await run(sess());
    await writeFile(result.file, 'mine');
    await rm(result.grantFile);
    const s = sess();
    expect((await failure(run(s))).code).toBe('OUT_EXISTS');
    const dangling = join(dir, 'dangling.json');
    await symlink(join(dir, 'nowhere'), dangling);
    expect((await failure(run(s, { out: dangling }))).code).toBe('OUT_EXISTS');
    expect(s.calls).toHaveLength(0);
  });

  it('an unusable path is refused before anything is sent', async () => {
    await writeFile(join(dir, 'file'), '');
    await mkdir(join(dir, 'locked'));
    await chmod(join(dir, 'locked'), 0o500);
    const grantFile = join(dir, 'grant.json');
    for (const out of [
      join(dir, 'file', 'kept.json'),
      join(dir, 'locked', 'kept.json'),
      join(dir, 'new', '/'),
      join(dir, 'x'.repeat(300)),
      grantFile,
    ]) {
      const s = sess();
      const e = await failure(run(s, { out, grantFile }));
      expect(facts(e), out.slice(dir.length, dir.length + 20)).toEqual([
        'configuration',
        'INVALID_OUT',
        'not_sent',
      ]);
      expect(s.calls).toHaveLength(0);
    }
  });

  it('a file that appears while answering is not lost: FILE_NOT_SAVED, still accepted', async () => {
    const out = join(dir, 'kept.json');
    const s = sess({
      keep: async () => {
        await writeFile(out, 'mine');
        return keptText();
      },
    });
    const e = await failure(run(s, { out }));
    expect([e.code, e.reason]).toEqual(['FILE_NOT_SAVED', 'out_exists']);
    expect(await readFile(out, 'utf8')).toBe('mine');
    // The same path again: still accepted, still not replaced, nothing sent.
    const again = sess();
    expect((await failure(run(again, { out }))).code).toBe('FILE_NOT_SAVED');
    expect(again.calls).toHaveLength(0);
    expect(await readFile(out, 'utf8')).toBe('mine');
    const s2 = sess();
    expect((await run(s2, { out: join(dir, 'other.json') })).acknowledgment).not.toBeNull();
    expect(s2.asked()).toEqual(['keep', 'keys']);
  });

  it('the same bytes appearing there are the saved file', async () => {
    const out = join(dir, 'kept.json');
    const text = await keptText();
    const s = sess({
      keep: async () => {
        await writeFile(out, text);
        return text;
      },
    });
    expect((await run(s, { out })).file).toBe(out);
  });

  it('this answer’s own file there settles a rerun, and another file refuses it before a resend', async () => {
    await earlierLostSend();
    const out = join(dir, 'kept.json');
    await writeFile(out, await keptText({ action: 'decline' }));
    const s = sess();
    expect((await failure(run(s, { out }))).code).toBe('OUT_EXISTS');
    expect(s.asked()).toEqual(['keys']);
    const own = await keptText();
    await writeFile(out, own);
    const s2 = sess();
    expect((await run(s2, { out })).acknowledgment).toBeNull();
    expect(s2.asked()).toEqual(['keys']);
    expect(await readFile(out, 'utf8')).toBe(own);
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
  const ANSWER_ARGS = ['--revision', '1', '--action', 'submit', '--data', JSON.stringify(INPUT.data)];
  async function command(s: ReturnType<typeof sess>, ...more: string[]) {
    const r = io(s.fetch);
    const exit = await runAnswer([LINK, ...ANSWER_ARGS, ...more], r.io);
    expect(r.out.stdout + r.out.stderr).not.toContain(CODE);
    return { exit, ...r.out };
  }

  it('reads: prints the link’s JSON and nothing of the link', async () => {
    const r = io(sess().fetch, `${LINK}\n`);
    expect(await runAnswer(['-'], r.io)).toBe(ANSWER_EXIT.ok);
    expect(JSON.parse(r.out.stdout)).toEqual(ACTIVE);
    expect(r.out.stdout + r.out.stderr).not.toContain(CODE);
  });

  it('answers and says so only once the file is saved', async () => {
    const text = await keptText();
    const out = join(dir, 'answer.json');
    const r = await command(sess({ keep: () => text }), '--out', out);
    expect([r.exit, r.stdout]).toEqual([ANSWER_EXIT.ok, `${ANSWER_WORDS.saved(out)}\n`]);
    expect(await readFile(out, 'utf8')).toBe(text);
  });

  it('a stale revision is refused with its code, exit 1', async () => {
    const r = await command(sess({ read: () => json({ ...ACTIVE, surface_revision: 2 }) }));
    expect(r.exit).toBe(ANSWER_EXIT.refused);
    expect(r.stdout).toContain(ANSWER_WORDS.revision);
    expect(r.stdout).toContain('SESSION_REVISION_CONFLICT');
  });

  it('an undeclared action is refused with its own words, exit 1', async () => {
    const r = io(sess().fetch);
    const args = [LINK, '--revision', '1', '--action', 'approve', '--data', '{}'];
    expect(await runAnswer(args, r.io)).toBe(ANSWER_EXIT.refused);
    expect(r.out.stdout).toBe(
      `${ANSWER_WORDS.notAnswered} ${ANSWER_WORDS.action}\n  Code        ACTION_NOT_FOUND\n`,
    );
  });

  it('an uncertain send is exit 4; a later refusal says what Sess answered, never "Not answered"', async () => {
    const first = await command(sess({ answer: () => lost(), keep: () => refusal(404, 'NOT_FOUND') }));
    expect([first.exit, first.stdout]).toEqual([ANSWER_EXIT.unknown, `${ANSWER_WORDS.unknown}\n`]);
    const later = await command(
      sess({ answer: () => refusal(404, 'NOT_FOUND'), keep: () => refusal(404, 'NOT_FOUND') }),
    );
    expect([later.exit, later.stdout]).toEqual([
      ANSWER_EXIT.unknown,
      `${ANSWER_WORDS.unknown}\n  Code        NOT_FOUND\n  Status      404\n`,
    ]);
  });

  it('an accepted answer is exit 3 until its file is saved, each reason in its own words', async () => {
    const out = join(dir, 'answer.json');
    const unfetched = await command(sess({ keep: () => refusal(404, 'NOT_FOUND') }));
    expect([unfetched.exit, unfetched.stdout]).toEqual([ANSWER_EXIT.notSaved, `${ANSWER_WORDS.notSaved}\n`]);
    const other = await command(sess({ keep: () => keptText({ action: 'decline' }) }));
    expect([other.exit, other.stdout]).toEqual([
      ANSWER_EXIT.notSaved,
      `${ANSWER_WORDS.notVerified}\n  Code        FILE_NOT_VERIFIED\n  Reason      other_answer\n`,
    ]);
    await writeFile(out, 'mine');
    const occupied = await command(sess(), '--out', out);
    expect([occupied.exit, occupied.stdout]).toEqual([ANSWER_EXIT.notSaved, `${ANSWER_WORDS.notWritten}\n`]);
  });

  it('an existing --out is a usage error before anything is sent', async () => {
    const out = join(dir, 'mine.json');
    await writeFile(out, 'mine');
    const s = sess();
    const r = await command(s, '--out', out);
    expect([r.exit, r.stdout]).toEqual([ANSWER_EXIT.usage, '']);
    expect(s.calls).toHaveLength(0);
    expect(await readFile(out, 'utf8')).toBe('mine');
  });

  it('usage errors never echo the link', async () => {
    const s = sess();
    for (const args of [
      [LINK, '--revision', '1'],
      [LINK, ...ANSWER_ARGS.slice(0, 4), '--data', '[1]'],
      [`${LINK}?q=1`, ...ANSWER_ARGS],
      [LINK, LINK],
    ]) {
      const r = io(s.fetch);
      expect(await runAnswer(args, r.io)).toBe(ANSWER_EXIT.usage);
      expect(r.out.stdout + r.out.stderr).not.toContain(CODE);
    }
    expect(s.calls).toHaveLength(0);
  });

  it('a well-formed grant file of another answer or link is a usage error and nothing is sent', async () => {
    await run(sess());
    const [[path, text]] = (await grants()) as [[string, string]];
    const good = JSON.parse(text) as Record<string, unknown>;
    const grant = join(dir, 'grant.json');
    const secret = newLinkGrant().secret;
    for (const other of [
      { ...good, secret, answer: { ...INPUT, data: { amount: 1 } } },
      { ...good, secret, link_sha256: createHash('sha256').update('another').digest('base64url') },
    ]) {
      await writeFile(grant, JSON.stringify(other));
      const s = sess();
      const r = await command(s, '--grant', grant, '--out', join(dir, 'new.json'));
      expect(r.exit).toBe(ANSWER_EXIT.usage);
      expect(r.stderr).toContain('holds a different answer or link');
      expect(r.stderr).not.toContain(secret);
      expect(s.calls).toHaveLength(0);
    }
    expect(path).not.toBe(grant);
  });
});
