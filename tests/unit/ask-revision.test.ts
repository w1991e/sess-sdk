import { describe, expect, it } from 'vitest';
import { Sess, SessError } from '../../src/index.js';
import {
  createFakeRuntime,
  FAKE_ASK_ID,
  FAKE_WORKSPACE,
  type FakeRuntime,
} from '../fixtures/fake-runtime.mjs';
import { API_KEY } from '../fixtures/api.js';

/** A group handle's readRevision(): one respondent's answer to one revision, never another's. */

const question = {
  question: 'Which day suits you?',
  fields: [{ name: 'day', label: 'Day', type: 'choice', options: ['Monday', 'Tuesday'] }],
  respondents: { max: 3, auto_complete: false },
} as const;
const page = (title: string, name: string) => ({
  mode: 'interactive',
  title,
  source: {
    kind: 'sess_surface',
    components: [{ type: 'field', name, label: title, required: true, schema: { type: 'string' } }],
  },
  actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
});
const caught = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error('resolved');
    },
    (error: unknown) => error as SessError,
  );
const STATUS = `GET /v1/asks/${FAKE_ASK_ID}/status`;

async function asked() {
  const runtime = createFakeRuntime();
  const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 });
  const handle = await sess.ask(question);
  const id = runtime.start()!;
  return { runtime, handle, id };
}
const since = (runtime: FakeRuntime, mark: number) =>
  runtime.requests.slice(mark).map((r) => `${r.method} ${r.path}`);

