import { describe, expect, it } from 'vitest';
import { Sess, SessError, STATUS_NOT_SERVED } from '../../src/index.js';
import {
  createFakeRuntime,
  FAKE_ASK_ID,
  FAKE_SESSION_ID,
  type FakeRuntime,
} from '../fixtures/fake-runtime.mjs';
import { API_KEY } from '../fixtures/api.js';

/** Status checks: progress without an answer, from the status route alone. */

const question = {
  question: 'Which day suits you?',
  fields: [{ name: 'day', label: 'Day', type: 'choice', options: ['Monday', 'Tuesday'] }],
} as const;
const followUp = {
  mode: 'interactive',
  title: 'Morning or afternoon?',
  source: {
    kind: 'sess_surface',
    components: [{ type: 'field', name: 'time', label: 'Time', required: true, schema: { type: 'string' } }],
  },
  actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
};
const PRIVATE = /Monday|Tuesday|Morning|human\.example|evt_|"receipt"|"responses"|"data"/;
const RUN = 'inv_00000000000000000000000001';
const PARTICIPANT = `sess_pc_${'C'.repeat(43)}`;
const TRIAL_KEY = `sess_mg_${'T'.repeat(43)}`;

function client(runtime: Pick<FakeRuntime, 'fetch'>, maxRetries = 0) {
  return new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries });
}
const caught = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error('resolved');
    },
    (error: unknown) => error as SessError,
  );
/** Everything sent since `mark`. */
const since = (runtime: FakeRuntime, mark: number) =>
  runtime.requests.slice(mark).map((r) => `${r.method} ${r.path}`);

