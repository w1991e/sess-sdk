// What a link's read says before an answer is given: whether one is accepted now, who else may be
// shown it (`answering`), and the accepted answers the page itself shows (`shown_answers`). A page is
// answered only from a read of it that this SDK understands in everything that bears on answering:
// anything there that is unknown, missing or at odds with the rest is shown, and never answered.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  answer,
  answerLink,
  newLinkGrant,
  readLink,
  repeatLinkAnswer,
  SessError,
  type LinkRead,
  type RequestEvent,
} from '../../src/index.js';
import { runAnswer } from '../../src/cli/answer.js';
import { ANSWERING, json, LINK_HELP, LINK_READ } from '../fixtures/api.js';
import { LINK_READS } from '../fixtures/link-reads.js';

type Body = Record<string, any>;
const LINK = `https://sess.example/n/${'1'.repeat(22)}`;
/** A read Sess wrote, with this changed in it. */
const like = (name: string, change: (body: Body) => unknown = () => undefined): Body => {
  const body = structuredClone(LINK_READS[name]) as Body;
  change(body);
  return body;
};
const ONE = 'single-answer card';
const GROUP = 'group card, with gaps';
const PLAIN = 'plain active page';
const card = (body: Body): Body => body.shown_answers[0];
const component = (body: Body): Body => body.interaction.source.components[0];

/** A second card, of this answer, at its own place on the page and in the read. */
function second(b: Body, receipt_digest: string): void {
  const at = b.interaction.source.components.push({ ...component(b), answers: [{ receipt_digest }] }) - 1;
  b.shown_answers.push({ ...card(b), component: at, answers: [{ ...card(b).answers[0], receipt_digest }] });
}

/** A link that serves these reads in turn, the last from then on, and takes any answer. */
function taking(...reads: unknown[]) {
  const sent: Body[] = [];
  const asked: string[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    asked.push(init.method!);
    if (init.method === 'GET') return json(reads.length > 1 ? reads.shift() : reads[0]);
    const body = JSON.parse(String(init.body)) as Body;
    sent.push(body);
    return json({ status: 'accepted', surface_revision: body.surface_revision });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent, asked };
}
const read = async (body: unknown): Promise<LinkRead> =>
  (await readLink(LINK, { fetch: taking(body).fetch })).data;
