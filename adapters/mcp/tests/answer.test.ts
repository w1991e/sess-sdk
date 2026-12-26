// sess_answer, the connector's answering tool (A3): the store
// contract and the design's scenarios, for the local profile store and a hosted-style store.
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  MAX_RETURNED_FILE_BYTES,
  LinkAnswering,
  parseAnswerLink,
  type LinkExchangeResult,
  type LinkOperations,
  type LinkReadResult,
} from '../src/answer.js';

/** A read's state: a link's, or (a connected agent's address after its start) its run's. */
const stateOf = (r: LinkReadResult | LinkExchangeResult) => ('link' in r ? r.link.state : r.exchange.state);
import {
  ANSWER_RETENTION_MS,
  MAX_UNRESOLVED_ANSWERS,
  OWN_LINK_RETENTION_MS,
  ProfileAnswerStore,
  commitment,
  decodeAnswerIntent,
  freshSecret,
  ownFamilyDigest,
  ownLinkDigest,
  ownLinkKey,
  readKey,
  type AnswerIntentRecord,
} from '../src/answer-store.js';
import { AdapterError } from '../src/errors.js';
import {
  PROPOSED_MESSAGES,
  UNSIGNED_MESSAGES,
  acceptedSummary,
  fileTooLargeSummary,
} from '../src/answer-words.js';
import { answerResultSchema } from '../src/tools.js';
import { claimable, intentFor, seedIntent } from '../src/testing/contract.js';
import { grantBinding, type Binding, type ProfileBinding } from '../src/store.js';
import {
  API_ORIGIN,
  FakeLink,
  FakePublicLink,
  MemoryAnswerBackend,
  newLink,
  signedFile,
} from './answer-fakes.js';
import { answerStoreContract } from './answer-store-contract.js';
import { answerScenarios, type AnswerHarness } from './answer-suite.js';
import { connectedScenarios } from '../src/testing/connected.js';
import { tempDir } from './helpers.js';

const profile = (name: string, generation: string): ProfileBinding => ({
  profile: name,
  origin: API_ORIGIN,
  credentialGeneration: `cg1_${generation.padEnd(22, 'x')}`,
});
const grant = (grantId: string, grantGeneration: string) =>
  grantBinding({
    origin: API_ORIGIN,
    workspaceId: 'wks_synthetic',
    principalId: 'usr_synthetic',
    clientId: 'client_synthetic',
    grantId,
    grantGeneration,
  });

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    if ((await stat(path)).isDirectory()) out.push(...(await walk(path)));
    else out.push(await readFile(path, 'utf8'));
  }
  return out;
}

async function localHarness(): Promise<AnswerHarness & { cleanup(): void }> {
  const dir = tempDir();
  return {
    // Each open is a new instance, as a restarted process would make: no lock survives it.
    open: (binding: Binding) => {
      const p = binding as ProfileBinding;
      return ProfileAnswerStore.open(dir.path, p.profile, binding);
    },
    openCapped: (binding: Binding, max: number) => {
      const p = binding as ProfileBinding;
      return ProfileAnswerStore.open(join(dir.path, 'capped'), p.profile, binding, undefined, max);
    },
    bindings: {
      a: profile('default', 'genone'),
      b: profile('work', 'gentwo'),
      aLater: profile('default', 'genthree'),
    },
    savesFiles: true,
    dump: async () => (await walk(dir.path)).join('\n'),
    purgeIntent: async (binding: Binding, key: string, andRead?: string) => {
      const answers = join(dir.path, 'profiles', (binding as ProfileBinding).profile, 'answers');
      await rm(join(answers, 'intents', `${key}.json`), { force: true });
      if (andRead !== undefined)
        await rm(join(answers, 'reads', `${readKey(binding, andRead)}.json`), { force: true });
    },
    cleanup: () => dir.cleanup(),
  };
}

async function hostedHarness(): Promise<AnswerHarness & { cleanup(): void }> {
  const backend = new MemoryAnswerBackend();
  return {
    open: async (binding: Binding) => backend.view(binding),
    openCapped: async (binding: Binding, max: number) => new MemoryAnswerBackend(max).view(binding),
    bindings: { a: grant('grant_one', 'g1'), b: grant('grant_two', 'g1'), aLater: grant('grant_one', 'g2') },
    savesFiles: false,
    dump: async () =>
      [
        ...backend.intents.values(),
        ...backend.reads.values(),
        ...backend.own.values(),
        ...backend.admitted.values(),
      ].join('\n'),
    purgeIntent: async (binding: Binding, key: string, andRead?: string) => {
      backend.intents.delete(key);
      if (andRead !== undefined) backend.reads.delete(`${JSON.stringify(binding)}\u0000${andRead}`);
    },
    cleanup: () => undefined,
  };
}

// The suites take the test API, so @sess.si/mcp/testing carries no test runner.
const vitest = { describe, it, expect };
// Two contract cases fill the store to its bound, and on the profile store the first takes about 20
// seconds in a full run. Only they get longer: the configured limit is what shows another case waiting
// past its own bound. The contract calls `it(name, fn)` and no other form.
const fills = /^(bounds unresolved intents|admits a new unresolved intent atomically)/;
const contractIt = ((name: string, fn: () => Promise<void>) =>
  it(name, fills.test(name) ? { timeout: 60_000 } : {}, fn)) as typeof it;
