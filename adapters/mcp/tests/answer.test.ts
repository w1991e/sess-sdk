// sess_answer, the connector's answering tool (Sess Decision 0022 §4 A3, car e): the store
// contract and the design's scenarios, for the local profile store and a hosted-style store.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAnswerLink } from '../src/answer.js';
import { ProfileAnswerStore, commitment, freshSecret } from '../src/answer-store.js';
import { PROPOSED_MESSAGES } from '../src/answer-words.js';
import { intentFor } from '../src/testing/contract.js';
import { grantBinding, type Binding, type ProfileBinding } from '../src/store.js';
import { API_ORIGIN, MemoryAnswerBackend, newLink } from './answer-fakes.js';
import { answerStoreContract } from './answer-store-contract.js';
import { answerScenarios, type AnswerHarness } from './answer-suite.js';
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
      [...backend.intents.values(), ...backend.reads.values(), ...backend.own.values()].join('\n'),
    cleanup: () => undefined,
  };
}

// The suites take the test API, so @sess.si/mcp/testing carries no test runner.
const vitest = { describe, it, expect };
answerStoreContract('local profile store', localHarness, vitest);
answerStoreContract('hosted-style store', hostedHarness, vitest);
answerScenarios('local profile store', localHarness, vitest);
answerScenarios('hosted-style store', hostedHarness, vitest);

describe('the local answer store’s refusal of an inconsistent record', () => {
  it('says the signed storeInconsistent message, from its one source', async () => {
    const h = await localHarness();
    try {
      const store = await h.open(h.bindings.a);
      const bad = { ...intentFor(h.bindings.a, 4), clientEventId: commitment(freshSecret()) };
      await expect(store.saveIntent(bad)).rejects.toMatchObject({
        code: 'STATE_STORE_ERROR',
        message:
          'A saved answer record is unreadable or inconsistent. It was left unchanged and nothing was sent. Tell your owner.',
      });
      expect(PROPOSED_MESSAGES.storeInconsistent).toMatch(/Tell your owner\.$/);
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
