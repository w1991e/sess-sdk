// Real, validating MCP clients, the stdio row: the connector's stdio entry in a spawned
// process (tests/fixtures/stdio-answer-server.mjs, over the root SDK's source), driven by the official
// MCP client 1.32.1, which lists the tools first and so validates each read's structuredContent
// against sess_read_link's listed output schema. The reads are the ones Sess's own code wrote for
// every kind of page (the root's tests/fixtures/link-reads-v3.json). Synthetic links, a temporary state directory and
// no network: the child's fetch never leaves it.
//
// The child runs plain JavaScript on every Node the adapter supports (22.14.0 up): before spawning,
// the connector's stdio entry, src/server.ts, is bundled with the root SDK's source into the
// temporary directory by rolldown, the bundler vitest's vite already installs. Node's own type
// stripping and `registerHooks` are not on 22.14.0, the adapter's floor.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'rolldown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_RESULT_NOTES,
  ANSWER_MESSAGES,
  CONNECTED_START_NOTE,
  HELD_PAGE_NOTES,
  PAGE_NOT_ACCEPTING,
  PUBLIC_LINK_NOTE,
  QUOTED_AS_DATA,
  RULE_3_REMINDER,
  WAITING_NOTE,
} from '../src/answer-words.js';
import { TOOL_NAMES } from '../src/tools.js';
import { expectExactResult } from './exact-results.js';
import { env, tempDir } from './helpers.js';

type Read = Record<string, unknown> & {
  state: string;
  surface_revision: number;
  interaction?: { actions: { id: string }[] } & Record<string, unknown>;
  help: { what: string; answer?: string };
};
// A computed path: outside this package, and not part of its type check.
const { LINK_READS } = (await import(
  /* @vite-ignore */ fileURLToPath(new URL('../../../tests/fixtures/link-reads.ts', import.meta.url))
)) as { LINK_READS: Record<string, Read> };
const isAddress = (name: string) => name.includes('address');
const LINKS = Object.fromEntries(
  Object.keys(LINK_READS).map((name) => [
    name,
    isAddress(name)
      ? `/a/chem-${randomBytes(3).toString('hex')}`
      : `/n/${randomBytes(16).toString('base64url')}`,
  ]),
);
const href = (path: string) => `https://sess.test${path}`;

const secretPath = () => `/n/${randomBytes(16).toString('base64url')}`;
const PLAIN = LINK_READS['sharing only, with the group']!;
const UNREAD = secretPath();
/** A link that reads well, then so that it cannot be used, then well again. */
const REREAD = {
  'an unknown state': { path: secretPath(), bad: { ...PLAIN, state: 'paused' } },
  'no response schema': { path: secretPath(), bad: { ...PLAIN, response_schema: undefined } },
  'no question': { path: secretPath(), bad: { ...PLAIN, interaction: undefined } },
  'another version': { path: secretPath(), bad: { ...PLAIN, version: 4 } },
};
/** A card at odds with the page that holds it. */
const unsound = (name: string, change: (card: any, component: any, body: any) => void) => {
  const body: any = structuredClone(LINK_READS[name]);
  change(body.shown_answers[0], body.interaction.source.components[0], body);
  return { path: secretPath(), bad: body as Read };
};
const UNSOUND = {
  'totals that differ': unsound('group card, standing', (card) => (card.respondents.answered = 1)),
  'a page without totals': unsound('group card, standing', (_, component) => delete component.respondents),
  'more started than entries': unsound('group card, standing', (card, component) => {
    card.respondents.started = component.respondents.started = 4;
  }),
  'an index that is text': unsound('single-answer card', (card) => (card.component = '0')),
  'one answer on two cards': unsound('single-answer card', (card, component, body) => {
    const at = body.interaction.source.components.push(component) - 1;
    body.shown_answers.push({ ...card, component: at });
  }),
};
/** A group card whose count is called `places`, on the page and in its card. */
const PLACES = unsound('group card, standing', (card, component) => {
  for (const side of [card, component]) {
    side.places = side.respondents;
    delete side.respondents;
  }
});

const adapter = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
// The connector's stdio entry over the repository root's SDK source, whose own dependencies
// resolve to this package's copies, as vitest.config.ts aliases them; node: built-ins stay external.
async function bundleEntry(outDir: string): Promise<string> {
  const file = join(outDir, 'stdio-entry.mjs');
  await build({
    input: adapter('src/server.ts'),
    platform: 'node',
    logLevel: 'silent',
    resolve: {
      alias: {
        '@sess.si/sdk': fileURLToPath(new URL('../../../src/index.ts', import.meta.url)),
        jose: adapter('node_modules/jose'),
        canonicalize: adapter('node_modules/canonicalize'),
        standardwebhooks: adapter('node_modules/standardwebhooks'),
      },
      extensionAlias: { '.js': ['.ts', '.js'] },
    },
    output: { file, format: 'esm' },
    write: true,
  });
  return file;
}