const contractVitest = { describe, it: contractIt, expect };
answerStoreContract('local profile store', localHarness, contractVitest);
answerStoreContract('hosted-style store', hostedHarness, contractVitest);
answerScenarios('local profile store', localHarness, vitest);
answerScenarios('hosted-style store', hostedHarness, vitest);
connectedScenarios('local profile store', localHarness, vitest);
connectedScenarios('hosted-style store', hostedHarness, vitest);

// The one-grant Keep file's size. sess_answer asks Keep with one secret, and a grant covers one
// round. Sess's own bounds do not keep that file under MAX_RETURNED_FILE_BYTES: a round carries
// its Surface (up to 131,072 bytes), its answer (up to the 262,144-byte request body, which a
// revision stored with the older field limits, 50 fields of 10,000 characters, can fill) and, at
// their format bounds, the receipt twice (32,768 each), the person's archival envelope (65,536,
// itself holding the receipt), the closing receipt (8,192), two revision envelopes and the keys:
// 131,072 + 262,144 + 2 x 32,768 + 65,536 + 8,192 = 532,480 bytes before the envelopes, the keys,
// the inventory and the file's own members, over 524,288. So a hosted result can meet a verified
// file it cannot return, and Keep serves that same file to every repeat: it is reported as
// too_large, the answer still accepted, and never as pending with a repeat to make.
describe('a hosted answer whose verified file is larger than a result returns', () => {
  const setup = (maxReturnedFileBytes?: number) => {
    const backend = new MemoryAnswerBackend();
    const link = new FakeLink();
    const engine = () =>
      new LinkAnswering({
        store: backend.view(grant('grant_large', 'g1')),
        links: link.operations(),
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
        ...(maxReturnedFileBytes === undefined ? {} : { maxReturnedFileBytes }),
      });
    return { link, engine };
  };
  const validate = new Ajv({ strict: false }).compile(answerResultSchema);

  it.each([
    ['at the default bound, one byte over', undefined, MAX_RETURNED_FILE_BYTES + 1],
    ['far over the default bound', undefined, 2 * MAX_RETURNED_FILE_BYTES],
    ['over a smaller configured bound', 4_096, 8_192],
  ])(
    '%s: accepted and too_large, never pending, and a repeat sends nothing and says the same',
    async (_l, limit, target) => {
      const { link, engine } = setup(limit);
      await engine().read(link.href);
      // A note long enough that the signed file is `target` bytes or a little more.
      const args = { link: link.href, revision: 1, action: 'approve', data: { note: 'x'.repeat(target) } };
      const first = await engine().answer(args);
      if (!('answer' in first)) throw new Error('expected an answer');
      const bound = limit ?? MAX_RETURNED_FILE_BYTES;
      const a = first.answer;
      expect(a.outcome).toBe('accepted');
      expect(a.file_verified).toBe(true);
      expect([a.file_saved, a.file_returned]).toEqual([false, false]);
      expect(a.file.status).toBe('too_large');
      if (a.file.status !== 'too_large') return;
      expect(a.file.limit_bytes).toBe(bound);
      expect(a.file.size_bytes).toBeGreaterThan(bound);
      expect(a.summary).toBe(fileTooLargeSummary('approve', 1, a.file.size_bytes, bound));
      // Never the pending line, and never a repeat to make.
      expect(a.summary).not.toBe(acceptedSummary('approve', 1, 'pending'));
      expect(a.summary).not.toMatch(/repeat the identical call|call again|try again/i);
      expect(a.summary).toContain('Repeating the call will not change that.');
      expect(a.summary).toContain('npx @sess.si/sdk answer');
      expect(validate(first), JSON.stringify(validate.errors)).toBe(true);
      // A repeat anyway: no second answer, the same verified file, the same permanent report.
      const again = await engine().answer(args);
      if (!('answer' in again)) throw new Error('expected an answer');
      expect(again.answer.file).toEqual(a.file);
      expect(again.answer.summary).toBe(a.summary);
      expect(link.sends).toBe(1);
      expect(link.events).toHaveLength(1);
    },
  );

  it('a file at the bound is still returned, as before', async () => {
    const { link, engine } = setup(4_096);
    await engine().read(link.href);
    const result = await engine().answer({
      link: link.href,
      revision: 1,
      action: 'approve',
      data: { note: 'ok' },
    });
    if (!('answer' in result)) throw new Error('expected an answer');
    expect(result.answer.file.status).toBe('returned');
    expect(result.answer.summary).toBe(acceptedSummary('approve', 1, 'returned'));
  });

  it('a Keep that fails now is still pending with its repeat: only a size is permanent', async () => {
    const { link, engine } = setup();
    await engine().read(link.href);
    link.keepFails = true;
    const args = { link: link.href, revision: 1, action: 'approve', data: { note: 'ok' } };
    const result = await engine().answer(args);
    if (!('answer' in result)) throw new Error('expected an answer');
    expect(result.answer.file).toEqual({ status: 'pending' });
    expect(result.answer.summary).toBe(acceptedSummary('approve', 1, 'pending'));
    link.keepFails = false;
    const later = await engine().answer(args);
    if (!('answer' in later)) throw new Error('expected an answer');
    expect(later.answer.file.status).toBe('returned');
    expect(link.sends).toBe(1);
  });
});

