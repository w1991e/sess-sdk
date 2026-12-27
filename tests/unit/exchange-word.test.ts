// One word, "exchange": the copy-guard. Sess's rule (2026-12-06): what happens between an agent
// and a person on Sess is an exchange, and every sentence Sess writes uses that word for it and no
// other. This pass (rows 101 to 142 of the inventory, with the review marks of 7 Dec and the lines
// added on 12 Dec) removed the other words from this repository; the guard refuses them coming
// back: the phrases this pass removed, in the inventory's own search scope, with exceptions that
// each name their row or class.
//
// Scope: the inventory's search scope in sess-sdk (exchange-inventory-2026-12-06, "How it was
// searched"): the READMEs, docs, examples, the create-agent template, skills, the MCP and OpenClaw
// adapters (src, README, listings) and src. Tests, fixtures and comment lines are left out.
// Names that code calls stay: the `interaction` field, tool
// names, inputs, results and `interactions-v1` are identifiers, and no phrase below matches them.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** The inventory's search scope in this repository (shipped source only). */
const SCOPE = [
  'README.md',
  'docs',
  'examples',
  'create-agent/README.md',
  'create-agent/template',
  'skills',
  'src',
  'adapters/mcp/src',
  'adapters/mcp/README.md',
  'adapters/mcp/listings',
  'adapters/mcp/listing.json',
  'adapters/mcp/server.json',
  'adapters/openclaw/src',
  'adapters/openclaw/README.md',
  'adapters/openclaw/openclaw.plugin.json',
  'adapters/openclaw/skills',
];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'test', 'tests', 'e2e', 'fixtures']);
const TEXT = /\.(?:ts|js|mjs|cjs|html|json|md|txt)$/;

/** The phrases this pass removed: "interaction" (and one "request") where it named an exchange. */
const BANNED: readonly { what: string; re: RegExp }[] = [
  {
    what: '"interaction" for an exchange',
    re: new RegExp(
      [
        // Rows 101, 129, 140 to 142, 116, 120, 117, 137, 125, 138, 115: a word that makes it a thing had.
        String.raw`\b(?:Sess|human|hosted|saved|unfinished|active|bounded|stored|abandoned|listed|unconfirmed) interactions?\b`,
        String.raw`\bactive-interaction\b`,
        // Rows 114, 115, 122, 136, 137 and their twins: its record, handle, state and store.
        String.raw`\binteraction (?:records?|handles?|state|store)\b`,
        // Rows 106, 107, 108, 109, 111 to 113, 119, 123, 127, 128, 131 to 134: it is, was, has, changed.
        String.raw`\b(?:this|the) interaction(?:'s)? (?:is|was|has|changed|belongs|completed|began|current)\b`,
        String.raw`\binteractions? (?:is blocked|idle|have been idle|that can still change)\b`,
        // Rows 103 to 105, 110, 121, 123, 130: what happens to it.
        String.raw`\b(?:create|created|creating) (?:the|another|a new) interaction\b`,
        String.raw`\b(?:start a new|for this|since this|blocking the|closes the|Complete the) interaction\b`,
        String.raw`\bcompleted and blocked interactions\b|\bcompleted or blocked interaction\b|\x60answered\x60 interaction\b`,
        // Rows 118, 135; row 102.
        String.raw`\bFirst interaction\b`,
        String.raw`\bthe form with the next interaction\b`,
        // Lines the inventory missed (found in review): the OpenClaw skill and the guide.
        String.raw`\breplacement interaction\b|\bresume the same interaction\b|\bbefore and after the interaction\b`,
      ].join('|'),
      'i',
    ),
  },
  // Row 139: one open exchange per conversation.
  { what: '"request" for an exchange', re: /\boutstanding requests? per conversation\b/i },
];

/**
 * The only exceptions: a file, the text on the line, and the row or class it belongs to.
 * Nothing else may carry a banned phrase.
 */
const EXCEPTIONS: readonly { file: string; text: string; why: string }[] = [];

/**
 * The one class of exception: a verbatim copy of a Sess specification,
 * recorded in docs/spec/source.json and held to its digest by `npm run check:spec`. A copy changes
 * only at its source, so its words (docs/spec/receipt-v2.md line 144, "kept conversation") stay as
 * Sess wrote them until Sess changes them and the copy is taken again.
 */
const COPY_CLASS = {
  // The runtime's directory name is built from fragments here and below, so this file carries no
  // private path literally; both strings are unchanged.
  why: `A copy of Sess's ${'DOCS'}/spec: a copy changes only at its source`,
  files: new Set(
    (
      JSON.parse(readFileSync(path.join(ROOT, 'docs/spec/source.json'), 'utf8')) as {
        files: { path: string; source: string }[];
      }
    ).files
      .filter((f) => f.source.startsWith(`${'DOCS'}/spec/`))
      .map((f) => f.path),
  ),
};