describe('readRevision', () => {
  it('returns each revision’s own verified answer, and says when a newer request waits', async () => {
    const { runtime, handle, id } = await asked();
    const first = runtime.answerRespondent(id, { day: 'Monday' });
    runtime.publishRespondent(id, page('Morning or afternoon?', 'time'));
    const one = await handle.readRevision(id, 1);
    expect(one).toMatchObject({
      sessionId: id,
      revision: 1,
      state: 'answered',
      currentRevision: 2,
      answeredRevision: 1,
      currentAnswered: false,
      answer: { actionId: 'submit', data: { day: 'Monday' }, eventId: first },
    });
    expect(one.answer!.question.title).toBe('Which day suits you?');
    // The newer request has no answer: nothing of the respondent's is read, and round one is not given.
    const mark = runtime.requests.length;
    expect(await handle.readRevision(id, 2)).toEqual({
      sessionId: id,
      revision: 2,
      state: 'waiting',
      answer: null,
      currentRevision: 2,
      answeredRevision: 1,
      currentAnswered: false,
    });
    expect(since(runtime, mark)).toEqual([STATUS]);
    const second = runtime.answerRespondent(id, { time: 'Morning' });
    const two = await handle.readRevision(id, 2);
    expect(two).toMatchObject({
      state: 'answered',
      currentAnswered: true,
      answer: { data: { time: 'Morning' }, eventId: second, question: { title: 'Morning or afternoon?' } },
    });
    expect(Object.isFrozen(two) && Object.isFrozen(two.answer) && Object.isFrozen(two.answer!.data)).toBe(
      true,
    );
    // The earlier one is still its own.
    expect((await handle.readRevision(id, 1)).answer!.data).toEqual({ day: 'Monday' });
  });

  it('read() is as it was: round one, whatever was answered since', async () => {
    const { runtime, handle, id } = await asked();
    runtime.answerRespondent(id, { day: 'Monday' });
    const before = await handle.read();
    runtime.publishRespondent(id, page('Morning or afternoon?', 'time'));
    runtime.answerRespondent(id, { time: 'Morning' });
    await handle.readRevision(id, 2);
    const after = await handle.read();
    expect(JSON.stringify(after.respondents[0]!.answer)).toBe('{"day":"Monday"}');
    // The whole result, byte for byte, before and after: only the respondent's own state moved on.
    const whole = (status: string, revision: number) =>
      '{"status":"open","closedBy":null,"closedAt":null,' +
      '"counts":{"started":1,"answered":1,"completed":0,"refused":{"full":0,"closed":0,"deadline":0,"minimum_time":0,"burst":0,"paused":0,"network":0}},' +
      `"respondents":[{"sessionId":"${id}","status":"${status}","revision":${revision},"startedAt":"${before.respondents[0]!.startedAt}","completedAt":null,"answer":{"day":"Monday"}}],"nextCursor":null}`;
    expect(JSON.stringify(before)).toBe(whole('responded', 1));
    expect(JSON.stringify(after)).toBe(whole('responded', 2));
  });

  it('a skipped revision is unanswered, and a later one is not published: neither gives an answer', async () => {
    const { runtime, handle, id } = await asked();
    runtime.publishRespondent(id, page('Morning or afternoon?', 'time'));
    const mark = runtime.requests.length;
    expect(await handle.readRevision(id, 1)).toMatchObject({ state: 'unanswered', answer: null });
    expect(await handle.readRevision(id, 3)).toMatchObject({ state: 'not_published', currentRevision: 2 });
    expect(since(runtime, mark)).toEqual([STATUS, STATUS]);
    runtime.answerRespondent(id, { time: 'Morning' });
    expect(await handle.readRevision(id, 1)).toMatchObject({
      state: 'unanswered',
      answer: null,
      answeredRevision: 2,
    });
  });

  it('a closed Ask’s unanswered respondent is not waiting', async () => {
    const { handle, id } = await asked();
    expect((await handle.readRevision(id, 1)).state).toBe('waiting');
    await handle.close();
    expect((await handle.readRevision(id, 1)).state).toBe('unanswered');
  });

  it('purged says so; restricted and foreign respondents are refused, with nothing of theirs read', async () => {
    const { runtime, handle, id } = await asked();
    const other = runtime.start()!;
    for (const r of [id, other]) runtime.answerRespondent(r, { day: 'Monday' });
    runtime.purge(id);
    const mark = runtime.requests.length;
    expect(await handle.readRevision(id, 1)).toMatchObject({
      state: 'purged',
      answer: null,
      currentAnswered: null,
    });
    const foreign = 'ses_00000000000000000000000009';
    expect(await caught(handle.readRevision(foreign, 1))).toMatchObject({
      code: 'RESPONDENT_NOT_LISTED',
      message: 'This Ask has no respondent with that Session ID. Nothing of theirs was read.',
    });
    runtime.restrict(other);
    expect(await caught(handle.readRevision(other, 1))).toMatchObject({
      code: 'RESPONDENT_NOT_LISTED',
      // Not answering is no reason: someone who started and has not answered is listed, as `waiting`.
      message:
        'This Ask does not list that respondent: either they are not in it, or a receipt of theirs is restricted. Nothing of theirs was read.',
    });
    expect(since(runtime, mark)).toEqual([STATUS, STATUS, STATUS]);
  });

  it.each([
    [409, 'EVIDENCE_RESTRICTED'],
    [410, 'EVIDENCE_DELETED'],
  ])('refused between the check and the read: %i %s, and no answer', async (status, code) => {
    const { runtime, handle, id } = await asked();
    runtime.answerRespondent(id, { day: 'Monday' });
    runtime.setHook(({ path }) =>
      path === `/v1/sessions/${id}`
        ? new Response(JSON.stringify({ error: { code, message: 'x', request_id: 'req_1' } }), {
            status,
            headers: { 'content-type': 'application/json' },
          })
        : undefined,
    );
    expect(await caught(handle.readRevision(id, 1))).toMatchObject({ kind: 'api', status, code });
  });

  it('a receipt newer than this release is not a failed check, and gives no answer', async () => {
    const { runtime, handle, id } = await asked();
    runtime.answerRespondent(id, { day: 'Monday' });
    runtime.tamper(id, (r) => {
      const [, payload, signature] = r.responses[0].receipt.split('.');
      const header = Buffer.from('{"alg":"EdDSA","kid":"k","typ":"sess-receipt-9+jwt"}').toString(
        'base64url',
      );
      r.responses[0].receipt = [header, payload, signature].join('.');
    });
    expect(await caught(handle.readRevision(id, 1))).toMatchObject({
      kind: 'receipt_newer',
      code: 'RECEIPT_NEWER',
    });
  });

  it('refuses an answer that its own revision’s question and receipt do not bind', async () => {
    // Another question stored under the revision than the one answered.
    const changed = await asked();
    changed.runtime.answerRespondent(changed.id, { day: 'Monday' });
    changed.runtime.publishRespondent(changed.id, page('Morning or afternoon?', 'time'));
    changed.runtime.answerRespondent(changed.id, { time: 'Morning' });
    changed.runtime.tamper(changed.id, (r) => (r.interaction.title = 'Shall I pay?'));
    expect(await caught(changed.handle.readRevision(changed.id, 2))).toMatchObject({
      kind: 'receipt_verification',
    });
    // Round one's answer and receipt served as revision 2's.
    const moved = await asked();
    moved.runtime.answerRespondent(moved.id, { day: 'Monday' });
    moved.runtime.publishRespondent(moved.id, page('Morning or afternoon?', 'time'));
    moved.runtime.tamper(moved.id, (r) => {
      r.responses[0].revision = 2;
      r.status = 'responded';
    });
    expect(await caught(moved.handle.readRevision(moved.id, 2))).toMatchObject({
      kind: 'receipt_verification',
    });
  });

  /** Serves the respondent's Session as `sessionAt` says, whatever is accepted since. */
  function serving(runtime: FakeRuntime, id: string, sessionAt: () => Promise<string>) {
    let read: string | undefined;
    return {
      take: async () => {
        read = await sessionAt();
      },
      serve: () =>
        runtime.setHook(({ path }) =>
          path === `/v1/sessions/${id}`
            ? new Response(read, {
                headers: {
                  'content-type': 'application/json',
                  etag: '"earlier"',
                  'sess-workspace-id': FAKE_WORKSPACE,
                },
              })
            : undefined,
        ),
    };
  }
  const session = (runtime: FakeRuntime, id: string) => async () =>
    await (await runtime.route(`https://api.sess.si/v1/sessions/${id}`)).text();

  it('refuses a Session from before the follow-up, whose answer is genuine: it would hide the follow-up', async () => {
    const { runtime, handle, id } = await asked();
    runtime.answerRespondent(id, { day: 'Monday' });
    const earlier = serving(runtime, id, session(runtime, id));
    await earlier.take();
    runtime.publishRespondent(id, page('Morning or afternoon?', 'time'));
    earlier.serve();
    // Without the check this said currentRevision 1 and currentAnswered true.
    expect(await caught(handle.readRevision(id, 1))).toMatchObject({
      kind: 'protocol',
      code: 'INVALID_RESPONSE',
      message:
        'The Session read is older than the progress already seen for it. No answer is returned; read the revision again.',
    });
    runtime.setHook(undefined);
    expect(await handle.readRevision(id, 1)).toMatchObject({
      state: 'answered',
      currentRevision: 2,
      currentAnswered: false,
    });
  });

  it('refuses a Session without the latest answer already seen, also for a skipped revision', async () => {
    const { runtime, handle, id } = await asked();
    runtime.publishRespondent(id, page('Morning or afternoon?', 'time'));
    const earlier = serving(runtime, id, session(runtime, id));
    await earlier.take();
    runtime.answerRespondent(id, { time: 'Morning' });
    earlier.serve();
    // Without the check the skipped one said answeredRevision null.
    for (const revision of [1, 2])
      expect(await caught(handle.readRevision(id, revision))).toMatchObject({ kind: 'protocol' });
    runtime.setHook(undefined);
    // Unlike progress, reading the skipped revision reads the Session that holds the later answer.
    const mark = runtime.requests.length;
    expect(await handle.readRevision(id, 1)).toMatchObject({ state: 'unanswered', answeredRevision: 2 });
    expect(since(runtime, mark)).toEqual([STATUS, `GET /v1/sessions/${id}`]);
  });

  it('takes a Session newer than the progress seen, and says where it stands', async () => {
    const { runtime, handle, id } = await asked();
    runtime.answerRespondent(id, { day: 'Monday' });
    runtime.setHook(async ({ path, url, init, route }) => {
      if (!path.endsWith('/status')) return undefined;
      const reply = await route(url, init);
      const seen = await reply.text();
      runtime.setHook(undefined);
      runtime.publishRespondent(id, page('Morning or afternoon?', 'time'));
      return new Response(seen, { headers: reply.headers });
    });
    expect(await handle.readRevision(id, 1)).toMatchObject({
      state: 'answered',
      answer: { data: { day: 'Monday' } },
      currentRevision: 2,
      answeredRevision: 1,
      currentAnswered: false,
    });
  });

  it('refuses a wrong ID or revision before sending, and an older server reads nothing else', async () => {
    const { runtime, handle, id } = await asked();
    runtime.answerRespondent(id, { day: 'Monday' });
    const mark = runtime.requests.length;
    for (const [session, revision] of [
      ['ses_x', 1],
      [id, 0],
      [id, 1.5],
    ] as const)
      expect(await caught(handle.readRevision(session, revision))).toMatchObject({
        kind: 'configuration',
        outcome: 'not_sent',
      });
    expect(since(runtime, mark)).toEqual([]);
    runtime.setServesStatus(false);
    expect(await caught(handle.readRevision(id, 1))).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(since(runtime, mark)).toEqual([STATUS]);
  });
});