/**
 * The pending summary's own sentences, taken from its source and never typed here: those the pending
 * summary has and the saved one does not (changed expectation: two, a fact and what a repeat does).
 */
function pendingSentences(): string[] {
  const sentences = (s: string) => s.split(/(?<=\.)\s+/);
  const saved = new Set(sentences(acceptedSummary('approve', 1, 'saved')));
  return sentences(acceptedSummary('approve', 1, 'pending')).filter((s) => !saved.has(s));
}

// The default bound exactly: a verified file of MAX_RETURNED_FILE_BYTES is returned, and one byte
// more is too_large, reported once and never pending; a repeat fetches nothing. The too-large line
// says that repeating changes nothing, so what it must never carry is a sentence of the pending line.
describe('sess_answer at MAX_RETURNED_FILE_BYTES exactly', () => {
  /** One answer on a fresh link and engine, with a note of `length` ASCII characters. */
  const answerWith = async (length: number, maxReturnedFileBytes?: number) => {
    const link = new FakeLink();
    const backend = new MemoryAnswerBackend();
    const engine = () =>
      new LinkAnswering({
        store: backend.view(grant('grant_bound', 'g1')),
        links: link.operations(),
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
        ...(maxReturnedFileBytes === undefined ? {} : { maxReturnedFileBytes }),
      });
    await engine().read(link.href);
    const args = { link: link.href, revision: 1, action: 'approve', data: { note: 'x'.repeat(length) } };
    const result = await engine().answer(args);
    if (!('answer' in result)) throw new Error('expected an answer');
    return { link, engine, args, answer: result.answer };
  };
  /** The note length whose signed file is exactly `bytes` long (the file grows one byte a character). */
  const noteFor = async (bytes: number) => {
    const roomy = 4 * MAX_RETURNED_FILE_BYTES;
    const sizeOf = async (n: number) => {
      const { answer } = await answerWith(n, roomy);
      if (answer.file.status !== 'returned') throw new Error('expected a returned file');
      return Buffer.byteLength(answer.file.content, 'utf8');
    };
    const [a, b] = [await sizeOf(1_000), await sizeOf(2_000)];
    expect(b - a).toBe(1_000);
    return 1_000 + (bytes - a);
  };

  it('a file of exactly the bound is returned, whole', async () => {
    const { answer } = await answerWith(await noteFor(MAX_RETURNED_FILE_BYTES));
    expect(answer.file.status).toBe('returned');
    if (answer.file.status !== 'returned') return;
    expect(Buffer.byteLength(answer.file.content, 'utf8')).toBe(MAX_RETURNED_FILE_BYTES);
    expect(answer.summary).toBe(acceptedSummary('approve', 1, 'returned'));
  });

  it('one byte over is too_large once, in the signed words, never pending; a repeat fetches nothing', async () => {
    const { link, engine, args, answer } = await answerWith(await noteFor(MAX_RETURNED_FILE_BYTES + 1));
    expect(answer.file).toEqual({
      status: 'too_large',
      size_bytes: MAX_RETURNED_FILE_BYTES + 1,
      limit_bytes: MAX_RETURNED_FILE_BYTES,
    });
    expect(answer.summary).toBe(
      fileTooLargeSummary('approve', 1, MAX_RETURNED_FILE_BYTES + 1, MAX_RETURNED_FILE_BYTES),
    );
    const pending = pendingSentences();
    expect(pending).toHaveLength(2);
    expect(pending[1]).toMatch(/repeat/);
    for (const sentence of pending) expect(answer.summary).not.toContain(sentence);
    expect(answer.summary).toContain('Repeating the call will not change that.');
    expect(answer.summary).not.toMatch(/may never arrive|checks for it|call again|try again/i);
    const [sends, keeps] = [link.sends, link.keeps];
    const again = await engine().answer(args);
    if (!('answer' in again)) throw new Error('expected an answer');
    expect(again.answer).toEqual(answer);
    expect([link.sends, link.keeps]).toEqual([sends, keeps]);
  });
});