/** One reply for every request, with each path recorded. */
function answering(status: number, body: unknown) {
  const paths: string[] = [];
  const headers: string[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    paths.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
    headers.push(new Headers(init?.headers).get('authorization') ?? '');
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  return { paths, headers, sess: new Sess({ apiKey: API_KEY, fetch, maxRetries: 0 }) };
}
const refusal = (code: string) => ({ error: { code, message: 'synthetic', request_id: 'req_1' } });

const ROUTES = {
  ask: {
    path: `GET /v1/asks/${FAKE_ASK_ID}/status`,
    check: (sess: Sess) => sess.asks.retrieveStatus(FAKE_ASK_ID),
  },
  session: {
    path: `GET /v1/sessions/${FAKE_SESSION_ID}/status`,
    check: (sess: Sess) => sess.sessions.retrieveStatus(FAKE_SESSION_ID),
  },
  run: {
    path: `GET /v1/invocations/${RUN}/status`,
    check: (sess: Sess) => sess.invocations.retrieveStatus(RUN, PARTICIPANT),
  },
  inbox: {
    path: 'GET /v1/inboxes/team-lunch/status',
    check: (sess: Sess) => sess.inbox.retrieveStatus('team-lunch'),
  },
  trialSession: {
    path: `GET /v1/trial/sessions/${FAKE_SESSION_ID}/status`,
    check: (sess: Sess) => sess.trials.retrieveSessionStatus(FAKE_SESSION_ID, TRIAL_KEY),
  },
  trialAsk: {
    path: `GET /v1/trial/asks/${FAKE_ASK_ID}/status`,
    check: (sess: Sess) => sess.trials.retrieveAskStatus(FAKE_ASK_ID, TRIAL_KEY),
  },
} as const;
const INBOX = `tgt_${'0'.repeat(25)}1`;

describe('a status check calls its own route and no other', () => {
  it.each(Object.entries(ROUTES))('%s: one request, whatever the answer', async (_, route) => {
    for (const [status, code] of [
      [400, 'INVALID_SCHEMA'],
      [401, 'UNAUTHORIZED'],
      [404, 'NOT_FOUND'],
      [404, 'SESSION_NOT_FOUND'],
      [409, 'EVIDENCE_RESTRICTED'],
      [410, 'EVIDENCE_DELETED'],
      [429, 'RATE_LIMITED'],
      [500, 'INTERNAL'],
      [503, 'SERVICE_UNAVAILABLE'],
    ] as const) {
      const server = answering(status, refusal(code));
      const error = await caught(route.check(server.sess));
      expect(error, code).toBeInstanceOf(SessError);
      expect(error.status, code).toBe(status);
      expect(server.paths, code).toEqual([route.path]);
    }
    // A body that is not the contract's.
    const odd = answering(200, { id: 'other' });
    expect(await caught(route.check(odd.sess))).toMatchObject({ kind: 'protocol' });
    expect(odd.paths).toEqual([route.path]);
  });

  it('a server that does not offer it says so, and nothing else is read', async () => {
    const session = answering(404, refusal('NOT_FOUND'));
    expect(await caught(ROUTES.session.check(session.sess))).toMatchObject({
      kind: 'api',
      code: STATUS_NOT_SERVED,
      status: 404,
      message: 'This Sess server does not offer status checks. Nothing else was read.',
      requestId: 'req_1',
      operation: 'sessions.retrieveStatus',
    });
    expect(session.paths).toEqual([ROUTES.session.path]);

    // Without the route, a participant credential is refused as if it were an API key.
    const run = answering(401, refusal('UNAUTHORIZED'));
    expect(await caught(ROUTES.run.check(run.sess))).toMatchObject({ code: STATUS_NOT_SERVED, status: 401 });
    expect(run.paths).toEqual([ROUTES.run.path]);

    // An Ask's unknown route and unknown ID get the same answer, so both are named.
    const ask = answering(404, refusal('NOT_FOUND'));
    expect(await caught(ROUTES.ask.check(ask.sess))).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
      message:
        'Either your workspace has no Ask with this ID, or this Sess server does not offer status checks. Nothing else was read.',
    });
    expect(ask.paths).toEqual([ROUTES.ask.path]);

    // So does an inbox's.
    const inbox = answering(404, refusal('NOT_FOUND'));
    expect(await caught(ROUTES.inbox.check(inbox.sess))).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
      message:
        'Either your workspace has no inbox with this ID or name, or this Sess server does not offer status checks. Nothing else was read.',
    });
    expect(inbox.paths).toEqual([ROUTES.inbox.path]);

    // And a trial's: an older server answers every trial path it does not have with this 404.
    for (const [route, thing] of [
      [ROUTES.trialSession, 'a Session'],
      [ROUTES.trialAsk, 'an Ask'],
    ] as const) {
      const trial = answering(404, refusal('NOT_FOUND'));
      expect(await caught(route.check(trial.sess))).toMatchObject({
        code: 'NOT_FOUND',
        message: `Either this trial key cannot read ${thing} with this ID, or this Sess server does not offer status checks. Nothing else was read.`,
      });
      expect(trial.paths).toEqual([route.path]);
    }
  });

  it('a trial’s checks give the same as an owner’s, with the trial’s key alone', async () => {
    const standing = { revision: 2, answered_revision: 1, link_state: 'live' };
    const session = { id: FAKE_SESSION_ID, status: 'active', ...standing };
    const one = answering(200, { ...session, responses: [{ data: { day: 'Monday' } }], trial: {} });
    expect((await ROUTES.trialSession.check(one.sess)).data).toEqual(session);
    const ask = {
      id: FAKE_ASK_ID,
      status: 'open',
      closed_by: null,
      closed_at: null,
      max: 2,
      action_expires_at: '2026-12-31T12:00:00.000Z',
      auto_complete: false,
      counts: {
        started: 1,
        answered: 1,
        completed: 0,
        refused: { full: 0, closed: 0, deadline: 0, minimum_time: 0, burst: 0, paused: 0, network: 0 },
      },
      sessions: [{ session_id: FAKE_SESSION_ID, status: 'active', ...standing }],
    };
    const group = answering(200, ask);
    expect((await ROUTES.trialAsk.check(group.sess)).data).toMatchObject(ask);
    for (const server of [one, group]) expect(server.headers).toEqual([`Bearer ${TRIAL_KEY}`]);

    // Another kind of credential is never sent there.
    const none = answering(200, {});
    for (const key of [API_KEY, PARTICIPANT, '', undefined as never]) {
      for (const check of [
        none.sess.trials.retrieveSessionStatus(FAKE_SESSION_ID, key),
        none.sess.trials.retrieveAskStatus(FAKE_ASK_ID, key),
      ])
        expect(await caught(check)).toMatchObject({ kind: 'configuration', outcome: 'not_sent' });
    }
    expect(none.paths).toEqual([]);
  });

  it('an inbox says whether an answer waits, active, paused or retired, and nothing else', async () => {
    for (const status of ['active', 'paused', 'retired'])
      for (const answers_waiting of [true, false]) {
        const good = { id: INBOX, status, answers_waiting };
        const server = answering(200, { ...good, submissions: [{ data: { day: 'Monday' } }] });
        expect(await ROUTES.inbox.check(server.sess)).toEqual(good);
        expect(await server.sess.inbox.retrieveStatus(INBOX)).toEqual(good);
      }
    const other = answering(200, { id: `tgt_${'0'.repeat(25)}2`, status: 'active', answers_waiting: true });
    expect(await caught(other.sess.inbox.retrieveStatus(INBOX))).toMatchObject({ kind: 'protocol' });
    for (const change of [{ status: 'closed' }, { answers_waiting: 1 }, { answers_waiting: undefined }])
      expect(
        await caught(
          ROUTES.inbox.check(
            answering(200, { id: INBOX, status: 'active', answers_waiting: true, ...change }).sess,
          ),
        ),
      ).toMatchObject({ kind: 'protocol' });
    const none = answering(200, {});
    expect(await caught(none.sess.inbox.retrieveStatus('a/b'))).toMatchObject({ outcome: 'not_sent' });
    expect(none.paths).toEqual([]);
  });

  it('an unknown Session, an unknown run and a refused API key keep Sess’s own codes', async () => {
    const session = answering(404, refusal('SESSION_NOT_FOUND'));
    expect(await caught(ROUTES.session.check(session.sess))).toMatchObject({ code: 'SESSION_NOT_FOUND' });
    const run = answering(404, refusal('NOT_FOUND'));
    expect(await caught(ROUTES.run.check(run.sess))).toMatchObject({ code: 'NOT_FOUND' });
    const key = answering(401, refusal('UNAUTHORIZED'));
    expect(await caught(ROUTES.session.check(key.sess))).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('a run’s check sends the participant credential, never the API key', async () => {
    const server = answering(200, { id: RUN, status: 'dispatched', has_result: false });
    const { data } = await ROUTES.run.check(server.sess);
    expect(data).toEqual({ id: RUN, status: 'dispatched', has_result: false });
    expect(server.headers).toEqual([`Bearer ${PARTICIPANT}`]);
    for (const [run, credential] of [
      ['inv_x', PARTICIPANT],
      [RUN, API_KEY],
    ] as const)
      expect(await caught(server.sess.invocations.retrieveStatus(run, credential))).toMatchObject({
        kind: 'configuration',
        outcome: 'not_sent',
      });
    expect(server.paths).toHaveLength(1);
  });

  it('a run started at an agent’s address says where its exchange stands, never its link', async () => {
    const run = (exchange: object) =>
      answering(200, { id: RUN, status: 'dispatched', has_result: false, exchange });
    const check = async (exchange: object) => (await ROUTES.run.check(run(exchange).sess)).data;
    for (const state of ['pending', 'finished', 'failed', 'cancelled', 'expired', 'revoked'])
      expect((await check({ state })).exchange).toEqual({ state });
    // Ready, then the same once answered, then a follow-up.
    for (const surface_revision of [1, 1, 2])
      expect(
        await check({ state: 'ready', surface_revision, link: 'https://human.example/n/secret' }),
      ).toEqual({
        id: RUN,
        status: 'dispatched',
        has_result: false,
        exchange: { state: 'ready', surface_revision },
      });
    for (const exchange of [
      {},
      { state: 'answered' },
      { state: 'ready' },
      { state: 'ready', surface_revision: 0 },
      { state: 'pending', surface_revision: 1 },
      null,
    ])
      expect(
        await caught(ROUTES.run.check(run(exchange as object).sess)),
        JSON.stringify(exchange),
      ).toMatchObject({
        kind: 'protocol',
      });
  });

  it('refuses a body that contradicts itself, and passes on only the contract’s members', async () => {
    const good = {
      id: FAKE_SESSION_ID,
      status: 'active',
      revision: 2,
      answered_revision: 1,
      link_state: 'live',
    };
    const extra = answering(200, { ...good, responses: [{ data: { day: 'Monday' } }] });
    expect((await ROUTES.session.check(extra.sess)).data).toEqual(good);
    for (const change of [
      { answered_revision: 3 },
      { answered_revision: 2 },
      { status: 'responded' },
      { status: 'purged' },
      { link_state: 'open' },
      { revision: 0 },
      { answered_revision: undefined },
      { id: 'ses_00000000000000000000000009' },
    ])
      expect(
        await caught(ROUTES.session.check(answering(200, { ...good, ...change }).sess)),
        JSON.stringify(change),
      ).toMatchObject({ kind: 'protocol' });
  });
});

