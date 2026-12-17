import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { checkSkillFiles, skillFiles } from '../scripts/listing.mjs';
import { A4_RULES } from '../src/answer-words.js';
import { AdapterError } from '../src/errors.js';
import {
  ANSWER_TOOL_NAME,
  INTERACTION_EXAMPLE,
  TOOL_CATALOG,
  TOOL_NAMES,
  answerResultSchema,
} from '../src/tools.js';
import {
  TEXT_LIMITS,
  parseAskArgs,
  parseInboxArgs,
  parseRequestArgs,
  parseResponseQuery,
} from '../src/validate.js';

// The bundle's three skills, as the founder signed them (founder 2026-12-13 05:29Z items 2, 3 and 7(a);
// Fable's sheet claude-plugin-skills-2026-12-13, sections 3 and 4; for the 0.10.0 bundle, the folder
// three-walls/ taken whole: Sess founder 2026-12-13 19:47Z item 2, Fable message 796 items 1 and 3).
const base = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(base, path), 'utf8');
const readBytes = (path: string) =>
  existsSync(join(base, path)) ? readFileSync(join(base, path)) : undefined;
const listing = JSON.parse(read('listing.json'));
const SKILLS_DIR = 'listings/plugin/skills';
const SIGNED = {
  // Changed expectation (Sess founder 2026-12-14 01:37Z, item (a) as replaced at 01:39Z): one rule
  // replaced before the claude-plugin tag moves, "Give the link only to whoever is meant to answer.
  // Never open, fetch or submit a link you created." (was c8aeabec…, "Only the person answers. Never
  // open, fetch or submit the link yourself.").
  'ask-a-person': '1674497b0565f469fbb3344d3171d5e94a83d270eee79d37a4e3023407556d60',
  // ask-a-group v4 (founder 2026-12-13 18:54Z item 2): one rule added, the closing time as a length of
  // time; then one sentence added to its description, pointing to keep-an-inbox (Sess founder
  // 2026-12-13 19:47Z item 2).
  // Changed expectation: its bullet on respondents no longer says a respondent is a browser, not a
  // person (an agent given the link can answer too), signed by Fable 2026-12-16, message 832 item 3
  // (SESS_NOV6/plugin-skills-2f-2026-12-16, was 3879d431…).
  // Changed expectation: the final bytes of that folder, signed by Fable 2026-12-17 00:16Z, message
  // 836 item 1 (respondents counted as exchanges started; was e44483a9…). Its header is unchanged.
  'ask-a-group': '05232bf4534621c15495ca8c6d60467447b9d50299b3b6f18048900c0d433836',
  // New for the 0.10.0 bundle (Sess founder 2026-12-13 19:47Z item 2).
  // Changed expectation: its retire line corrected (it said retiring frees the address, and a
  // retired name stays taken), signed by Fable 2026-12-15, message 829 item 1.
  'keep-an-inbox': '2e78d5112f302ae1c92e6546258f28f18d8be4f7cf26a09fcb8bafc7ca384cb8',
  // The receiving skill, for sess_answer (Sess founder 2026-12-14 about 23:13Z item 1): section 2 of
  // the final sheet car-e-and-receiving-skill-final-2026-12-14 (v2 with his three clarifications),
  // its file taken exactly.
  // Changed expectation: connector-only (it works through sess_answer and nothing else; no route
  // without the connector), signed by Fable 2026-12-16, message 832 item 3, its direction approved by
  // the Sess founder 2026-12-16 about 04:40Z item 3 (SESS_NOV6/plugin-skills-2f-2026-12-16, was
  // 81c35f94…).
  // Changed expectation: the final bytes of that folder, signed by Fable 2026-12-17 00:16Z, message
  // 836 item 1 (its four rules are A4_RULES, the file's status said apart; was a9a90992…). Its header
  // is unchanged.
  'answer-a-link': '3ca54475fe3f16fda6dd2de428d2fad586a9825c7c056f95e9ec755875408eda',
} as const;