// A too-large outcome is recorded once and answered from the record: its size and the bound only,
// no file bytes, and the secret and answer data dropped as for a saved file (nothing uses them
// again: a repeat never asks Keep and never sends). It survives a restart in both stores' shapes.
describe('a too-large outcome, recorded', () => {
  const LIMIT = 4_096;
  const setup = () => {
    const backend = new MemoryAnswerBackend();
    const link = new FakeLink();
    const engine = () =>
      new LinkAnswering({
        store: backend.view(grant('grant_rec', 'g1')),
        links: link.operations(),
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
        maxReturnedFileBytes: LIMIT,
      });
    const stored = () => {
      expect(backend.intents.size).toBe(1);
      const [key, text] = [...backend.intents.entries()][0]!;
      return { key, text, record: JSON.parse(text) as AnswerIntentRecord };
    };
    return { backend, link, engine, stored };
  };
  const note = 'y'.repeat(3 * LIMIT);
  const call = async (engine: () => LinkAnswering, link: FakeLink) => {
    const r = await engine().answer({ link: link.href, revision: 1, action: 'approve', data: { note } });
    if (!('answer' in r)) throw new Error('expected an answer');
    return r.answer;
  };

  it('holds only its size and the bound: no file bytes, no secret, no answer data; a fresh engine answers from it with no Keep and no send', async () => {
    const { link, engine, stored } = setup();
    await engine().read(link.href);
    const first = await call(engine, link);
    if (first.file.status !== 'too_large') throw new Error('expected too_large');
    const { key, text, record } = stored();
    expect(record.file?.tooLarge).toEqual({ size: first.file.size_bytes, limit: LIMIT });
    expect(Object.keys(record.file ?? {}).sort()).toEqual(['receipt', 'sha256', 'tooLarge']);
    expect(record.secret).toBeUndefined();
    expect(record.request).toEqual({ revision: 1, action_id: 'approve' });
    expect(record.fileReturnedAt).toBeUndefined();
    expect(text).not.toContain(note.slice(0, 64));
    expect(decodeAnswerIntent(JSON.parse(text), key)).toEqual(record);
    const [sends, keeps] = [link.sends, link.keeps];
    for (let i = 0; i < 3; i++) expect(await call(engine, link)).toEqual(first);
    expect([link.sends, link.keeps]).toEqual([sends, keeps]);
  });

  it('a record written before this version (no outcome, its secret kept) behaves as before: one more Keep, then recorded and answered from the record', async () => {
    const { backend, link, engine, stored } = setup();
    await engine().read(link.href);
    link.keepFails = true;
    expect((await call(engine, link)).file).toEqual({ status: 'pending' });
    const pending = stored();
    expect(pending.record.secret).toBeDefined();
    link.keepFails = false;
    const first = await call(engine, link);
    const now = stored().record;
    // The earlier version's write: the file's digests, no outcome, the secret and data still held.
    const earlier: AnswerIntentRecord = {
      ...pending.record,
      file: { sha256: now.file!.sha256, receipt: now.file!.receipt },
      updatedAt: now.updatedAt,
    };
    backend.intents.set(pending.key, JSON.stringify(earlier));
    const [sends, keeps] = [link.sends, link.keeps];
    expect(await call(engine, link)).toEqual(first);
    expect([link.sends, link.keeps]).toEqual([sends, keeps + 1]);
    expect(stored().record.file?.tooLarge).toEqual(now.file?.tooLarge);
    expect(await call(engine, link)).toEqual(first);
    expect([link.sends, link.keeps]).toEqual([sends, keeps + 1]);
  });

  it.each([
    ['the local profile store', localHarness],
    ['the hosted-style store', hostedHarness],
  ])('%s keeps a settled too-large intent exactly across a reopen', async (_n, harness) => {
    const h = await harness();
    try {
      const full = intentFor(h.bindings.a, 7, 'accepted');
      const file = { sha256: `sha256:${'2'.repeat(64)}`, receipt: `sha256:${'3'.repeat(64)}` };
      const final: AnswerIntentRecord = {
        ...full,
        secret: undefined,
        request: { revision: 1, action_id: 'approve' },
        file: { ...file, tooLarge: { size: 600_000, limit: MAX_RETURNED_FILE_BYTES } },
        updatedAt: '2026-12-14T12:00:05.000Z',
      };
      delete final.secret;
      await seedIntent(await h.open(h.bindings.a), final, full);
      const again = await h.open(h.bindings.a);
      expect(await again.loadIntent(final.key)).toEqual(final);
    } finally {
      h.cleanup();
    }
  });

  // A copy returned once, then a later copy of the same round over the unchanged bound: Keep
  // assembles each copy afresh and can add to it (a closing receipt, once the exchange closes), and
  // a returned file keeps its secret, so the identical call asks Keep again. The outcome is
  // recorded durably in a record the decoder accepts: no return time, no secret, no answer data.
  it('a file returned once, then a later copy over the unchanged bound: recorded durably, data and secret dropped, and never fetched again', async () => {
    const { link, engine, stored } = setup();
    await engine().read(link.href);
    const args = { link: link.href, revision: 1, action: 'approve', data: { note: 'ok' } };
    const answer = async () => {
      const r = await engine().answer(args);
      if (!('answer' in r)) throw new Error('expected an answer');
      return r.answer;
    };
    expect((await answer()).file.status).toBe('returned');
    const returned = stored().record;
    expect(returned.fileReturnedAt).toBeDefined();
    expect(returned.secret).toBeDefined();
    // The later copy: the same signed round, with more beside it.
    link.keepSubstitute = (round) =>
      JSON.stringify({ ...JSON.parse(signedFile(round)), closing: 'z'.repeat(LIMIT) });
    const keepsBefore = link.keeps;
    const later = await answer();
    expect(later.file.status).toBe('too_large');
    if (later.file.status !== 'too_large') return;
    expect(later.file.limit_bytes).toBe(LIMIT);
    expect(link.keeps).toBe(keepsBefore + 1);
    const { key, text, record } = stored();
    expect(record.file?.tooLarge).toEqual({ size: later.file.size_bytes, limit: LIMIT });
    expect(record.fileReturnedAt).toBeUndefined();
    expect(record.secret).toBeUndefined();
    expect(record.request).toEqual({ revision: 1, action_id: 'approve' });
    expect(record.updatedAt > returned.updatedAt).toBe(true);
    expect(decodeAnswerIntent(JSON.parse(text), key)).toEqual(record);
    const [sends, keeps] = [link.sends, link.keeps];
    for (let i = 0; i < 3; i++) expect(await answer()).toEqual(later);
    expect([link.sends, link.keeps]).toEqual([sends, keeps]);
  });

  it.each([
    ['the local profile store', localHarness],
    ['the hosted-style store', hostedHarness],
  ])('%s takes the returned-to-too-large write and keeps it across a reopen', async (_n, harness) => {
    const h = await harness();
    try {
      const full = intentFor(h.bindings.a, 9, 'accepted');
      const digests = { sha256: `sha256:${'4'.repeat(64)}`, receipt: `sha256:${'5'.repeat(64)}` };
      const returned: AnswerIntentRecord = {
        ...full,
        file: digests,
        fileReturnedAt: '2026-12-14T12:00:05.000Z',
        updatedAt: '2026-12-14T12:00:05.000Z',
      };
      const store = await h.open(h.bindings.a);
      await seedIntent(store, returned);
      const { secret: _s, fileReturnedAt: _t, ...rest } = returned;
      const recorded: AnswerIntentRecord = {
        ...rest,
        request: { revision: 1, action_id: 'approve' },
        file: { ...digests, tooLarge: { size: 600_000, limit: MAX_RETURNED_FILE_BYTES } },
        updatedAt: '2026-12-14T12:00:06.000Z',
      };
      await store.updateIntent(recorded, returned.updatedAt);
      const again = await h.open(h.bindings.a);
      expect(await again.loadIntent(recorded.key)).toEqual(recorded);
    } finally {
      h.cleanup();
    }
  });

  it('recording the outcome needs no place: a returned intent stays resolved in a store whose unresolved places are all taken', async () => {
    const backend = new MemoryAnswerBackend();
    const binding = grant('grant_full', 'g1');
    const store = backend.view(binding);
    const full = intentFor(binding, 10, 'accepted');
    const digests = { sha256: `sha256:${'6'.repeat(64)}`, receipt: `sha256:${'7'.repeat(64)}` };
    const returned: AnswerIntentRecord = {
      ...full,
      file: digests,
      fileReturnedAt: '2026-12-14T12:00:05.000Z',
      updatedAt: '2026-12-14T12:00:05.000Z',
    };
    await seedIntent(store, returned);
    // Every unresolved place is taken by other decisions.
    for (let n = 0; n < MAX_UNRESOLVED_ANSWERS; n++) {
      const other = claimable(intentFor(binding, 1_000 + n));
      backend.intents.set(other.key, JSON.stringify(other));
    }
    await expect(seedIntent(store, intentFor(binding, 2_000))).rejects.toMatchObject({
      code: 'STATE_STORE_FULL',
    });
    const { secret: _s, fileReturnedAt: _t, ...rest } = returned;
    const recorded: AnswerIntentRecord = {
      ...rest,
      request: { revision: 1, action_id: 'approve' },
      file: { ...digests, tooLarge: { size: 600_000, limit: MAX_RETURNED_FILE_BYTES } },
      updatedAt: '2026-12-14T12:00:06.000Z',
    };
    await store.updateIntent(recorded, returned.updatedAt);
    expect(await store.loadIntent(recorded.key)).toEqual(recorded);
  });

  it('the record is checked: exactly a size past a positive bound, never with a saved path or a returned time', () => {
    const full = intentFor(grant('grant_rec', 'g1'), 8, 'accepted');
    const base: AnswerIntentRecord = {
      ...full,
      request: { revision: 1, action_id: 'approve' },
      file: { sha256: `sha256:${'2'.repeat(64)}`, receipt: `sha256:${'3'.repeat(64)}` },
    };
    delete base.secret;
    const withOutcome = (tooLarge: unknown, extra: Record<string, unknown> = {}) =>
      JSON.parse(
        JSON.stringify({ ...base, ...extra, file: { ...base.file, ...(extra.file as object), tooLarge } }),
      );
    expect(decodeAnswerIntent(withOutcome({ size: 10, limit: 9 }), base.key).file?.tooLarge).toEqual({
      size: 10,
      limit: 9,
    });
    for (const bad of [
      withOutcome({ size: 9, limit: 9 }),
      withOutcome({ size: 8, limit: 9 }),
      withOutcome({ size: 10, limit: 0 }),
      withOutcome({ size: 10.5, limit: 9 }),
      withOutcome({ size: 10, limit: 9, content: 'x' }),
      withOutcome({ size: 10 }),
      withOutcome('10'),
      withOutcome({ size: 10, limit: 9 }, { file: { path: '/tmp/x.json' } }),
      withOutcome({ size: 10, limit: 9 }, { fileReturnedAt: '2026-12-14T12:00:05.000Z' }),
    ])
      expect(() => decodeAnswerIntent(bad, base.key)).toThrow(AdapterError);
    // Without its outcome, a record without its secret is not settled: refused as before.
    expect(() => decodeAnswerIntent(JSON.parse(JSON.stringify(base)), base.key)).toThrow(AdapterError);
  });
});