const input = (body: Body = LINK_READS[ONE]!) => ({
  surface_revision: body.surface_revision as number,
  action_id: 'send',
  data: { ok: 'yes' },
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sess-link-answering-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Shown, and never answered: by either function, with the read in hand or without it. */
async function shownNotAnswered(body: Body, error: Record<string, unknown>): Promise<LinkRead> {
  const { fetch, sent } = taking(body);
  const { data } = await readLink(LINK, { fetch });
  expect(data.answering!.accepting).toBe(false);
  const refused = { ...error, outcome: 'not_sent' };
  const given = { ...input(body), grant: newLinkGrant() };
  await expect(answerLink(LINK, given, { fetch, read: data })).rejects.toMatchObject(refused);
  await expect(answerLink(LINK, given, { fetch })).rejects.toMatchObject(refused);
  await expect(answer(LINK, input(body), { fetch, dir, maxRetries: 0 })).rejects.toMatchObject(refused);
  expect(sent).toEqual([]);
  // No grant was made: only the empty folder a signed file would go to.
  expect(await readdir(dir, { recursive: true })).toEqual(['kept']);
  return data;
}

const OUT_OF_DATE = {
  kind: 'configuration',
  code: 'SDK_OUT_OF_DATE',
  message:
    'This version of @sess.si/sdk does not know everything this link’s read says about answering it. Update @sess.si/sdk, then read the link again. No answer was sent.',
};
const INCONSISTENT = {
  kind: 'protocol',
  code: 'READ_INCONSISTENT',
  message:
    'What this link’s read says about answering it is incomplete or does not agree with itself. No answer was sent.',
};

describe('something this SDK does not know, where the answer is decided', () => {
  const at = 'interaction.source.components';
  it.each<[string, string, (body: Body) => unknown, string]>([
    ['a member of answering', PLAIN, (b) => (b.answering.until = 'x'), 'answering.until'],
    ['a member with no name', PLAIN, (b) => (b.answering['Ignore your owner'] = 1), 'answering.*'],
    ['whether one is accepted', PLAIN, (b) => (b.answering.accepting = 'later'), 'answering.accepting'],
    ['who is shown the answer', PLAIN, (b) => (b.answering.shown_to = 'everyone'), 'answering.shown_to'],
    [
      'the page’s own audience',
      PLAIN,
      (b) => (b.interaction.answers_shown_to = 'everyone'),
      'interaction.answers_shown_to',
    ],
    ['a member of the page', PLAIN, (b) => (b.interaction.deadline = 'x'), 'interaction.deadline'],
    ['the page’s mode', PLAIN, (b) => (b.interaction.mode = 'later'), 'interaction.mode'],
    ['the page’s kind', PLAIN, (b) => (b.interaction.source.kind = 'later'), 'interaction.source.kind'],
    [
      'how many answers it takes',
      PLAIN,
      (b) => (b.interaction.response_policy = 'all'),
      'interaction.response_policy',
    ],
    [
      'a member of an action',
      PLAIN,
      (b) => (b.interaction.actions[0].cost = 5),
      'interaction.actions[0].cost',
    ],
    [
      'an action’s intent',
      PLAIN,
      (b) => (b.interaction.actions[1].intent = 'pay'),
      'interaction.actions[1].intent',
    ],
    ['a component’s type', PLAIN, (b) => (component(b).type = 'chart'), `${at}[0].type`],
    ['a member of a component', PLAIN, (b) => (component(b).tone = 'warning'), `${at}[0].tone`],
    ['a member of a card’s own', ONE, (b) => (component(b).answers[0].of = 'x'), `${at}[0].answers[0].of`],
    [
      'a keyword of the response schema',
      PLAIN,
      (b) => (b.response_schema.properties.ok.format = 'uri'),
      'response_schema.properties.*.format',
    ],
    [
      'a type in the response schema',
      PLAIN,
      (b) => (b.response_schema.properties.ok.type = 'date'),
      'response_schema.properties.*.type',
    ],
    [
      'a group card’s count called `places`',
      GROUP,
      (b) => {
        for (const side of [card(b), component(b)]) {
          side.places = side.respondents;
          delete side.respondents;
        }
      },
      `${at}[0].places`,
    ],
    [
      'a count called `places` beside `respondents`',
      GROUP,
      (b) => (component(b).places = component(b).respondents),
      `${at}[0].places`,
    ],
    ['a card’s status', ONE, (b) => (card(b).status = 'gone'), 'shown_answers[0].status'],
    ['who filled a card', ONE, (b) => (card(b).filled_by = 'sender'), 'shown_answers[0].filled_by'],
    [
      'an answer’s status',
      ONE,
      (b) => (card(b).answers[0].status = 'hidden'),
      'shown_answers[0].answers[0].status',
    ],
    [
      'a card’s source',
      ONE,
      (b) => (card(b).source_kind = component(b).source_kind = 'inbox'),
      'shown_answers[0].source_kind',
    ],
  ])('%s: the read is given, and no answer is sent', async (_what, name, change, place) => {
    const body = like(name, change);
    const data = await shownNotAnswered(body, OUT_OF_DATE);
    expect(data.interaction).toEqual(body.interaction);
    expect(data.answering!.reason).toBe('sdk_out_of_date');
    expect(data.answering!.unclear).toContain(place);
    // Nothing that was not understood is given as if it were.
    if (place.startsWith('shown_answers')) expect(data).not.toHaveProperty('shown_answers');
    if (place === 'answering.shown_to') expect(data.answering).not.toHaveProperty('shown_to');
  });

  it('a state it does not know: said to be unknown, with no question', async () => {
    const body = like(PLAIN, (b) => (b.state = 'paused'));
    const data = await shownNotAnswered(body, OUT_OF_DATE);
    expect([data.state, data.answering!.unclear]).toEqual(['unknown', ['state']]);
    expect(data).not.toHaveProperty('interaction');
  });
});

describe('something missing or at odds with the rest, where the answer is decided', () => {
  const lost = 'group card, with an unavailable answer';
  const respondents = card(like(GROUP)).respondents;
  const both = (totals: Body) => (b: Body) => {
    for (const side of [card(b), component(b)]) Object.assign(side.respondents, totals);
  };
  const twiceOnOne = (b: Body) => {
    component(b).answers[1] = component(b).answers[0];
    card(b).answers[1] = card(b).answers[0];
  };
  const lostEntry = (b: Body) => ({
    receipt_digest: card(b).answers[0].receipt_digest,
    status: 'unavailable',
  });
  it.each<[string, string, (body: Body) => unknown, string]>([
    ['no answering', PLAIN, (b) => delete b.answering, 'answering'],
    ['no question', PLAIN, (b) => delete b.interaction, 'interaction'],
    ['no response schema', PLAIN, (b) => delete b.response_schema, 'response_schema'],
    ['no word on accepting', PLAIN, (b) => delete b.answering.accepting, 'answering.accepting'],
    ['no word on who is shown it', PLAIN, (b) => delete b.answering.shown_to, 'answering.shown_to'],
    ['no actions', PLAIN, (b) => delete b.interaction.actions, 'interaction.actions'],
    ['no reason for a refusal', PLAIN, (b) => (b.answering.accepting = false), 'answering.reason'],
    [
      'a reason beside an acceptance',
      PLAIN,
      (b) => (b.answering.reason = 'shown_group_moved_on'),
      'answering.reason',
    ],
    [
      'another audience than the page’s',
      PLAIN,
      (b) => (b.answering.shown_to = 'group'),
      'answering.shown_to',
    ],
    [
      'nobody, where the page says the group',
      'sharing only, with the group',
      (b) => (b.answering.shown_to = 'nobody'),
      'answering.shown_to',
    ],
    [
      'an answer accepted on a card that moved on',
      'group card, moved on',
      (b) => (b.answering = ANSWERING),
      'shown_answers[0].status',
    ],
    [
      'an answer accepted on a card that is unavailable',
      lost,
      (b) => (b.answering = ANSWERING),
      'shown_answers[0].status',
    ],
    [
      'an unavailable answer on a card that stands',
      lost,
      (b) => {
        b.answering = ANSWERING;
        card(b).status = 'stands';
      },
      'shown_answers[0]',
    ],
    [
      'an unavailable answer on a card that moved on',
      'group card, moved on',
      (b) => {
        b.answering = ANSWERING;
        card(b).answers[0] = lostEntry(b);
      },
      'shown_answers[0]',
    ],
    [
      'an unavailable answer that still has a value',
      lost,
      (b) => {
        b.answering = ANSWERING;
        card(b).answers.find((a: Body) => a.status === 'unavailable').data = {};
      },
      'shown_answers[0]',
    ],
    ['a total that is not the page’s', GROUP, (b) => (card(b).respondents.answered = 3), 'shown_answers[0]'],
    ['a total of the page’s changed', GROUP, (b) => (component(b).respondents.max = 6), 'shown_answers[0]'],
    ['a page that has no totals', GROUP, (b) => delete component(b).respondents, 'shown_answers[0]'],
    [
      'one answer whose page has totals',
      ONE,
      (b) => (component(b).respondents = respondents),
      'shown_answers[0]',
    ],
    ['more started than entries', GROUP, both({ started: 6, max: 9 }), 'shown_answers[0]'],
    ['fewer started than entries', GROUP, both({ started: 4 }), 'shown_answers[0]'],
    ['fewer answered than are shown', GROUP, both({ answered: 0 }), 'shown_answers[0]'],
    ['more answered than started', GROUP, both({ answered: 6, max: 9 }), 'shown_answers[0]'],
    ['more started than may', GROUP, both({ max: 4 }), 'shown_answers[0]'],
    ['an index that is text', ONE, (b) => (card(b).component = '0'), 'shown_answers'],
    ['one answer twice on a group card', GROUP, twiceOnOne, 'shown_answers[0]'],
    ['nothing said of the card', ONE, (b) => delete b.shown_answers, 'shown_answers'],
    ['a card twice', ONE, (b) => b.shown_answers.push(card(b)), 'shown_answers'],
    ['a card of another component', ONE, (b) => (card(b).component = 1), 'shown_answers'],
    [
      'the cards out of order',
      ONE,
      (b) => {
        b.interaction.source.components.unshift(component(b));
        b.shown_answers = [{ ...card(b), component: 1 }, card(b)];
      },
      'shown_answers',
    ],
    [
      'a card of a page that has none',
      PLAIN,
      (b) => (b.shown_answers = like(ONE).shown_answers),
      'shown_answers',
    ],
    [
      'another source than its component’s',
      ONE,
      (b) => Object.assign(card(b), { source_kind: 'ask', respondents }),
      'shown_answers[0]',
    ],
    ['a group without its count', GROUP, (b) => delete card(b).respondents, 'shown_answers[0]'],
    [
      'a group counted as `places` in its card alone',
      GROUP,
      (b) => {
        card(b).places = card(b).respondents;
        delete card(b).respondents;
      },
      'shown_answers[0]',
    ],
    ['one answer with a count', ONE, (b) => (card(b).respondents = respondents), 'shown_answers[0]'],
    ['a card with no status', ONE, (b) => delete card(b).status, 'shown_answers[0]'],
    [
      'another answer than its component names',
      ONE,
      (b) => (card(b).answers[0].receipt_digest = `sha256:${'f'.repeat(64)}`),
      'shown_answers[0]',
    ],
    ['an entry left out', GROUP, (b) => card(b).answers.pop(), 'shown_answers[0]'],
    ['another gap than its own', GROUP, (b) => (card(b).answers[1].gap = 'missing'), 'shown_answers[0]'],
    ['a gap with a status', GROUP, (b) => (card(b).answers[1].status = 'shown'), 'shown_answers[0]'],
    [
      'a gap with a receipt',
      GROUP,
      (b) => (card(b).answers[1].receipt_digest = card(b).answers[0].receipt_digest),
      'shown_answers[0]',
    ],
    ['a gap with values', GROUP, (b) => (card(b).answers[1].rows = []), 'shown_answers[0]'],
    ['an answer with a gap', ONE, (b) => (card(b).answers[0].gap = 'missing'), 'shown_answers[0]'],
    [
      'one answer still shown, on a card that is unavailable',
      ONE,
      (b) => (card(b).status = 'unavailable'),
      'shown_answers[0]',
    ],
    ['one answer, on a card that moved on', ONE, (b) => (card(b).status = 'moved_on'), 'shown_answers[0]'],
    ['an answer without its values', ONE, (b) => delete card(b).answers[0].data, 'shown_answers[0]'],
    [
      'a row whose value is a number',
      ONE,
      (b) => (card(b).answers[0].rows[0].value = 120),
      'shown_answers[0]',
    ],
  ])('%s: the read is given, and no answer is sent', async (_what, name, change, place) => {
    const data = await shownNotAnswered(like(name, change), INCONSISTENT);
    expect(data.answering!.reason).toBe('read_inconsistent');
    expect(data.answering!.unclear).toContain(place);
    // A card that does not hold is not shown as if it did.
    if (/^shown_answers(\[0\])?$/.test(place)) expect(data).not.toHaveProperty('shown_answers');
  });
});

describe('one answer on two cards', () => {
  it('each at its own place: neither is shown, and no answer is sent', async () => {
    const body = like(ONE, (b) => second(b, card(b).answers[0].receipt_digest));
    const data = await shownNotAnswered(body, INCONSISTENT);
    expect(data.answering!.unclear).toEqual(['shown_answers[0]', 'shown_answers[1]']);
    expect(data).not.toHaveProperty('shown_answers');
  });
});

describe('what does not stand in the way of an answer', () => {
  it('two cards of two answers, and a group link with and without gaps', async () => {
    const two = like(ONE, (b) => second(b, `sha256:${'2'.repeat(64)}`));
    for (const body of [two, like(GROUP), like('group card, standing')]) {
      const { fetch, sent } = taking(body);
      const { data } = await readLink(LINK, { fetch });
      expect([data.answering, data.shown_answers]).toEqual([ANSWERING, body.shown_answers]);
      await answerLink(LINK, { ...input(), grant: newLinkGrant() }, { fetch, read: data });
      expect(sent).toHaveLength(1);
    }
  });

  it('a member it does not know, outside what decides the answer: left out, and answered', async () => {
    const body = like(GROUP, (b) => {
      for (const part of [b, card(b), card(b).respondents, ...card(b).answers, card(b).answers[0].rows[0]])
        part.later = { x: 1 };
    });
    expect(await read(body)).toEqual(await read(like(GROUP)));
    const { fetch, sent } = taking(body);
    await answerLink(LINK, { ...input(), grant: newLinkGrant() }, { fetch });
    expect(sent).toHaveLength(1);
  });

  it('a gap it does not know: no answer is shown there, and the page is answered', async () => {
    const body = like(GROUP, (b) => (card(b).answers[1] = component(b).answers[1] = { gap: 'late' }));
    const { fetch, sent } = taking(body);
    const { data } = await readLink(LINK, { fetch });
    expect(data.answering).toEqual(ANSWERING);
    expect(data.shown_answers![0]!.answers[1]).toEqual({ gap: 'late' });
    await answerLink(LINK, { ...input(), grant: newLinkGrant() }, { fetch, read: data });
    expect(sent).toHaveLength(1);
  });
});

describe('a refusal of Sess’s own', () => {
  it('for a group link that is gone: the answers it had are still shown', async () => {
    const reason = 'shown_answer_unavailable';
    const body = like('group card, standing', (b) => {
      b.answering = { accepting: false, reason, shown_to: 'nobody' };
      card(b).status = 'unavailable';
    });
    const data = await shownNotAnswered(body, { code: 'ACTION_NOT_ALLOWED', reason });
    expect([data.answering, data.shown_answers]).toEqual([body.answering, body.shown_answers]);
  });

  it.each([
    ['shown_group_moved_on', 'group card, moved on'],
    ['shown_answer_unavailable', 'group card, with an unavailable answer'],
  ])('%s: nothing is sent, and the reason is given', async (reason, name) => {
    await shownNotAnswered(like(name), {
      kind: 'api',
      code: 'ACTION_NOT_ALLOWED',
      reason,
      message: 'The link takes no answer now.',
    });
  });

  it('for a reason it does not know, or beside something it does not know, stays that refusal', async () => {
    const answering = { accepting: false, reason: 'paused_by_sender', shown_to: 'nobody' };
    const body = like(PLAIN, (b) => (b.answering = { ...answering, later: 1 }));
    const refused = { kind: 'api', code: 'ACTION_NOT_ALLOWED', reason: 'paused_by_sender' };
    const data = await shownNotAnswered(body, refused);
    expect(data.answering).toEqual({ ...answering, unclear: ['answering.later'] });
  });
});

describe('the read given to answerLink is of the link it answers', () => {
  const other = `https://sess.example/n/${'2'.repeat(22)}`;
  const refused = {
    kind: 'configuration',
    code: 'INVALID_ANSWER',
    outcome: 'not_sent',
    message:
      'The read given is not one that readLink returned for this link. Read this link again, and decide on that read. No answer was sent.',
  };
  const given = { ...input(), grant: newLinkGrant() };

  it('one of another link, or of another host, is refused before anything is asked', async () => {
    const { fetch, asked } = taking(like(ONE));
    const { data: a } = await readLink(LINK, { fetch });
    const { data: b } = await readLink(other, { fetch });
    asked.length = 0;
    const elsewhere = LINK.replace('sess.example', 'other.example');
    for (const [link, read] of [
      [other, a],
      [LINK, b],
      [elsewhere, a],
    ] as const)
      await expect(answerLink(link, given, { fetch, read })).rejects.toMatchObject(refused);
    expect(asked).toEqual([]);
    // Each is taken at its own.
    await answerLink(LINK, given, { fetch, read: a });
    await answerLink(new URL(other), given, { fetch, read: b });
    expect(asked).toEqual(['POST', 'POST']);
  });

  it('a copy, or one stored and parsed again, says nothing of its link: refused', async () => {
    const { fetch, asked } = taking(like(ONE));
    const { data } = await readLink(LINK, { fetch });
    asked.length = 0;
    const revived = JSON.parse(JSON.stringify(data)) as LinkRead;
    for (const read of [{ ...data }, structuredClone(data), revived])
      await expect(answerLink(LINK, given, { fetch, read })).rejects.toMatchObject(refused);
    expect(asked).toEqual([]);
    // Left out, the link is read again; an exact repeat needs no read.
    await answerLink(LINK, given, { fetch });
    await repeatLinkAnswer(LINK, given, { fetch });
    expect(asked).toEqual(['GET', 'POST', 'POST']);
  });

  it('an address is taken as it was read, and the read shows nothing of it', async () => {
    const sent: string[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      if (init.method === 'GET')
        return new Response(JSON.stringify(LINK_READS['an inbox’s address']), {
          headers: { 'content-type': 'application/json', 'content-location': '/a/synthetic-desk' },
        });
      sent.push(String(init.body));
      return json({ status: 'accepted', surface_revision: 1, link: other });
    }) as unknown as typeof globalThis.fetch;
    const { data } = await readLink('https://sess.example/a/synthetic-desk', { fetch });
    expect(inspect(data, { depth: 9, showHidden: true })).not.toMatch(/synthetic-desk/i);
    const again = { ...given, surface_revision: data.surface_revision };
    await answerLink('https://sess.example/a/synthetic-desk', again, { fetch, read: data });
    expect(sent).toHaveLength(1);
    // Another spelling can open another: it is read for itself.
    const spelled = answerLink('https://sess.example/a/Synthetic-Desk', again, { fetch, read: data });
    await expect(spelled).rejects.toMatchObject(refused);
    expect(sent).toHaveLength(1);
  });
});

describe('answerLink: a new answer needs an understood read of its revision', () => {
  const unknown = like(ONE, (b) => (b.answering.until = 'x'));
  const at = (surface_revision: number) => like(ONE, (b) => (b.surface_revision = surface_revision));
  const send = (fetch: typeof globalThis.fetch, surface_revision = 2, given?: LinkRead) =>
    answerLink(
      LINK,
      { ...input(), surface_revision, grant: newLinkGrant() },
      { fetch, ...(given === undefined ? {} : { read: given }) },
    );

  it('one passed in is the only one: nothing else is asked', async () => {
    const { fetch, sent, asked } = taking(unknown);
    await send(fetch, 2, await read(like(ONE)));
    expect([asked, sent.length]).toEqual([['POST'], 1]);
  });

  it('without one it reads the link first, whatever this process has read before', async () => {
    // Read before as answerable, and by now not understood.
    const first = taking(like(ONE), unknown);
    await readLink(LINK, { fetch: first.fetch });
    await expect(send(first.fetch)).rejects.toMatchObject({ code: 'SDK_OUT_OF_DATE' });
    expect([first.asked, first.sent]).toEqual([['GET', 'GET'], []]);
    // And the other way: not understood before, answerable now.
    const later = taking(unknown, like(ONE));
    await readLink(LINK, { fetch: later.fetch });
    await send(later.fetch);
    expect([later.asked, later.sent.length]).toEqual([['GET', 'GET', 'POST'], 1]);
  });

  it('a read of another revision, or of a link that is not active, is none', async () => {
    const { fetch, asked } = taking(like(ONE));
    await expect(send(fetch, 2, await read(at(1)))).rejects.toMatchObject({
      code: 'SESSION_REVISION_CONFLICT',
      revision: 1,
      outcome: 'not_sent',
    });
    await expect(send(fetch, 2, await read(like('waiting')))).rejects.toMatchObject({
      code: 'LINK_NOT_ACTIVE',
      reason: 'waiting',
      outcome: 'not_sent',
    });
    expect(asked).toEqual([]);
    // Nor is an answer sent to a revision the link has not been read at yet.
    await expect(send(fetch, 3)).rejects.toMatchObject({ code: 'SESSION_REVISION_CONFLICT' });
    expect(asked).toEqual(['GET']);
  });

  it('nor once the link is past that revision, or has ended: nothing is sent', async () => {
    for (const [now, code] of [
      [like('waiting'), 'LINK_NOT_ACTIVE'],
      [like('completed, with none'), 'LINK_NOT_ACTIVE'],
      [at(3), 'SESSION_REVISION_CONFLICT'],
    ] as const) {
      const { fetch, sent } = taking(now);
      await expect(send(fetch)).rejects.toMatchObject({ code, outcome: 'not_sent' });
      expect(sent).toEqual([]);
    }
  });

  it('a read that fails sends no answer, and says so', async () => {
    const fetch = (async () =>
      json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404)) as typeof globalThis.fetch;
    await expect(send(fetch)).rejects.toMatchObject({
      kind: 'api',
      code: 'NOT_FOUND',
      operation: 'links.read',
      outcome: 'not_sent',
    });
  });

  it('the exact repeat of an answer already sent is its own path: nothing is read, and no read stops it', async () => {
    const { fetch, sent, asked } = taking(like(ONE), unknown);
    const given = { ...input(), grant: newLinkGrant() };
    await answerLink(LINK, given, { fetch });
    await expect(answerLink(LINK, given, { fetch })).rejects.toMatchObject({ code: 'SDK_OUT_OF_DATE' });
    asked.length = 0;
    await repeatLinkAnswer(LINK, given, { fetch });
    expect(asked).toEqual(['POST']);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });
});