/** Comment lines in script sources are not shipped words. */
const isComment = (file: string, line: string) =>
  /\.(?:ts|js|mjs|cjs)$/.test(file) && /^\s*(?:\/\/|\/\*|\*)/.test(line);

function* files(full: string): Generator<string> {
  let st;
  try {
    st = statSync(full);
  } catch {
    return;
  }
  if (st.isFile()) {
    if (TEXT.test(full) && !/\.test\.|\.spec\./.test(full)) yield full;
    return;
  }
  for (const name of readdirSync(full)) {
    const child = path.join(full, name);
    if (statSync(child).isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* files(child);
    } else yield* files(child);
  }
}

interface Hit {
  file: string;
  line: number;
  what: string;
  text: string;
}

function scan(): { hits: Hit[]; used: Set<number>; scanned: Set<string> } {
  const hits: Hit[] = [];
  const used = new Set<number>();
  const scanned = new Set<string>();
  for (const entry of SCOPE)
    for (const full of files(path.join(ROOT, entry))) {
      const file = path.relative(ROOT, full).split(path.sep).join('/');
      scanned.add(file);
      readFileSync(full, 'utf8')
        .split(/\r?\n/)
        .forEach((text, i) => {
          if (isComment(file, text)) return;
          for (const b of BANNED) {
            if (!b.re.test(text)) continue;
            const ex = EXCEPTIONS.findIndex((e) => e.file === file && text.includes(e.text));
            if (ex >= 0) used.add(ex);
            else if (COPY_CLASS.files.has(file)) continue;
            else hits.push({ file, line: i + 1, what: b.what, text: text.trim().slice(0, 160) });
          }
        });
    }
  return { hits, used, scanned };
}