describe('the local answer store’s refusal of an inconsistent record', () => {
  it('says the storeInconsistent message, from its one source', async () => {
    const h = await localHarness();
    try {
      const store = await h.open(h.bindings.a);
      const bad = { ...intentFor(h.bindings.a, 4), clientEventId: commitment(freshSecret()) };
      await expect(store.claimIntent(claimable(bad))).rejects.toMatchObject({
        code: 'STATE_STORE_ERROR',
        message:
          'A saved answer record is unreadable or inconsistent. It was left unchanged and this call sent no answer.',
      });
      // Changed expectation: a record can be found bad after a read went to Sess on the same call.
      expect(PROPOSED_MESSAGES.storeInconsistent).toMatch(/this call sent no answer\.$/);
    } finally {
      h.cleanup();
    }
  });
});

describe('sess_answer link check', () => {
  it('takes a private Sess link on the API host or the host it is the api. host of, and nothing else', () => {
    const ok = newLink();
    expect(parseAnswerLink(ok, API_ORIGIN, false).href).toBe(ok);
    const code = ok.split('/').pop()!;
    for (const bad of [
      `https://evil.test/n/${code}`,
      `https://api.sess.test.evil.test/n/${code}`,
      // Only the two hosts built from the API origin (fail closed): no sibling, parent or deeper host.
      `https://www.sess.test/n/${code}`,
      `https://app.sess.test/n/${code}`,
      `https://test/n/${code}`,
      `https://api.api.sess.test/n/${code}`,
      `https://sess.test:8443/n/${code}`,
      `http://sess.test/n/${code}`,
      `https://sess.test/n/${code}?x=1`,
      `https://sess.test/n/${code}#x`,
      `https://user@sess.test/n/${code}`,
      // Changed expectation (the public start): an inbox's address is answered now; an /a/ path that
      // is not an inbox's name is still refused, and so is a public one where only a private one goes.
      `https://sess.test/a/some_inbox`,
      `https://sess.test/a/-x`,
      `https://sess.test/a/${'x'.repeat(41)}`,
      `https://sess.test/n/${code}/keep`,
      ` ${ok}`,
    ]) {
      let message = '';
      expect(() => {
        try {
          parseAnswerLink(bad, API_ORIGIN, false);
        } catch (error) {
          message = (error as Error).message;
          throw error;
        }
      }).toThrow();
      expect(message).not.toContain(code);
    }
    expect(parseAnswerLink(`https://api.sess.test/n/${code}`, API_ORIGIN, false).origin).toBe(API_ORIGIN);
    expect(parseAnswerLink('https://sess.test/a/some-inbox', API_ORIGIN, false).path).toBe('/a/some-inbox');
    expect(() => parseAnswerLink('https://sess.test/a/some-inbox', API_ORIGIN, false, false)).toThrow();
    expect(parseAnswerLink(`http://localhost:8787/n/${code}`, 'http://localhost:8787', true).path).toBe(
      `/n/${code}`,
    );
    expect(() =>
      parseAnswerLink(`http://localhost:8787/n/${code}`, 'http://localhost:8787', false),
    ).toThrow();
  });

  it('the local store keeps its files owner-only', async () => {
    const h = await localHarness();
    try {
      const store = await h.open(h.bindings.a);
      const path = await store.saveFile!(`sa_${'k'.repeat(43)}`, '{"x":1}');
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      // The same bytes again are the same file; other bytes are refused, never replacing it.
      expect(await store.saveFile!(`sa_${'k'.repeat(43)}`, '{"x":1}')).toBe(path);
      await expect(store.saveFile!(`sa_${'k'.repeat(43)}`, '{"x":2}')).rejects.toMatchObject({
        code: 'STATE_STORE_ERROR',
      });
      expect(await readFile(path, 'utf8')).toBe('{"x":1}');
    } finally {
      h.cleanup();
    }
  });
});

