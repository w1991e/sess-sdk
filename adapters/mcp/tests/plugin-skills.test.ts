import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkSkillFiles, skillFiles } from '../scripts/listing.mjs';
import { AdapterError } from '../src/errors.js';
import { INTERACTION_EXAMPLE, TOOL_NAMES } from '../src/tools.js';
import { TEXT_LIMITS, parseAskArgs, parseRequestArgs } from '../src/validate.js';

// The bundle's two skills, as the founder signed them (founder 2026-12-13 05:29Z items 2, 3 and 7(a);
// Fable's sheet claude-plugin-skills-2026-12-13, sections 3 and 4).
const base = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(base, path), 'utf8');
const readBytes = (path: string) =>
  existsSync(join(base, path)) ? readFileSync(join(base, path)) : undefined;
const listing = JSON.parse(read('listing.json'));
const SKILLS_DIR = 'listings/plugin/skills';
const SIGNED = {
  'ask-a-person': 'c8aeabec00a33ce148defd06aaea0b434f59824b3f9b4f1f9aac146816f11fc4',
  // ask-a-group v4 (founder 2026-12-13 18:54Z item 2): one rule added, the closing time as a length of time.
  'ask-a-group': '4563d5d623b43a27c8eafe9a0028d91c527254e81dfebb6bc5202c2f78e34a55',
} as const;