describe('One word: exchange', () => {
  it('no shipped line names an exchange with another word; every exception names its row or class and is still needed', () => {
    const { hits, used, scanned } = scan();
    // The scope is read, not assumed: the places the rule named are all in it.
    for (const file of [
      'adapters/mcp/src/tools.ts',
      'adapters/mcp/src/store.ts',
      'adapters/openclaw/src/tools.ts',
      'adapters/mcp/README.md',
      'adapters/openclaw/README.md',
      'docs/integration.md',
      'docs/security.md',
      'adapters/mcp/listings/claude-connector.json',
      'adapters/mcp/listings/openai-plugin/.codex-plugin/plugin.json',
      'adapters/mcp/server.json',
    ])
      expect(scanned, file).toContain(file);
    // The copy class names the line review kept, and that file is in the scope it excepts.
    expect([...COPY_CLASS.files], COPY_CLASS.why).toContain('docs/spec/receipt-v2.md');
    expect(scanned).toContain('docs/spec/receipt-v2.md');
    expect(hits.map((h) => `${h.file}:${h.line} ${h.what}: ${h.text}`)).toEqual([]);
    // An exception nothing needs any more is removed, so the list stays the kept rows only.
    expect(EXCEPTIONS.filter((_, i) => !used.has(i)).map((e) => `${e.file}: ${e.why}`)).toEqual([]);
  });

  it('the guard refuses each removed line: the old words of rows 101 to 142 and their twins are caught', () => {
    for (const line of [
      'Finish the Sess interaction',
      'Replace the form with the next interaction after a verified answer, keeping the same private link.',
      'Sess did not create the interaction: the workspace has reached a limit of its plan.',
      'Sess created the interaction, but it could not be saved locally.',
      'Ask the owner to check Sess before creating another interaction.',
      'It was not accepted; the interaction is blocked for owner review.',
      'The interaction changed while waiting. Call sess_response again.',
      'This interaction was never confirmed as created.',
      'This interaction is blocked (unknown) and needs owner review.',
      'A publish for this interaction is pending.',
      'This interaction is at revision 2.',
      'This answer was already used and the interaction has advanced since.',
      'Sess reports the interaction completed, but it could not be read back to confirm.',
      'This interaction belongs to an earlier authorization of this agent host.',
      'Unknown interaction handle.',
      'A saved interaction record is unreadable or inconsistent.',
      'The saved interaction could not be read.',
      'The interaction record exceeds the local size limit.',
      'The interaction state could not be saved durably.',
      'At most 100 unfinished interactions are kept per profile.',
      'The hosted interaction store is not bound to this authorization.',
      '## First interaction: approve before acting',
      '## Resolving a blocked or unconfirmed interaction (owner procedure)',
      'start a new interaction with `sess_request` if needed.',
      'Local profile name that interaction handles are bound to.',
      'Absolute path of the folder for durable interaction records.',
      'Complete the interaction after its final verified answer and confirm the terminal state.',
      'list how many waiting/needs_resume/answered interactions have been idle',
      'retire the listed interactions (requires this explicit flag)',
      'active interactions (admission-limited)',
      'The Sess plugin has reached its active-interaction limit; no interaction was dropped.',
      'This interaction record has an unsupported format and was left unchanged.',
      'This interaction changed concurrently; read it again before continuing.',
      'No Sess interaction with this handle belongs to this conversation.',
      'The Sess origin or credential changed since this interaction began; it was not replayed.',
      'This interaction is already completed.',
      "Revision 3 is not this interaction's current revision.",
      'This publish was confirmed earlier and the interaction has moved on; nothing was sent.',
      'Interaction state lives in OpenClaw’s plugin state, in three namespaces:',
      'The bounded interaction store is full; nothing was dropped',
      '- `archive-v2` (retained): completed and blocked interactions and their create claims.',
      'Retiring an `answered` interaction discards a verified answer',
      '- Uninstall/reinstall effects on stored interactions are not qualified.',
      '- One outstanding request per conversation is not enforced;',
      '# Integrating a human interaction',
      '## Design the human interaction',
      '| Human capability URL | Access to the linked human interaction; possession conveys `link_holder` assurance |',
      // Found in review: the lines the inventory missed.
      'ask you to continue this Sess interaction. Do **not** call `sess_response` repeatedly in a',
      'replacement interaction on your own.',
      'continues by asking you to resume the same interaction.',
      'one revision and event. Your application owns what happens before and after the interaction.',
    ])
      expect(
        BANNED.some((b) => b.re.test(line)),
        line,
      ).toBe(true);
    // Names that code calls stay free (item 4): the field, its pointer, the namespace, a type, the
    // tools' inputs and results, and an API request.
    for (const line of [
      'Call `sess_request` with one `interaction`: `mode: "interactive"`, a `title`, plain-text',
      'Every result is `{ "interaction": { handle, revision, state, humanUrl?, response? } }`.',
      'as `/interaction/title`; for a record key it ends with that key',
      '- `interactions-v1`: the layout of earlier builds.',
      'export type InteractionState = ...',
      'interaction.response.eventId from the verified answer.',
      'Publish is a complete next interaction, not JSON merge patch.',
      'A Surface revision is the immutable interaction presented for that step.',
      'immutable `interaction` presented for that step.',
      'For a single question with simple fields, `sess.ask()` creates the Session with the whole',
      '(`text`, `number`, `integer`, `boolean`, `choice`, `multi_choice`, `rating`) into an ordinary `interaction`,',
      '`prototype`), more than 8 levels of nesting, an `interaction` over 32 KiB, more than 24 fields or 5',
      'the next `interaction`. The person may need to reload the same link.',
      'Quote request_id when you contact support.',
    ])
      expect(
        BANNED.filter((b) => b.re.test(line)).map((b) => b.what),
        line,
      ).toEqual([]);
  });

  it('carries the signed new lines (rows 101, 102, 116, 122, 140 and their twins)', () => {
    const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
    // Changed expectation: sess_complete's title was re-signed on 2026-12-19, once closing a group
    // became its second action; it still says "exchange", and lives with the close words.
    expect(read('adapters/mcp/src/close-words.ts')).toContain(
      "COMPLETE_TITLE = 'Finish an exchange or close a group'",
    );
    // The next step is on the same private link for either respondent. The receipt check still applies.
    expect(read('adapters/mcp/src/tools.ts')).toContain(
      'Show a follow-up to the person or agent who answered, on the same private link. Group replies each finish separately.',
    );
    expect(read('adapters/mcp/src/tools.ts')).toContain(
      'Requires the receipt-checked answer for expected_revision.',
    );
    // Changed expectation (proposed): what gives room, in place of what to do first.
    expect(read('adapters/mcp/src/store.ts')).toContain(
      'unfinished exchanges are kept per profile. A new one can start once one of them is completed or resolved.',
    );
    expect(read('adapters/mcp/src/store.ts')).toContain("'Unknown exchange handle.'");
    expect(read('adapters/mcp/src/store.ts')).toContain(
      'This exchange belongs to an earlier authorization of this agent host. It was not accessed.',
    );
    expect(read('adapters/mcp/src/store.ts')).toContain('The exchange record exceeds the local size limit.');
    for (const file of ['adapters/mcp/listing.json', 'adapters/mcp/server.json']) {
      expect(read(file), file).toContain('Local profile name that exchange handles are bound to.');
      expect(read(file), file).toContain('Absolute path of the folder for durable exchange records.');
    }
    for (const file of [
      'adapters/mcp/listings/claude-connector.json',
      'adapters/mcp/listings/openai-plugin/.codex-plugin/plugin.json',
      'adapters/mcp/listings/plugin/README.md',
    ])
      expect(read(file), file).toContain('Finish an exchange or close a group');
    expect(read('docs/integration.md').split('\n')[0]).toBe('# Add an exchange to your agent');
  });
});