// The review's proposed regression cases, kept as written: the memory backend
// models an isolated connection. Count effects, not returned data. The public card survives when
// the child intent is purged. (Its held-address spellings are in tests/answer-tool.test.ts's
// matrix and the scenarios.)
describe('an inbox opening is not fresh authority to repeat a submission', () => {
  const setup = () => {
    const store = new MemoryAnswerBackend();
    const binding = grant('test_inbox', 'g1');
    const link = new FakePublicLink('address');
    const open = (links = link.operations()) =>
      new LinkAnswering({
        store: store.view(binding),
        links,
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
      });
    const submit = (href = link.href) => ({
      link: href,
      revision: 1,
      action: 'approve',
      data: { note: 'ok' },
    });
    return { store, binding, link, open, submit };
  };

  for (const mode of ['settled', 'lost reply', 'late read'] as const) {
    it(`child purged after ${mode}: a delayed tool retry cannot send`, async () => {
      const { store, link, open, submit } = setup();
      await open().read(link.href);
      let release!: () => void;
      const wait = new Promise<void>((done) => (release = done));
      let ready!: () => void;
      const started = new Promise<void>((done) => (ready = done));
      const ops = link.operations();
      const delayed =
        mode === 'late read'
          ? open({
              ...ops,
              read: async (url, signal) => {
                const card = await ops.read(url, signal);
                ready();
                await wait;
                return card;
              },
            })
              .read(link.href)
              .then(
                () => 'read',
                (e: { code?: string; retryable?: boolean }) => `${e.code}:${e.retryable}`,
              )
          : undefined;
      if (delayed) await started;
      try {
        if (mode === 'lost reply') {
          link.nextStart = 'drop_ack';
          await expect(open().answer(submit())).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
        } else {
          const first = await open().answer(submit());
          expect('answer' in first && first.answer.outcome).toBe('accepted');
        }
        expect(link.children.size).toBe(1);
        expect(store.intents.size).toBe(1);
        store.intents.clear(); // just the one child intent, not the parent or the connection
      } finally {
        release();
      }
      // Added (the reviewer of #1955's connector side): the read that crossed the admission is not
      // kept and is not retryable, so a host does not repeat it on its own.
      if (delayed) expect(await delayed).toBe('NOT_ANSWERABLE:false');
      const before = link.starts;
      const outcome = await open()
        .answer(submit())
        .then(
          () => 'sent',
          (e: { code?: string; retryable?: boolean }) => `${e.code}:${e.retryable}`,
        );
      expect(link.starts).toBe(before);
      expect(link.children.size).toBe(1);
      // Pinned (the pre-review of eabb136c): the start's admission fact refuses it (AnswerStartSpent).
      expect(outcome).toBe('NOT_ANSWERABLE:false');
      expect(store.intents.size).toBe(0);
    });
  }
});