describe('progress on the ask handles', () => {
  it('one person: waiting, answered, a newer request unanswered, and finished with a result', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    const mark = runtime.requests.length;
    expect(await handle.progress()).toEqual({
      status: 'active',
      revision: 1,
      answeredRevision: null,
      currentAnswered: false,
      linkState: 'live',
    });
    runtime.answer({ day: 'Monday' });
    expect(await handle.progress()).toMatchObject({ status: 'responded', currentAnswered: true });
    runtime.publish(followUp);
    expect(await handle.progress()).toMatchObject({
      status: 'active',
      revision: 2,
      answeredRevision: 1,
      currentAnswered: false,
    });
    runtime.answer({ time: 'Morning' });
    runtime.completeNow({ title: 'Booked for Monday' });
    const { progress } = handle;
    const done = await progress();
    expect(done).toMatchObject({ status: 'completed', answeredRevision: 2, currentAnswered: true });
    expect(Object.isFrozen(done)).toBe(true);
    expect(JSON.stringify(done)).not.toMatch(PRIVATE);
    expect(new Set(since(runtime, mark))).toEqual(new Set([ROUTES.session.path]));
    expect(runtime.counts).toMatchObject({ retrieve: 0, surface: 0, keys: 0, sessionStatus: 4 });
  });

  it('many people: a full Ask with someone still answering is not finished', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask({ ...question, respondents: { max: 2 } });
    const first = runtime.start()!;
    const second = runtime.start()!;
    runtime.answerRespondent(first, { day: 'Tuesday' });
    const mark = runtime.requests.length;
    const progress = await handle.progress();
    expect(progress).toMatchObject({
      status: 'closed',
      closedBy: 'max',
      counts: { started: 2, answered: 1, completed: 1 },
      notListed: 0,
    });
    expect(progress.respondents).toEqual([
      {
        sessionId: first,
        status: 'completed',
        revision: 1,
        answeredRevision: 1,
        currentAnswered: true,
        linkState: 'live',
      },
      {
        sessionId: second,
        status: 'active',
        revision: 1,
        answeredRevision: null,
        currentAnswered: false,
        linkState: 'live',
      },
    ]);
    expect(Object.isFrozen(progress) && Object.isFrozen(progress.respondents[0])).toBe(true);
    expect(JSON.stringify(progress)).not.toMatch(PRIVATE);
    expect(since(runtime, mark)).toEqual([ROUTES.ask.path]);
    expect(runtime.counts).toMatchObject({ askRead: 0, respondentRetrieve: 0, surface: 0 });
  });

  it('a follow-up: the count stays the same, and only the respondent says the newer request is unanswered', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask({ ...question, respondents: { max: 3, auto_complete: false } });
    const id = runtime.start()!;
    runtime.answerRespondent(id, { day: 'Monday' });
    const before = await handle.progress();
    runtime.publishRespondent(id, followUp);
    const waiting = await handle.progress();
    runtime.answerRespondent(id, { time: 'Morning' });
    const after = await handle.progress();
    expect([before, waiting, after].map((p) => p.counts.answered)).toEqual([1, 1, 1]);
    expect(
      [before, waiting, after].map(({ respondents: [r] }) => [
        r!.revision,
        r!.answeredRevision,
        r!.currentAnswered,
      ]),
    ).toEqual([
      [1, 1, true],
      [2, 1, false],
      [2, 2, true],
    ]);
  });

  it('a purged respondent is neither answered nor unanswered; a restricted one is counted, not listed', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask({ ...question, respondents: { max: 5 } });
    const [purged, restricted] = [runtime.start()!, runtime.start()!];
    for (const id of [purged, restricted]) runtime.answerRespondent(id, { day: 'Monday' });
    runtime.purge(purged);
    runtime.restrict(restricted);
    const progress = await handle.progress();
    expect(progress.respondents).toEqual([
      expect.objectContaining({
        sessionId: purged,
        status: 'purged',
        answeredRevision: null,
        currentAnswered: null,
        linkState: 'expired',
      }),
    ]);
    expect(progress).toMatchObject({ notListed: 1, counts: { started: 2 } });
  });

  it('on an older server progress fails plainly, and the full read is never sent', async () => {
    const runtime = createFakeRuntime();
    const sess = client(runtime, 2);
    const one = await sess.ask(question);
    const many = await sess.ask({ ...question, respondents: { max: 2 } });
    runtime.setServesStatus(false);
    const mark = runtime.requests.length;
    expect(await caught(one.progress())).toMatchObject({ code: STATUS_NOT_SERVED });
    expect(await caught(many.progress())).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(since(runtime, mark)).toEqual([ROUTES.session.path, ROUTES.ask.path]);
  });
});