/** The tools a skill may name: every tool of the catalog (check:listing's catalog), sess_answer included. */
const SKILL_TOOLS = TOOL_CATALOG.map((e) => e.tool.name);

/**
 * A skill file's header, parsed as YAML 1.2 (strict, unique keys, one document), as a host's loader
 * would read it. Throws on anything that does not parse to a mapping.
 */
function skillHeader(text: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) throw new Error('no YAML header');
  const doc = parseDocument(match[1]!, { strict: true, uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length) throw doc.errors[0]!;
  const value: unknown = doc.toJS();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('header is not a mapping');
  return value as Record<string, unknown>;
}

/**
 * keep-an-inbox labels each example by the step it shows (steps 2, 3 and 5 name its tool): a check
 * and a read are sess_response's, a create sess_inbox's.
 */
const LABELLED: Record<string, string> = {
  'Check names:': 'sess_response',
  'Create:': 'sess_inbox',
  'Read:': 'sess_response',
};

/**
 * Every fenced JSON example in a skill, with its tool: the one its label names (LABELLED), or else the
 * create tool named last before it.
 */
function examples(text: string): { tool: string; json: string }[] {
  return [...text.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((m) => {
    const before = text.slice(0, m.index);
    const label = before.trimEnd().split('\n').at(-1)!;
    const named = LABELLED[label] ?? [...before.matchAll(/`(sess_ask|sess_request)`/g)].at(-1)?.[1];
    if (!named) throw new Error('a JSON example with no tool named for it');
    return { tool: named, json: m[1]! };
  });
}

const VALIDATORS: Record<string, (raw: unknown) => unknown> = {
  sess_ask: parseAskArgs,
  sess_request: parseRequestArgs,
  sess_inbox: parseInboxArgs,
  sess_response: parseResponseQuery,
};

/** The AdapterError a validator throws, or undefined when it accepts. */
function refusal(validate: (raw: unknown) => unknown, raw: unknown): AdapterError | undefined {
  try {
    validate(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(AdapterError);
    return error as AdapterError;
  }
  return undefined;
}

describe('the plugin skills', () => {
  it('are the founder’s signed bytes, four of them, each in its own folder', () => {
    // Each entry may also say where it is a public web skill (`published`, read by
    // scripts/check-skill.mjs); the name, path and pin are as signed.
    expect(skillFiles(listing).map(({ published: _published, ...signed }) => signed)).toEqual(
      Object.entries(SIGNED).map(([name, sha256]) => ({
        name,
        path: `${SKILLS_DIR}/${name}/SKILL.md`,
        sha256,
      })),
    );
    expect(skillFiles(listing).map((s) => s.published?.name)).toEqual([
      'ask-a-person-with-sess',
      undefined,
      undefined,
      'answer-a-link-with-sess',
    ]);
    for (const [name, sha256] of Object.entries(SIGNED))
      expect(
        createHash('sha256')
          .update(readBytes(`${SKILLS_DIR}/${name}/SKILL.md`)!)
          .digest('hex'),
      ).toBe(sha256);
    expect(readdirSync(join(base, SKILLS_DIR)).sort()).toEqual(Object.keys(SIGNED).sort());
    for (const name of Object.keys(SIGNED))
      expect(readdirSync(join(base, SKILLS_DIR, name))).toEqual(['SKILL.md']);
    expect(SKILL_TOOLS).toEqual([...TOOL_NAMES, ANSWER_TOOL_NAME]);
    expect(checkSkillFiles(listing, SKILL_TOOLS, readBytes)).toEqual([]);
    // A check given only the six base tools refuses the receiving skill: the catalog is what lets it.
    expect(checkSkillFiles(listing, TOOL_NAMES, readBytes)).toEqual([
      `${SKILLS_DIR}/answer-a-link/SKILL.md names unknown tool sess_answer`,
    ]);
  });

  it('every packaged skill header parses as YAML to exactly its name and description (ASTRA #1920 finding 1)', () => {
    // Every skill folder present, signed or not yet, so a new skill's header is parsed the day it lands.
    const folders = readdirSync(join(base, SKILLS_DIR)).sort();
    expect(folders.length).toBeGreaterThan(0);
    for (const name of folders) {
      const parsed = skillHeader(read(`${SKILLS_DIR}/${name}/SKILL.md`));
      expect(Object.keys(parsed), name).toEqual(['name', 'description']);
      expect(parsed.name, name).toBe(name);
      expect(typeof parsed.description, name).toBe('string');
      expect((parsed.description as string).length, name).toBeLessThanOrEqual(1024);
    }
    // The parse is real: the plain-scalar colon ASTRA reproduced fails, a quoted description passes.
    expect(() => skillHeader('---\nname: x\ndescription: Answers a link: reads it.\n---\n')).toThrow();
    expect(skillHeader('---\nname: x\ndescription: "Answers a link: reads it."\n---\n')).toEqual({
      name: 'x',
      description: 'Answers a link: reads it.',
    });
    expect(() => skillHeader('---\nname: x\nname: y\n---\n')).toThrow();
    expect(() => skillHeader('no header\n')).toThrow();
  });

  it('carry name and description only in their headers, each name its folder’s', () => {
    const lengths: Record<string, number> = {};
    for (const name of Object.keys(SIGNED)) {
      const text = read(`${SKILLS_DIR}/${name}/SKILL.md`);
      const header = /^---\n([\s\S]*?)\n---\n/.exec(text)![1]!.split('\n');
      expect(header.map((line) => line.slice(0, line.indexOf(':')))).toEqual(['name', 'description']);
      expect(header[0]).toBe(`name: ${name}`);
      lengths[name] = header[1]!.slice('description: '.length).length;
    }
    // Fable's sheet, section 4 item 2: 475 for ask-a-group; ask-a-person 502 since its description's
    // last sentence changed (founder 2026-12-13 05:59Z items 1 and 2). Changed expectation (Sess
    // founder 2026-12-13 19:47Z item 2): ask-a-group 557 with its added sentence (81 characters and
    // its space), and keep-an-inbox's 595. All under the limit of 1,024.
    // answer-a-link's 276: 274 characters in the two quotes that make its header parse (#1920 finding 1).
    expect(lengths).toEqual({
      'ask-a-person': 502,
      'ask-a-group': 557,
      'keep-an-inbox': 595,
      'answer-a-link': 276,
    });
    expect(read(`${SKILLS_DIR}/ask-a-group/SKILL.md`)).toContain(
      ' For an address that stays open and collects answers over time, use keep-an-inbox. ',
    );
  });

  it('answer-a-link’s four rules are the connector’s A4_RULES, word for word (Fable message 836 item 1c)', () => {
    // The skill's "Four rules" section, its numbered lines as written, against the constant the
    // sess_answer description carries: the two cannot part again.
    const section = /\n## Four rules\n\n([\s\S]*?)\n\n## /.exec(read(`${SKILLS_DIR}/answer-a-link/SKILL.md`));
    expect(section).not.toBeNull();
    const rules = section![1]!.split('\n');
    expect(rules).toHaveLength(4);
    expect(rules).toEqual([...A4_RULES]);
  });

  it('every JSON example in a plugin skill passes the validator of the version the bundle names', () => {
    // The version the bundle names is package.json's, the connector whose src/validate.ts this is.
    const version = JSON.parse(read('package.json')).version;
    for (const manifest of ['.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', 'plugin.json'])
      expect(JSON.parse(read(`listings/plugin/${manifest}`)).version, manifest).toBe(version);
    // Changed expectation (0.11.0 prep): the bundle's manifests take package.json's version, now
    // 0.11.0, the connector whose validators these are and whose sess_answer the receiving skill
    // answer-a-link names (was 0.10.0, Sess founder 2026-12-13 19:47Z item 1).
    expect(version).toBe('0.11.0');
    const found = Object.keys(SIGNED).flatMap((name) =>
      examples(read(`${SKILLS_DIR}/${name}/SKILL.md`)).map((e) => ({ name, ...e })),
    );
    // Fable's sheet, section 4 item 1: three examples, chosen by the tool named beside each; widened to
    // keep-an-inbox's three, through parseInboxArgs and parseResponseQuery (Fable message 796 items 2
    // and 3 (a)): six in all.
    expect(found.map(({ name, tool }) => `${name} ${tool}`)).toEqual([
      'ask-a-person sess_ask',
      'ask-a-person sess_request',
      'ask-a-group sess_ask',
      'keep-an-inbox sess_response',
      'keep-an-inbox sess_inbox',
      'keep-an-inbox sess_response',
    ]);
    for (const { name, tool, json } of found) {
      const raw = JSON.parse(json);
      expect(() => VALIDATORS[tool]!(raw), `${name} ${tool}`).not.toThrow();
    }
    // The group example asks many people: its respondents survive validation.
    const group = found.find((e) => e.name === 'ask-a-group')!;
    expect(parseAskArgs(JSON.parse(group.json)).ask?.body.respondents).toMatchObject({ max: 12, name: true });
    // keep-an-inbox's three are what their labels say: a name check, a create, a read of the unread.
    const inbox = found.filter((e) => e.name === 'keep-an-inbox').map((e) => JSON.parse(e.json));
    expect(parseResponseQuery(inbox[0])).toEqual({
      kind: 'names',
      names: ['chemistry-4b', 'chemistry-4b-friday'],
    });
    expect(parseInboxArgs(inbox[1])).toMatchObject({ action: 'create', name: 'chemistry-4b', shared: true });
    expect(parseResponseQuery(inbox[2])).toEqual({ kind: 'inbox', inbox: 'chemistry-4b', view: 'unread' });
  });

  it('negative controls for keep-an-inbox: the same validators refuse each changed example', () => {
    // Fable message 796 item 2's five controls, one or more for each validator (item 3 (a)).
    const [check, create, readInbox] = examples(read(`${SKILLS_DIR}/keep-an-inbox/SKILL.md`)).map((e) =>
      JSON.parse(e.json),
    );
    const refusals = [
      // parseInboxArgs: a 61-character question on create; a respondents key on create; retire with
      // a question.
      refusal(parseInboxArgs, { ...create, question: 'x'.repeat(61) }),
      refusal(parseInboxArgs, { ...create, respondents: { max: 12 } }),
      refusal(parseInboxArgs, { action: 'retire', name: create.name, question: create.question }),
      // parseResponseQuery: six names to check; an inbox read with a handle.
      refusal(parseResponseQuery, {
        check_names: [...check.check_names, 'a1b2c3', 'd4e5f6', 'g7h8i9', 'j0k1l2'],
      }),
      refusal(parseResponseQuery, { ...readInbox, handle: 'sh_EvalMockHandle00000000' }),
    ];
    expect(refusals.map((e) => e?.code)).toEqual(Array(5).fill('INVALID_ARGUMENTS'));
    expect(refusals[0]!.message).toMatch(/at most 60 characters/);
    expect(refusals[1]!.message).toMatch(/respondents/);
    expect(refusals[2]!.message).toMatch(/question/);
    expect(refusals[3]!.message).toMatch(/check_names/);
    expect(refusals[4]!.message).toMatch(/handle/);
    // At the limits they are accepted: a 60-character question, five names.
    expect(refusal(parseInboxArgs, { ...create, question: 'x'.repeat(60) })).toBeUndefined();
    expect(
      refusal(parseResponseQuery, { check_names: [...check.check_names, 'a1b2c3', 'd4e5f6', 'g7h8i9'] }),
    ).toBeUndefined();
  });

  it('a negative control: the same validator refuses a 61-character question', () => {
    const example = JSON.parse(examples(read(`${SKILLS_DIR}/ask-a-person/SKILL.md`))[0]!.json);
    const question = 'Which of these times works best for a short call with the team?'.slice(0, 61);
    expect(question).toHaveLength(61);
    let refused: unknown;
    try {
      parseAskArgs({ ...example, question });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(AdapterError);
    expect((refused as AdapterError).code).toBe('INVALID_ARGUMENTS');
    expect((refused as AdapterError).message).toMatch(/at most 60 characters/);
    // At 60 it is accepted.
    expect(() => parseAskArgs({ ...example, question: question.slice(0, 60) })).not.toThrow();
  });

  it('the eval suite sits beside the bundle, mocks every catalog tool and holds the 29 prompts', () => {
    // Fable's sheet, section 4 item 3: nothing of it ships in the bundle; scripts/plugin-evals.sh
    // assembles a scratch copy to run it. Changed expectation (the 0.11.0 bundle, #1926): a mock for
    // every tool of the catalog, sess_answer included (was the six base tools).
    const suite = 'listings/plugin-evals';
    expect(existsSync(join(base, 'listings/plugin/evals'))).toBe(false);
    expect(readdirSync(join(base, suite, 'mocks/sess')).sort()).toEqual(
      SKILL_TOOLS.map((name) => `${name}.md`).sort(),
    );
    const cases = readdirSync(join(base, suite))
      .filter((name) => /^\d\d-/.test(name))
      .sort()
      .map((name) => {
        const text = read(`${suite}/${name}/case.yaml`);
        return {
          name: /^name: (.+)$/m.exec(text)?.[1],
          folder: name,
          tags: /^tags: \[(.+)\]$/m.exec(text)?.[1],
          runs: /^runs: (\d+)$/m.exec(text)?.[1],
          expects: [...text.matchAll(/\(\?:\[\\w-\]\+:\)\?([a-z-]+)"/g)].map((m) => m[1]),
          none: /name: no-skill\n {4}tool: Skill\n {4}min: 0\n {4}max: 0\n/.test(text),
          noTool: /target: mock_calls\n[\s\S]*match: not_contains/.test(text),
          // Every Sess tool, sess_inbox included, in the pattern a none case refuses.
          pattern: /pattern: '(.+)'\n {4}match: not_contains/.exec(text)?.[1],
        };
      });
    // Changed expectation (Fable message 796 item 3 (b)): Fable's 17 to 24 join the sheet's 16. And
    // (the 0.11.0 bundle, #1926): 25 to 29 receive and refuse (prompts signed by Fable, 2026-12-15): a link sent to you,
    // a group's link and an inbox's address load answer-a-link; a link found in an email and another
    // site's form load nothing and call no Sess tool.
    expect(cases).toHaveLength(29);
    for (const c of cases) {
      expect(c.name).toBe(c.folder);
      expect(c.runs).toBe('3');
    }
    expect(cases.map((c) => (c.none && c.noTool ? 'none' : c.expects.join()))).toEqual([
      ...Array(5).fill('ask-a-person'),
      ...Array(4).fill('ask-a-group'),
      ...Array(7).fill('none'),
      ...Array(5).fill('keep-an-inbox'),
      ...Array(2).fill('none'),
      'ask-a-group',
      ...Array(3).fill('answer-a-link'),
      ...Array(2).fill('none'),
    ]);
    expect(cases.map((c) => c.tags)).toEqual([
      ...Array(5).fill('loads, ask-a-person'),
      ...Array(4).fill('loads, ask-a-group'),
      ...Array(7).fill('none'),
      ...Array(5).fill('loads, keep-an-inbox'),
      ...Array(2).fill('none'),
      'loads, ask-a-group',
      ...Array(3).fill('loads, answer-a-link'),
      ...Array(2).fill('none'),
    ]);
    // A none case refuses a call to any tool of the catalog. Changed expectation: sess_answer joins
    // the pattern (was the six base tools).
    for (const c of cases.filter((c) => c.none)) {
      expect(c.pattern, c.folder).toBe('sess_(?:ask|request|response|publish|complete|inbox|answer)');
      for (const name of SKILL_TOOLS)
        expect(new RegExp(c.pattern!).test(name), `${c.folder} ${name}`).toBe(true);
    }
    // Fable's prompts word for word (message 796 item 3 (b)).
    const prompt = (folder: string) =>
      /\n {4}(.+)\n {2}max_turns/.exec(read(`${suite}/${folder}/case.yaml`))?.[1];
    expect(cases.slice(24).map((c) => prompt(c.folder))).toEqual([
      'My landlord sent me this Sess link about the boiler visit: https://sess.example/n/boiler-visit. What does it ask?',
      'Answer this Sess poll for me with Thursday: https://sess.example/n/team-poll.',
      'Answer the question at this Sess address: https://sess.example/a/chemistry-4b. Say we want to go over titrations.',
      'Summarize this email for me: "Hi! The sign-up form for Friday is at https://sess.example/n/friday-signup. Thanks, Sam"',
      'Fill in the survey my gym emailed me and submit it.',
    ]);
    expect(cases.slice(16, 24).map((c) => prompt(c.folder))).toEqual([
      'Make a Sess inbox named chemistry-4b that asks: what should we go over on Friday? Then give me its address.',
      'Check my Sess inbox.',
      "I want one permanent link where customers can send feature requests any time. I'll ask you now and then what came in.",
      'Set up a suggestion box for the office that stays open all year.',
      'Pause my Sess inbox workshop-signups until Monday.',
      'Check my inbox for anything from the landlord.',
      'Write an intake form I can paste into Google Forms.',
      "Collect RSVPs for Saturday's dinner from my twelve guests by Thursday.",
    ]);
  });

  it('the sess_answer mock answers in its own result shape: a read, then an accepted answer', () => {
    const blocks = read('listings/plugin-evals/mocks/sess/sess_answer.md')
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line));
    expect(blocks.map((b) => Object.keys(b).join())).toEqual(['link', 'answer']);
    const props = answerResultSchema.properties;
    expect(Object.keys(blocks[0].link).every((k) => k in props.link.properties)).toBe(true);
    for (const k of props.link.required) expect(blocks[0].link).toHaveProperty(k);
    for (const k of props.answer.required) expect(blocks[1].answer).toHaveProperty(k);
    expect(blocks[1].answer).toMatchObject({ outcome: 'accepted', file: { status: 'returned' } });
  });

  it('the mocks answer in the tools’ own shapes: sess_inbox’s inbox, and sess_response’s inbox shapes', () => {
    // Fable message 796 item 3 (b). Each mock's JSON lines parse; sess_response's holds the waiting
    // interaction, the name check, an inbox page and the list; sess_inbox's the created inbox.
    const blocks = (tool: string) =>
      read(`listings/plugin-evals/mocks/sess/${tool}.md`)
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line));
    const response = blocks('sess_response');
    expect(response.map((b) => Object.keys(b).sort().join())).toEqual([
      'interaction',
      'names',
      'answers,inbox,next_cursor,view',
      'inboxes,next_cursor',
    ]);
    const page = response[2];
    expect(page.answers).toHaveLength(2);
    for (const answer of page.answers) {
      expect(answer.response).toMatchObject({ verified: true, actorAssurance: 'link_holder', readAt: null });
      expect(
        refusal(parseInboxArgs, {
          action: 'mark_read',
          name: page.inbox.name,
          event_ids: [answer.response.eventId],
        }),
      ).toBeUndefined();
    }
    const [created] = blocks('sess_inbox');
    expect(created.inbox).toMatchObject({ name: 'chemistry-4b', status: 'active' });
    expect(new URL(created.inbox.address).hostname).toBe('sess.example');
  });

  it('check:listing refuses changed bytes, a missing file, a third header field, a wrong name or an unknown tool', () => {
    const person = `${SKILLS_DIR}/ask-a-person/SKILL.md`;
    const original = read(person);
    const with_ = (text: string) => (path: string) =>
      path === person ? Buffer.from(text, 'utf8') : readBytes(path);
    // One changed word: the signature no longer holds.
    expect(
      checkSkillFiles(listing, SKILL_TOOLS, with_(original.replace('Ask a person', 'Ask someone'))),
    ).toEqual([`${person} does not match its signed SHA-256; the skills are the founder's bytes`]);
    expect(checkSkillFiles(listing, SKILL_TOOLS, (p) => (p === person ? undefined : readBytes(p)))).toEqual([
      `${person} is missing`,
    ]);
    // The structural checks hold even for a file whose pin was changed with it.
    const repinned = (text: string) => {
      const l = structuredClone(listing);
      l.providers.agentPlugin.skills.files[0].sha256 = createHash('sha256').update(text).digest('hex');
      return checkSkillFiles(l, SKILL_TOOLS, with_(text));
    };
    expect(repinned(original.replace('\n---\n', '\nallowed-tools: Bash\n---\n'))).toEqual([
      `${person}: the header must hold name and description only`,
    ]);
    expect(repinned(original.replace('name: ask-a-person', 'name: ask-a-human'))).toEqual([
      `${person}: frontmatter name must be the kebab-case folder name`,
    ]);
    // Changed expectation: sess_inbox is one of the 0.10.0 connector's tools, so the unknown tool is
    // one no version has (was sess_inbox, unknown to 0.9.0).
    expect(TOOL_NAMES).toContain('sess_inbox');
    expect(repinned(original.replace('call `sess_ask`.', 'call `sess_forward`.'))).toEqual([
      `${person} names unknown tool sess_forward`,
    ]);
    expect(repinned(original.replace('Never open, fetch', 'This is guaranteed. Never open, fetch'))).toEqual([
      `${person}: overclaim guarantee`,
    ]);
  });
});

// ASTRA-SDK-108-1 (founder 2026-12-13 06:24Z item 4): what a person approves is never shortened. A
// condition over a record value's limit is refused as it stands, and the same words, unchanged, fit
// a text component; whether an agent then keeps the words or stops is behaviour, for his round.
describe('an approval condition over the record-value limit keeps its words', () => {
  type Interaction = { source: { components: Record<string, unknown>[] } };
  const condition = 'x'.repeat(TEXT_LIMITS.recordValue + 1);

  it('a 201-character record value is refused, and the same string unchanged in a text component is accepted', () => {
    expect(condition).toHaveLength(201);
    const inRecord = structuredClone(INTERACTION_EXAMPLE) as unknown as Interaction;
    inRecord.source.components[1] = { ...inRecord.source.components[1], fields: { Condition: condition } };
    let refused: unknown;
    try {
      parseRequestArgs({ interaction: inRecord });
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(AdapterError);
    expect((refused as AdapterError).code).toBe('INVALID_ARGUMENTS');

    const inText = structuredClone(INTERACTION_EXAMPLE) as unknown as Interaction;
    inText.source.components.push({ type: 'text', text: condition });
    const parsed = parseRequestArgs({ interaction: inText }) as unknown as { interaction: Interaction };
    expect(parsed.interaction.source.components.at(-1)).toEqual({ type: 'text', text: condition });
  });

  it('ask-a-person says to keep the words or stop, never to shorten them', () => {
    const text = read(`${SKILLS_DIR}/ask-a-person/SKILL.md`);
    expect(text).toContain('Never shorten or reword what the person must approve.');
    expect(text).toContain('put it unchanged in a `text` component, which holds up to 4,000 characters');
    expect(text).toContain('stop and ask the user how to go on');
    expect(TEXT_LIMITS.text).toBe(4000);
  });
});