// The review: "A child, expiring read or prunable intent alone cannot remember
// consumption. Keep only the non-renewable admission fact within the permitted parent/authority
// lifetime." The local store prunes resolved intents and reads after ANSWER_RETENTION_MS; the
// public start's admission fact is not either of them: an inbox address is permanent, and so is
// the fact of its one start; an Ask's is kept as long as an Ask's own-link mark (its link's
// longest life), and no longer.
describe('the local store keeps a public start past the answer records’ retention', () => {
  const DAY = 86_400_000;
  async function setup(kind: 'address' | 'ask') {
    const dir = tempDir();
    let t = Date.parse('2026-12-14T12:00:00.000Z');
    const now = () => new Date(t);
    const binding = profile('default', 'genone');
    const card = new FakePublicLink(kind);
    const engine = async (link: { operations(): LinkOperations } = card) =>
      new LinkAnswering({
        store: await ProfileAnswerStore.open(dir.path, 'default', binding, now),
        links: link.operations(),
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
        now,
      });
    const args = (href: string) => ({ link: href, revision: 1, action: 'approve', data: { note: 'ok' } });
    const answers = join(dir.path, 'profiles', 'default', 'answers');
    /** Moves the clock, then has another link's answer prune what is past the retention. */
    const age = async (ms: number) => {
      t += ms;
      const other = new FakeLink();
      await (await engine(other)).read(other.href);
      await (await engine(other)).answer(args(other.href));
    };
    return { dir, card, engine, args, answers, age };
  }

  it('an inbox address answered more than the retention ago, its intent and read pruned, starts nothing again', async () => {
    const { dir, card, engine, args, answers, age } = await setup('address');
    try {
      await (await engine()).read(card.href);
      await (await engine()).answer(args(card.href));
      await age(ANSWER_RETENTION_MS + DAY);
      const left = await readdir(join(answers, 'intents'));
      expect(left).toHaveLength(1); // only the other link's: the public start's intent aged out
      expect(stateOf(await (await engine()).read(card.href))).toBe('active');
      await expect((await engine()).answer(args(card.href))).rejects.toMatchObject({
        code: 'NOT_ANSWERABLE',
        retryable: false,
      });
      expect([card.starts, card.children.size]).toEqual([1, 1]);
    } finally {
      dir.cleanup();
    }
  });

  it('a public start saved before its admission fact existed is kept as one when its intent ages out', async () => {
    const { dir, card, engine, args, answers, age } = await setup('address');
    try {
      await (await engine()).read(card.href);
      await (await engine()).answer(args(card.href));
      // As a store written before the fact existed holds it: the start's intent, no fact.
      await rm(join(answers, 'admitted'), { recursive: true, force: true });
      await age(ANSWER_RETENTION_MS + DAY);
      await (await engine()).read(card.href);
      await expect((await engine()).answer(args(card.href))).rejects.toMatchObject({
        code: 'NOT_ANSWERABLE',
        retryable: false,
      });
      expect([card.starts, card.children.size]).toEqual([1, 1]);
    } finally {
      dir.cleanup();
    }
  });

  it('an Ask’s start is kept as long as an Ask link can live, and removed after it', async () => {
    const { dir, card, engine, args, answers, age } = await setup('ask');
    try {
      await (await engine()).read(card.href);
      await (await engine()).answer(args(card.href));
      await age(ANSWER_RETENTION_MS + DAY);
      await (await engine()).read(card.href);
      await expect((await engine()).answer(args(card.href))).rejects.toMatchObject({
        code: 'NOT_ANSWERABLE',
      });
      expect(await readdir(join(answers, 'admitted'))).toHaveLength(1); // a public start's only
      await age(OWN_LINK_RETENTION_MS);
      expect(await readdir(join(answers, 'admitted'))).toHaveLength(0);
      expect(card.starts).toBe(1);
    } finally {
      dir.cleanup();
    }
  });
});