/** Every fenced JSON example in a skill, with the create tool named last before it. */
function examples(text: string): { tool: string; json: string }[] {
  return [...text.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((m) => {
    const before = text.slice(0, m.index);
    const named = [...before.matchAll(/`(sess_ask|sess_request)`/g)].at(-1)?.[1];
    if (!named) throw new Error('a JSON example with no sess_ask or sess_request named before it');
    return { tool: named, json: m[1]! };
  });
}

const VALIDATORS: Record<string, (raw: unknown) => unknown> = {
  sess_ask: parseAskArgs,
  sess_request: parseRequestArgs,
};

describe('the plugin skills', () => {
  it('are the founder’s signed bytes, two of them, each in its own folder', () => {
    expect(skillFiles(listing)).toEqual(
      Object.entries(SIGNED).map(([name, sha256]) => ({
        name,
        path: `${SKILLS_DIR}/${name}/SKILL.md`,
        sha256,
      })),
    );
    for (const [name, sha256] of Object.entries(SIGNED))
      expect(
        createHash('sha256')
          .update(readBytes(`${SKILLS_DIR}/${name}/SKILL.md`)!)
          .digest('hex'),
      ).toBe(sha256);
    expect(readdirSync(join(base, SKILLS_DIR)).sort()).toEqual(Object.keys(SIGNED).sort());
    for (const name of Object.keys(SIGNED))
      expect(readdirSync(join(base, SKILLS_DIR, name))).toEqual(['SKILL.md']);
    expect(checkSkillFiles(listing, TOOL_NAMES, readBytes)).toEqual([]);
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
    // last sentence changed (founder 2026-12-13 05:59Z items 1 and 2). Both under the limit of 1,024.
    expect(lengths).toEqual({ 'ask-a-person': 502, 'ask-a-group': 475 });
  });

  it('every JSON example in a plugin skill passes the validator of the version the bundle names', () => {
    // The version the bundle names is package.json's, the connector whose src/validate.ts this is.
    const version = JSON.parse(read('package.json')).version;
    for (const manifest of ['.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', 'plugin.json'])
      expect(JSON.parse(read(`listings/plugin/${manifest}`)).version, manifest).toBe(version);
    expect(version).toBe('0.9.0');
    const found = Object.keys(SIGNED).flatMap((name) =>
      examples(read(`${SKILLS_DIR}/${name}/SKILL.md`)).map((e) => ({ name, ...e })),
    );
    // Fable's sheet, section 4 item 1: three examples, chosen by the tool named beside each.
    expect(found.map(({ name, tool }) => `${name} ${tool}`)).toEqual([
      'ask-a-person sess_ask',
      'ask-a-person sess_request',
      'ask-a-group sess_ask',
    ]);
    for (const { name, tool, json } of found) {
      const raw = JSON.parse(json);
      expect(() => VALIDATORS[tool]!(raw), `${name} ${tool}`).not.toThrow();
    }
    // The group example asks many people: its respondents survive validation.
    const group = found.find((e) => e.name === 'ask-a-group')!;
    expect(parseAskArgs(JSON.parse(group.json)).ask?.body.respondents).toMatchObject({ max: 12, name: true });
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

  it('the eval suite sits beside the bundle, mocks the five Sess tools and holds the sheet’s 16 prompts', () => {
    // Fable's sheet, section 4 item 3: nothing of it ships in the bundle; scripts/plugin-evals.sh
    // assembles a scratch copy to run it.
    const suite = 'listings/plugin-evals';
    expect(existsSync(join(base, 'listings/plugin/evals'))).toBe(false);
    expect(readdirSync(join(base, suite, 'mocks/sess')).sort()).toEqual(
      [...TOOL_NAMES].map((name) => `${name}.md`).sort(),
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
          expects: [...text.matchAll(/\(\?:\[\\w-\]\+:\)\?(ask-a-[a-z]+)"/g)].map((m) => m[1]),
          none: /name: no-skill\n {4}tool: Skill\n {4}min: 0\n {4}max: 0\n/.test(text),
          noTool: /target: mock_calls\n[\s\S]*match: not_contains/.test(text),
        };
      });
    expect(cases).toHaveLength(16);
    for (const c of cases) {
      expect(c.name).toBe(c.folder);
      expect(c.runs).toBe('3');
    }
    expect(cases.map((c) => (c.none && c.noTool ? 'none' : c.expects.join()))).toEqual([
      ...Array(5).fill('ask-a-person'),
      ...Array(4).fill('ask-a-group'),
      ...Array(7).fill('none'),
    ]);
    expect(cases.map((c) => c.tags)).toEqual([
      ...Array(5).fill('loads, ask-a-person'),
      ...Array(4).fill('loads, ask-a-group'),
      ...Array(7).fill('none'),
    ]);
  });

  it('check:listing refuses changed bytes, a missing file, a third header field, a wrong name or an unknown tool', () => {
    const person = `${SKILLS_DIR}/ask-a-person/SKILL.md`;
    const original = read(person);
    const with_ = (text: string) => (path: string) =>
      path === person ? Buffer.from(text, 'utf8') : readBytes(path);
    // One changed word: the signature no longer holds.
    expect(
      checkSkillFiles(listing, TOOL_NAMES, with_(original.replace('Ask a person', 'Ask someone'))),
    ).toEqual([`${person} does not match its signed SHA-256; the skills are the founder's bytes`]);
    expect(checkSkillFiles(listing, TOOL_NAMES, (p) => (p === person ? undefined : readBytes(p)))).toEqual([
      `${person} is missing`,
    ]);
    // The structural checks hold even for a file whose pin was changed with it.
    const repinned = (text: string) => {
      const l = structuredClone(listing);
      l.providers.agentPlugin.skills.files[0].sha256 = createHash('sha256').update(text).digest('hex');
      return checkSkillFiles(l, TOOL_NAMES, with_(text));
    };
    expect(repinned(original.replace('\n---\n', '\nallowed-tools: Bash\n---\n'))).toEqual([
      `${person}: the header must hold name and description only`,
    ]);
    expect(repinned(original.replace('name: ask-a-person', 'name: ask-a-human'))).toEqual([
      `${person}: frontmatter name must be the kebab-case folder name`,
    ]);
    expect(repinned(original.replace('call `sess_ask`.', 'call `sess_inbox`.'))).toEqual([
      `${person} names unknown tool sess_inbox`,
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