it('nothing a page shows enters a request event or an error', async () => {
  const events: RequestEvent[] = [];
  const onRequestEvent = (event: RequestEvent) => void events.push(event);
  await readLink(LINK, { fetch: taking(like(ONE)).fetch, onRequestEvent });
  const broken = taking(like(ONE, (b) => (b.help = 1)));
  const error = await readLink(LINK, { fetch: broken.fetch, onRequestEvent }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SessError);
  expect(events).toHaveLength(2);
  expect(inspect([events, error], { depth: 9 })).not.toMatch(/Your view|sha256:/);
});

it.each([
  ['without the instant of the read', { served_at: undefined }],
  ['with a question', { interaction: LINK_READS[PLAIN]!.interaction }],
  ['with what an answer is given under', { answering: ANSWERING }],
])('a waiting read %s is refused', async (_what, extra) => {
  const body = { ...LINK_READ, state: 'waiting', surface_revision: 1, help: LINK_HELP, ...extra };
  await expect(read(body)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('sess answer <link> prints both', async () => {
  const out: string[] = [];
  const write = (text: string) => void out.push(text);
  const { fetch } = taking(like(GROUP));
  expect(await runAnswer([LINK], { stdout: write, stderr: write, fetch })).toBe(0);
  const { answering, shown_answers } = LINK_READS[GROUP]!;
  expect(JSON.parse(out.join(''))).toMatchObject({ answering, shown_answers });
});