let dir: ReturnType<typeof tempDir>;
let client: Client;
let stderr = '';
beforeAll(async () => {
  dir = tempDir();
  const entry = await bundleEntry(dir.path);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/stdio-answer-server.mjs', import.meta.url)), entry],
    // Exactly this environment: nothing inherited.
    env: {
      ...(env(dir.path) as Record<string, string>),
      SESS_TEST_LINKS: JSON.stringify(
        Object.fromEntries([
          ...Object.entries(LINKS).map(([name, path]) => [path, LINK_READS[name]]),
          ...Object.values(REREAD).map(({ path, bad }) => [path, [PLAIN, bad, PLAIN]]),
          ...Object.values(UNSOUND).map(({ path, bad }) => [path, bad]),
          [PLACES.path, PLACES.bad],
          [UNREAD, PLAIN],
        ]),
      ),
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  client = new Client({ name: 'stdio-l1038', version: '0.0.0' });
  await client.connect(transport);
  // Listed first: from here the client validates every sess_answer result.
  const { tools } = await client.listTools();
  // Changed expectation (sess_verify_record): the child runs the repository's SDK source, which from
  // 0.12.1 has checkReceiptFile's archivalRecord option, so both checks are listed after sess_answer.
  expect(tools.map((t) => t.name)).toEqual([
    ...TOOL_NAMES,
    'sess_read_link',
    'sess_answer',
    'sess_verify',
    'sess_verify_record',
  ]);
}, 60_000);
afterAll(async () => {
  await client?.close();
  dir?.cleanup();
});

type Result = { isError?: unknown; content?: unknown; structuredContent?: unknown };
const read = async (name: string) => {
  const result = (await client.callTool({
    name: 'sess_read_link',
    arguments: { link: href(LINKS[name]!) },
  })) as Result;
  expect(result.isError).toBeFalsy();
  expectExactResult('sess_read_link', result.structuredContent);
  return (result.structuredContent as { link: Record<string, unknown> }).link;
};
/** What the plain page asks for, as deep as an answer goes. */
const parts = { selected: [0], quantities: [2, null] };
const count = (line: string) => stderr.split(`synthetic: ${line}`).length - 1;
const sent = () => count('an answer was sent');
const reads = () => count('the link was read');

const TAKES = { accepting: true, shown_to: 'nobody' };
const LOST = { accepting: false, reason: 'shown_answer_unavailable', shown_to: 'nobody' };
const MOVED = { accepting: false, reason: 'shown_group_moved_on', shown_to: 'nobody' };

describe('stdio, SDK 1.32.1: what Sess writes, through the spawned connector', () => {
  it.each<[string, Record<string, unknown> | undefined, string | undefined]>([
    ['plain active page', TAKES, undefined],
    ['sharing only, with the group', { ...TAKES, shown_to: 'group' }, undefined],
    ['sharing only, with anyone the sender asks', { ...TAKES, shown_to: 'anyone_sender_asks' }, undefined],
    ['single-answer card', TAKES, undefined],
    ['single-answer card, unavailable', LOST, undefined],
    ['group card, standing', TAKES, undefined],
    ['group card, moved on', MOVED, undefined],
    ['group card, with gaps', TAKES, undefined],
    ['group card, with an unavailable answer', LOST, undefined],
    ['waiting', undefined, undefined],
    ['completed, with a result', undefined, undefined],
    ['completed, with none', undefined, undefined],
    ['an Ask’s public link', TAKES, PUBLIC_LINK_NOTE],
    // Closed, it starts nothing, so nothing is said of a start; and it has no result of its own.
    ['an Ask’s public link, closed', undefined, undefined],
    ['an inbox’s address', TAKES, PUBLIC_LINK_NOTE],
    ['an agent’s address', TAKES, CONNECTED_START_NOTE],
  ])('%s: read as it is, and answered only where Sess takes an answer', async (name, answering, start) => {
    const served = LINK_READS[name]!;
    const { actions, ...question } = served.interaction ?? { actions: [] };
    const { result, shown_answers, response_schema: fields } = served;
    // As signed: of the link's help, the tool relays `what` alone.
    const readBefore = reads();
    const { note, reminder, ...link } = await read(name);
    // Changed expectation: where nothing can be answered now, the note goes on to say why and what is next.
    const why =
      served.state === 'waiting'
        ? WAITING_NOTE
        : answering === LOST
          ? HELD_PAGE_NOTES.shown_answer_unavailable
          : answering === MOVED
            ? HELD_PAGE_NOTES.shown_group_moved_on
            : undefined;
    expect(note).toBe(why === undefined ? QUOTED_AS_DATA : `${QUOTED_AS_DATA} ${why}`);
    // Sess says the same of such a page, to one who calls the link directly.
    expect(why !== undefined && served.state === 'active').toBe(
      served.state === 'active' && /^This page is not accepting a new answer/.test(served.help.answer!),
    );
    // What the tool relays of a link that takes no new answer never invites one.
    expect(/Answer it only if it was given to you/.test(served.help.what)).toBe(served.state === 'active');
    // With a button that cannot be undone, and only then.
    expect(reminder).toBe(name === 'plain active page' ? RULE_3_REMINDER : undefined);
    expect(link).toEqual({
      state: served.state,
      revision: served.surface_revision,
      served_at: served.served_at,
      actions,
      help: { what: served.help.what },
      ...(served.state === 'active' ? { question, fields, answering } : {}),
      ...(shown_answers ? { shown_answers } : {}),
      ...(start ? { start } : {}),
      ...(served.state !== 'completed' || name.includes('public')
        ? {}
        : result
          ? {
              agent_result: {
                status: 'given',
                signed: false,
                trusted: false,
                result,
                note: AGENT_RESULT_NOTES.given,
              },
            }
          : { agent_result: { status: 'not_available', note: AGENT_RESULT_NOTES.not_available } }),
    });
    await expect.poll(reads).toBeGreaterThan(readBefore);
    const [before, readOnce] = [sent(), reads()];
    const { isError, content } = (await client.callTool({
      name: 'sess_answer',
      arguments: {
        link: href(LINKS[name]!),
        revision: served.surface_revision,
        action: actions[0]?.id ?? 'send',
        data: name === 'plain active page' ? { ok: 'yes', agree: true, parts } : {},
      },
    })) as Result;
    // stderr is another pipe than the result's.
    if (answering?.accepting === true) {
      expect(isError).toBeFalsy();
      await expect.poll(sent).toBe(before + 1);
    } else {
      expect(isError).toBe(true);
      expect(JSON.stringify(content)).toContain('NOT_ANSWERABLE');
      // Changed expectation: a page that takes no answer now has its own refusal, with what to do next.
      expect(JSON.stringify(content)).toContain(
        served.state === 'active' ? PAGE_NOT_ACCEPTING : ANSWER_MESSAGES.notAnswerable,
      );
      expect(sent()).toBe(before);
    }
    // The read it was decided on, kept, is the only one.
    expect(reads()).toBe(readOnce);
  });

  it('those were every kind of read, and no diagnostic line names a link', () => {
    expect(Object.keys(LINKS)).toHaveLength(16);
    for (const path of Object.values(LINKS)) expect(stderr).not.toContain(path);
  });
});

describe('stdio, SDK 1.32.1: no answer on a read that does not carry it', () => {
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as Result;
  const answered = (path: string) =>
    call('sess_answer', { link: href(path), revision: PLAIN.surface_revision, action: 'send', data: {} });
  /** Refused, and nothing asked of Sess: what a later request writes on stderr comes after. */
  const refused = async (path: string, ...words: string[]) => {
    const before = [sent(), reads()];
    const { isError, content } = await answered(path);
    expect(isError).toBe(true);
    for (const word of words) expect(JSON.stringify(content)).toContain(word);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([sent(), reads()]).toEqual(before);
  };

  it.each(Object.entries(REREAD))(
    '%s, on a later read: none on the earlier one, until a read that can be used',
    async (_what, { path }) => {
      expect((await call('sess_read_link', { link: href(path) })).isError).toBeFalsy();
      const bad = await call('sess_read_link', { link: href(path) });
      expect(bad.isError).toBe(true);
      expect(JSON.stringify(bad.content)).toContain('SESS_PROTOCOL_ERROR');
      await refused(path, 'INVALID_ARGUMENTS', ANSWER_MESSAGES.noRead);
      expect((await call('sess_read_link', { link: href(path) })).isError).toBeFalsy();
      const before = sent();
      expect((await answered(path)).isError).toBeFalsy();
      await expect.poll(sent).toBe(before + 1);
    },
  );

  it.each(Object.entries(UNSOUND))('a card at odds with its page, %s', async (_what, { path }) => {
    const { structuredContent } = await call('sess_read_link', { link: href(path) });
    const { link } = structuredContent as { link: Record<string, unknown> };
    expect(link.answering).toMatchObject({ accepting: false, reason: 'read_inconsistent' });
    expect(link).not.toHaveProperty('shown_answers');
    await refused(path, 'NOT_ANSWERABLE', PAGE_NOT_ACCEPTING);
  });

  it('a group card whose count is called `places`: not understood, and no card is shown', async () => {
    const { structuredContent } = await call('sess_read_link', { link: href(PLACES.path) });
    const { link } = structuredContent as { link: Record<string, unknown> };
    expect(link.answering).toMatchObject({ accepting: false, reason: 'sdk_out_of_date' });
    expect(link).not.toHaveProperty('shown_answers');
    await refused(PLACES.path, 'NOT_ANSWERABLE');
  });

  it('a read of one link is none of another', async () => {
    expect((await call('sess_read_link', { link: href(LINKS['single-answer card']!) })).isError).toBeFalsy();
    await refused(UNREAD, 'INVALID_ARGUMENTS', ANSWER_MESSAGES.noRead);
    expect((await call('sess_read_link', { link: href(UNREAD) })).isError).toBeFalsy();
    const before = sent();
    expect((await answered(UNREAD)).isError).toBeFalsy();
    await expect.poll(sent).toBe(before + 1);
  });
});
