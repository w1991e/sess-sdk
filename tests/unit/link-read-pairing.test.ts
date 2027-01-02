// The reads Sess itself writes, through this SDK (tests/fixtures/link-reads.ts): each decodes, says
// whether it is answered, and a page Sess accepts an answer to is never refused here.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { answerLink, isStartCard, newLinkGrant, readLink, type LinkRead } from '../../src/index.js';
import { json } from '../fixtures/api.js';
import { LINK_READS as READS } from '../fixtures/link-reads.js';

const LINK = `https://sess.example/n/${'1'.repeat(22)}`;
const ADDRESS = 'https://sess.example/a/synthetic-agent';
const linkOf = (name: string) => (name.includes('address') ? ADDRESS : LINK);

/** Sess, serving this read and taking any answer. */
function sess(name: string) {
  const sent: string[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    if (init.method === 'GET')
      return json(
        READS[name],
        200,
        name.includes('address') ? { 'content-location': '/a/synthetic-agent' } : {},
      );
    sent.push(String(init.body));
    return json({
      status: 'accepted',
      surface_revision: READS[name]!.surface_revision,
      ...(name === 'an agent’s address'
        ? { invocation_id: `inv_${'0'.repeat(26)}`, participant_credential: `sess_pc_${'p'.repeat(43)}` }
        : name.includes('public') || name.includes('inbox')
          ? { link: `https://sess.example/n/${'2'.repeat(22)}` }
          : {}),
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}
const read = async (name: string): Promise<LinkRead> =>
  (await readLink(linkOf(name), { fetch: sess(name).fetch })).data;

describe('what Sess writes', () => {
  it.each<[string, LinkRead['state'], LinkRead['answering'], string | undefined]>([
    ['plain active page', 'active', { accepting: true, shown_to: 'nobody' }, undefined],
    ['sharing only, with the group', 'active', { accepting: true, shown_to: 'group' }, undefined],
    [
      'sharing only, with anyone the sender asks',
      'active',
      { accepting: true, shown_to: 'anyone_sender_asks' },
      undefined,
    ],
    ['single-answer card', 'active', { accepting: true, shown_to: 'nobody' }, undefined],
    [
      'single-answer card, unavailable',
      'active',
      { accepting: false, reason: 'shown_answer_unavailable', shown_to: 'nobody' },
      'ACTION_NOT_ALLOWED',
    ],
    ['group card, standing', 'active', { accepting: true, shown_to: 'nobody' }, undefined],
    [
      'group card, moved on',
      'active',
      { accepting: false, reason: 'shown_group_moved_on', shown_to: 'nobody' },
      'ACTION_NOT_ALLOWED',
    ],
    ['group card, with gaps', 'active', { accepting: true, shown_to: 'nobody' }, undefined],
    [
      'group card, with an unavailable answer',
      'active',
      { accepting: false, reason: 'shown_answer_unavailable', shown_to: 'nobody' },
      'ACTION_NOT_ALLOWED',
    ],
    ['waiting', 'waiting', undefined, 'LINK_NOT_ACTIVE'],
    ['completed, with a result', 'completed', undefined, 'LINK_NOT_ACTIVE'],
    ['completed, with none', 'completed', undefined, 'LINK_NOT_ACTIVE'],
    ['an Ask’s public link', 'active', { accepting: true, shown_to: 'nobody' }, undefined],
    ['an Ask’s public link, closed', 'completed', undefined, 'LINK_NOT_ACTIVE'],
    ['an inbox’s address', 'active', { accepting: true, shown_to: 'nobody' }, undefined],
    ['an agent’s address', 'active', { accepting: true, shown_to: 'nobody' }, undefined],
  ])('%s: %s', async (name, state, answering, refused) => {
    const data = await read(name);
    const { result, ...served } = READS[name]!;
    // A result is a private link's: a group link has none of its own, open or closed.
    const finished =
      state === 'completed' && !name.includes('public')
        ? {
            agent_result: result
              ? { status: 'given', signed: false, trusted: false, result }
              : { status: 'not_available' },
          }
        : {};
    // Everything Sess said, under its own names, and nothing else.
    expect(data).toEqual({ ...served, ...finished });
    expect([data.state, data.answering]).toEqual([state, answering]);
    expect(isStartCard(data)).toBe(name === 'an agent’s address');
    const { fetch, sent } = sess(name);
    const answer = {
      surface_revision: data.surface_revision,
      action_id: data.interaction?.actions[0]?.id ?? 'send',
      data: {},
      grant: newLinkGrant(),
    };
    const given = answerLink(linkOf(name), answer, { fetch, read: data });
    if (refused === undefined) await given;
    else await expect(given).rejects.toMatchObject({ code: refused, outcome: 'not_sent' });
    expect(sent).toHaveLength(refused === undefined ? 1 : 0);
  });

  it('is every read of the record', () => {
    expect(Object.keys(READS)).toHaveLength(16);
  });

  it('says in `help` how to answer exactly where the page takes an answer', async () => {
    for (const name of Object.keys(READS)) {
      const { help, state, answering } = await read(name);
      const takes = state === 'active' && answering?.accepting === true;
      expect(/^While state is active, an answer is sent/.test(help.answer), name).toBe(takes);
      expect(/so do not send one/.test(help.answer), name).toBe(!takes);
      // A page that accepts none now can again: what the link is, and its page, are as they were.
      expect(/Answer it only if it was given to you/.test(help.what), name).toBe(state === 'active');
      expect(/^This link takes no answer now/.test(help.tools), name).toBe(state !== 'active');
    }
  });

  it('has the waiting words of the contract’s own example', () => {
    const contract = JSON.parse(
      readFileSync(new URL('../../contract/openapi.json', import.meta.url), 'utf8'),
    ) as { paths: Record<string, Record<string, never>> };
    const responses = contract.paths['/s/{token}']!['get'] as unknown as {
      responses: Record<
        string,
        { content: Record<string, { examples: Record<string, { value: { help: object } }> }> }
      >;
    };
    const example = responses.responses['200']!.content['application/json']!.examples['waiting']!.value;
    expect(READS['waiting']!['help']).toMatchObject({
      ...example.help,
      guide: 'https://docs.sess.test/answer-a-link/',
    });
  });
});