// The held address on the local store's own-address index: the upgrade from 0.10's marks, a mark
// interrupted between its index entry and its file, and unreadable mark files (whose they are is
// unknown until they can be read).
describe('the local store’s own inbox addresses across upgrade, interruption and unreadable marks', () => {
  async function setup() {
    const dir = tempDir();
    const binding = profile('default', 'genone');
    const card = new FakePublicLink('address');
    const own = join(dir.path, 'profiles', 'default', 'answers', 'own');
    const open = (b: Binding = binding) => ProfileAnswerStore.open(dir.path, 'default', b);
    const engine = async (b: Binding = binding) =>
      new LinkAnswering({
        store: await open(b),
        links: card.operations(),
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
      });
    /** A 0.10-format address mark (no resolution), written straight to disk. */
    const legacyMark = async (b: Binding, path: string) => {
      const digest = ownLinkDigest(path);
      const key = ownLinkKey(b, digest);
      await mkdir(own, { recursive: true });
      await writeFile(
        join(own, `${key}.json`),
        JSON.stringify({
          schema: 1,
          type: 'sess.own-link',
          key,
          binding: b,
          linkDigest: digest,
          kind: 'address',
          createdAt: '2026-12-01T00:00:00.000Z',
        }),
      );
      return key;
    };
    const variant = card.href.replace('/a/chem-', '/a/chem');
    return { dir, binding, card, own, open, engine, legacyMark, variant };
  }

  it('upgrade: a 0.10 address mark with no index refuses an inbox address variant as uncertain, before any request', async () => {
    const { dir, binding, card, engine, legacyMark, variant } = await setup();
    try {
      await legacyMark(binding, '/a/legacy-inbox');
      for (const at of [variant, card.href]) {
        const refused = await (await engine()).read(at).catch((e: unknown) => e);
        expect(refused).toMatchObject({
          code: 'NOT_ANSWERABLE',
          message: UNSIGNED_MESSAGES.ownAddressUncertain,
        });
      }
      expect(card.asked).toHaveLength(0);
    } finally {
      dir.cleanup();
    }
  });

  it('interrupted: an index entry whose mark was never written is no mark, and the mark written again is found', async () => {
    const { dir, binding, card, own, open, engine } = await setup();
    try {
      const store = await open();
      const family = ownFamilyDigest(new URL(card.href).pathname.slice('/a/'.length));
      const digest = ownLinkDigest(new URL(card.href).pathname);
      const mark = {
        schema: 1 as const,
        type: 'sess.own-link' as const,
        key: ownLinkKey(binding, digest),
        binding,
        linkDigest: digest,
        kind: 'address' as const,
        resolution: { family, otherExact: [], fallback: true },
        createdAt: new Date().toISOString(),
      };
      // As a crash between the two writes leaves it: the index lists the address, its mark file is
      // not there (the index is written first, so it may over-list, never under-list).
      await store.markOwnLink(mark);
      await rm(join(own, `${mark.key}.json`));
      expect(await store.hasOwnLink(digest)).toBe(false);
      expect(await store.ownAddresses(family)).toEqual({ marks: [], digestOnly: false });
      expect(stateOf(await (await engine()).read(card.href))).toBe('active');
      // The owner operation is repeated: the mark is written and found.
      await store.markOwnLink(mark);
      expect(await store.hasOwnLink(digest)).toBe(true);
      expect(await (await engine()).read(card.href).catch((e: { code: string }) => e.code)).toBe(
        'NOT_ANSWERABLE',
      );
    } finally {
      dir.cleanup();
    }
  });

  it('an unreadable mark file: another authority’s blocks nothing; one that cannot be attributed is reported, and lifted once repaired', async () => {
    const { dir, binding, card, own, engine, legacyMark } = await setup();
    try {
      const other = profile('default', 'gentwo');
      // Another generation's mark, unreadable as a mark but naming its authority.
      const key = await legacyMark(other, '/a/someone');
      const text = await readFile(join(own, `${key}.json`), 'utf8');
      await writeFile(join(own, `${key}.json`), text.replace('"kind":"address"', '"kind":"broken"'));
      expect(stateOf(await (await engine()).read(card.href))).toBe('active');
      // A file no authority can be read from, found when the index is built (as at an upgrade):
      // reported, never silently "uncertain" for ever.
      await rm(join(dir.path, 'profiles', 'default', 'answers', 'addresses'), { recursive: true });
      const stray = `so_${'z'.repeat(43)}.json`;
      await writeFile(join(own, stray), '{not json');
      const failed = await (await engine()).read(card.href).catch((e: unknown) => e);
      expect(failed).toMatchObject({
        code: 'STATE_STORE_ERROR',
        message: PROPOSED_MESSAGES.storeInconsistent,
      });
      // The owner removes it: rechecked on the next call, nothing stays set.
      await rm(join(own, stray));
      expect(stateOf(await (await engine()).read(card.href))).toBe('active');
      expect(binding).not.toEqual(other);
    } finally {
      dir.cleanup();
    }
  });
});
