#!/usr/bin/env node
// Generates and validates the listing artifacts from one source: listing.json, package.json and the
// built tool definitions (dist/tools.js). Usage: node scripts/listing.mjs write|check
// Generation and validation are not submission, and a submission is not an accepted listing.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import {
  COPIED_DEPLOYMENT,
  readRepository,
  skillPath,
  webSkillProblems,
} from '../../../scripts/check-skill.mjs';

export const LISTING_SCHEMA = 'sess-mcp-listing/1';
/**
 * Claude's directory: `.claude-plugin/` with its own inline server, the README, the signed skills
 * and its one declared icon. Nothing in it names another provider's server: Claude's directory
 * validation restricts another provider's server configuration there.
 */
export const PLUGIN_DIR = 'listings/plugin';
/**
 * The icons every other store takes. They sit beside Claude's directory, not in it: that directory
 * accepts no image or font in a new plugin but its declared icon (checkClaudeImages).
 */
export const ASSETS_DIR = 'listings/assets';
/**
 * Cursor's plugin, the root of its public repository: `.cursor-plugin/plugin.json` with its own
 * inline server, the README, and byte copies of the signed skills and the icons (bundleCopies).
 */
export const CURSOR_DIR = 'listings/cursor-plugin';
/**
 * OpenAI's bundle (ChatGPT and Codex), in OpenAI's documented Codex format: its
 * .codex-plugin/plugin.json and its .mcp.json, the one that carries OpenAI's OAuth extension, beside
 * byte copies of the signed skills and the icons it names (openaiCopies). It has no root plugin.json
 * or mcp.json: a root plugin.json takes precedence over the Codex one, and a root mcp.json belongs to
 * the other format. One name, here; providers.agentPlugin.output must equal it.
 */
export const OPENAI_DIR = 'listings/openai-plugin';
const OPENAI_MANIFEST = `${OPENAI_DIR}/.codex-plugin/plugin.json`;
const OPENAI_SERVERS = `${OPENAI_DIR}/.mcp.json`;
/**
 * The Claude plugin uses the 85% mark. Its source sits outside the bundle so the
 * manifest's existing path and the shared assets for other listings stay stable.
 */
const CLAUDE_ICON_SOURCE = 'listings/claude-plugin-85.png';
const CLAUDE_ICON = `${PLUGIN_DIR}/.claude-plugin/icon.png`;
const PRINT_WIDTH = 110;

// Words that must not appear in any listing, and claims
// that overstate what a receipt or the product does. Matched case-insensitively on word starts.
export const FORBIDDEN_WORDS = [
  /\bmarketplaces?\b/i,
  /\bdirector(y|ies)\b/i,
  /\bapp ?stores?\b/i,
  /\bcatalog/i,
];
export const OVERCLAIMS = [
  /\bguarantee/i,
  /\bidentit(y|ies)\b/i,
  /\bproo(f|fs)\b/i,
  /\bproves?\b/i,
  /\bforever\b/i,
  /\bofficial\b/i,
  /\bendorse/i,
  /\bblockchain\b/i,
  /\bon-chain\b/i,
];
// Pricing, plans and promotions. OpenAI's guidelines forbid advertising "pricing, subscriptions,
// free trials, discounts, or promotions" and promoting upgrades; no listing carries them, except the
// one approved line in Claude's three texts (copy.claudeFreePlan).
export const PRICING_WORDS = [
  /\bpric(e|es|ed|ing)\b/i,
  /\bsubscri(be|bes|bed|ption|ptions)\b/i,
  /\btrials?\b/i,
  /\bupgrad(e|es|ed|ing)\b/i,
  /\bdiscounts?\b/i,
  /\bpromo(s|tion|tions|tional)?\b/i,
  /\bfree(mium)?\b/i,
  /\bpremium\b/i,
  /\b(paid|pro|team|business|enterprise|starter) (plans?|tiers?)\b/i,
  /[$€£]\s?\d/,
];

/**
 * "Free" said of an inbox's name (not yet taken), never of a price: the two phrases of the signed
 * inbox words, "Find a free name for it" and "If the user's name is not free". Only these are set
 * aside before the pricing scan; any other "free" fails.
 */
export const NAME_IS_FREE = /\ba free name\b|\bname is not free\b/gi;

/** A review case's denial, set aside before the overclaim scan; any other "identity" fails. */
const NO_IDENTITY_CLAIM = /\bmakes no claim about the identity of the respondent\b/gi;

// Documented submission limits (https://developers.openai.com/apps-sdk/deploy/submission.md and
// app-submission-guidelines.md, read 2026-10-23; the five-and-three case rule re-read 2026-12-15).
// No published JSON schema covers
// extensions.com.openai.
const OPENAI = {
  displayName: 30,
  shortDescription: 30,
  longDescription: 4000,
  developerName: 80,
  capabilities: { count: 20, length: 120 },
  defaultPrompt: { count: 3, length: 128 },
  url: 1024,
  positive: 5,
  negative: 3,
  // "Do not append “MCP,” “MCP Server,” or “Plugin” to a company or product name."
  nameSuffix: /\b(mcp|plugin)\b/i,
};

// Anthropic's connector submission form (https://claude.com/docs/connectors/building/submission.md,
// read 2026-10-23 and 2026-12-28): "server name up to 100 characters, one-liner up to 200 characters, description
// up to 2,000 characters, one to five categories, documentation URL, privacy policy URL, support
// contact". No published schema.
const CLAUDE = { name: 100, oneLiner: 200, description: 2000, categories: { min: 1, max: 5 }, icon: 512 };

/**
 * What the connector's description may say the connection does, and the tools each needs: a sentence
 * about something the catalog no longer offers fails the check.
 */
const CONNECTOR_CLAIMS = [
  [/\bread and answer Sess links\b/i, ['sess_read_link', 'sess_answer']],
  [/\binbox(es)?\b/i, ['sess_inbox', 'sess_response']],
  [/\bconnect an agent\b|\bshare a public address\b/i, ['sess_agent']],
  [/\bstart the run\b/i, ['sess_answer']],
  [/\binspect another agent\b/i, ['sess_read_link']],
  [/\bcheck a Sess receipt\b/i, ['sess_verify']],
  [/\bexport\b/i, ['sess_receipts', 'sess_export_receipts']],
  // The published description's own phrases.
  [/\banswer links\b/i, ['sess_read_link', 'sess_answer']],
  [/\bread a private link\b/i, ['sess_read_link', 'sess_answer']],
  [/\bconnect your own agent\b/i, ['sess_agent']],
  [/\brun it privately\b/i, ['sess_invoke']],
  [/\bcancel a run\b/i, ['sess_invoke']],
  [/\bcheck its status\b/i, ['sess_read_run']],
  [/\binspect an agent\b/i, ['sess_read_link']],
  [/\bcheck a receipt file\b/i, ['sess_verify']],
  [/\bsend a receipt record\b/i, ['sess_verify_record']],
];
/** A number of tools said in words or digits, up to twenty. */
const NUMBER_WORDS =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(
    ' ',
  );
const TOOL_COUNT = new RegExp(`\\b(\\d+|${NUMBER_WORDS.join('|')}) tools?\\b`, 'gi');

// Listing icons: OpenAI and Claude take a square PNG of at least 48x48; the MCP Registry takes any
// size its `sizes` names, over HTTPS; Cline asks for a 400x400 PNG
// (https://github.com/cline/mcp-marketplace, read 2026-10-28).
const ICON = { min: 48, cline: 400 };
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Every listing names the production hosted endpoint, never a preview or local one. */
export const PRODUCTION_REMOTE = 'https://mcp.sess.si/mcp';

// ---------------------------------------------------------------------------------------------
// Prettier-compatible JSON (objects expanded, primitive arrays inline when they fit), so the
// checked-in artifacts pass the repository's format check without running Prettier here.

export function formatJson(value) {
  return `${emit(value, 0, 0)}\n`;
}

function emit(value, indent, prefix, trailing = 0) {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    // A schema's examples can include arrays of choices. Keep short nested arrays inline too.
    const primitive = (v) => v === null || typeof v !== 'object';
    if (value.every((v) => primitive(v) || (Array.isArray(v) && v.every(primitive)))) {
      const inline = `[${value.map((v) => emit(v, 0, 0)).join(', ')}]`;
      if (prefix + inline.length + trailing <= PRINT_WIDTH) return inline;
    }
    const pad = ' '.repeat(indent + 2);
    const items = value.map((v, i) => pad + emit(v, indent + 2, indent + 2, i < value.length - 1 ? 1 : 0));
    return `[\n${items.join(',\n')}\n${' '.repeat(indent)}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined);
    if (keys.length === 0) return '{}';
    const pad = ' '.repeat(indent + 2);
    const items = keys.map((k, i) => {
      const head = `${pad}${JSON.stringify(k)}: `;
      return head + emit(value[k], indent + 2, head.length, i < keys.length - 1 ? 1 : 0);
    });
    return `{\n${items.join(',\n')}\n${' '.repeat(indent)}}`;
  }
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------------------------
// Generation

/**
 * Every scope the catalog's tools name (inputs.tools, from src/tools.ts TOOL_CATALOG), in catalog
 * order. Used three times: the scopes in Claude's connector submission form (claude-connector.json),
 * the grant whose full hosted list the form and the plugin evals show (inputs.hosted), and the
 * baseScopes of OpenAI's server file (openaiAuth). No plugin manifest declares it.
 */
export const toolScopes = (tools) => [...new Set(tools.flatMap((t) => t.scopes ?? []))];

/** The catalog's entries as the generator reads them: each tool with its scopes and listing rule. */
export const catalogTools = (catalog) =>
  catalog.map((e) => ({ ...structuredClone(e.tool), scopes: [...e.scopes], listedWith: e.listedWith }));

/** The permission every connection holds: a tool with no listedWith needs nothing more. */
const BASE_PERMISSION = 'sess:interact';

/**
 * The connector form's tools, one row each, in catalog order: what a hosted connection holding every
 * permission lists (inputs.hosted, from src/http.ts hostedTools), with the permission that lists it.
 * A description is the server's own, never written here. A parameter with no description of its own
 * (its fields carry them) is named without one.
 */
const toolRows = ({ tools, hosted }) =>
  hosted.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    permission: tools.find((entry) => entry.name === t.name)?.listedWith ?? BASE_PERMISSION,
    readOnlyHint: t.annotations.readOnlyHint,
    destructiveHint: t.annotations.destructiveHint,
    idempotentHint: t.annotations.idempotentHint,
    openWorldHint: t.annotations.openWorldHint,
    parameters: Object.entries(t.inputSchema?.properties ?? {}).map(([name, schema]) =>
      defined({ name, description: schema.description }),
    ),
  }));

const url = (entry) => (entry && typeof entry.value === 'string' ? entry.value : undefined);
const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));

/** The committed icon PNGs (`icons.files`), none while `icons.value` is null. */
const iconFiles = (listing) => (listing.icons.value === null ? [] : (listing.icons.files ?? []));
/** The primary listing icon (the largest) and the small one (the smallest). */
const primaryIcon = (listing) => [...iconFiles(listing)].sort((a, b) => b.size - a.size)[0];
const smallIcon = (listing) => [...iconFiles(listing)].sort((a, b) => a.size - b.size)[0];
/**
 * Where a committed file sits in a bundle, relative to the bundle's root: a file of Claude's
 * directory at its own place, an icon of ASSETS_DIR in the bundle's assets/. Undefined for any other.
 */
const placeInBundle = (path) => {
  if (path.startsWith(`${PLUGIN_DIR}/`)) return path.slice(PLUGIN_DIR.length + 1);
  if (path.startsWith(`${ASSETS_DIR}/`)) return `assets/${path.slice(ASSETS_DIR.length + 1)}`;
  return undefined;
};
/** A plugin-bundle file as the ./-prefixed path relative to its bundle's root (placeInBundle). */
const bundlePath = (file) => {
  const place = file && placeInBundle(file.path);
  return place && `./${place}`;
};
/** The HTTPS URL of a committed icon: the published site's versioned icon directory. */
const iconUrl = (listing, file) =>
  `${new URL(listing.homepage).origin}/assets/icons/${listing.icons.source?.iconSetVersion}/${basename(file.path)}`;
/** The name every icon's source carries: what the files are, not where they were made. */
const ICON_SOURCE_NAME = 'the Sess logo masters';
/**
 * Whether an icon source is exactly { name, iconSetVersion } plus the keys allowed: the Sess
 * logo masters, at a 12-hex icon set version, every other allowed key a string, and the
 * required ones present. Any other key (a repository, a commit, a generator) is refused. The
 * committed PNGs are checked by size and SHA-256 alone.
 */
const iconSource = (source, optional = [], required = []) =>
  source !== null &&
  typeof source === 'object' &&
  !Array.isArray(source) &&
  source.name === ICON_SOURCE_NAME &&
  typeof source.iconSetVersion === 'string' &&
  /^[0-9a-f]{12}$/.test(source.iconSetVersion) &&
  required.every((k) => typeof source[k] === 'string') &&
  Object.keys(source).every(
    (k) =>
      k === 'name' ||
      k === 'iconSetVersion' ||
      ((optional.includes(k) || required.includes(k)) && typeof source[k] === 'string'),
  );

export function cursorDeeplink(name, config) {
  const encoded = Buffer.from(JSON.stringify(config), 'utf8').toString('base64');
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(name)}&config=${encodeURIComponent(encoded)}`;
}

/**
 * Whether server.json lists the npm stdio package. `providers.mcpRegistry.npmPackage.status` is
 * `listed` or `deferred` (remote-only entry); nothing else is accepted.
 */
export function registryListsPackage(listing) {
  const status = listing.providers.mcpRegistry.npmPackage?.status;
  if (status !== 'listed' && status !== 'deferred')
    throw new Error('providers.mcpRegistry.npmPackage.status must be listed or deferred');
  return status === 'listed';
}

function serverJson({ listing, manifest }) {
  const registry = listing.providers.mcpRegistry;
  return {
    $schema: registry.schema.id,
    name: listing.registryName,
    title: listing.displayName,
    description: listing.copy.registry,
    websiteUrl: listing.homepage,
    repository: listing.repository,
    // In step with the package on every release candidate (2026-10-20): package.json's
    // exact version, for the server and the package; never a dist-tag.
    version: manifest.version,
    icons: listing.icons.value ?? undefined,
    // Remote-only while the npm package is deferred: the registry then cross-checks no published
    // package's mcpName, so the published @sess.si/mcp keeps its identity unchanged.
    packages: registryListsPackage(listing)
      ? [
          {
            registryType: 'npm',
            registryBaseUrl: 'https://registry.npmjs.org',
            identifier: manifest.name,
            version: manifest.version,
            runtimeHint: listing.stdio.runtimeHint,
            transport: { type: 'stdio' },
            environmentVariables: listing.stdio.environmentVariables,
          },
        ]
      : undefined,
    remotes: [{ type: listing.remote.type, url: listing.remote.url }],
  };
}

/**
 * OpenAI's plugin manifest in its Codex format (.codex-plugin/plugin.json): `interface` at the root,
 * `review` and `publication` under extensions.com.openai, and no $schema.
 */
function codexPluginJson({ listing, manifest, tools }) {
  const openai = listing.providers.agentPlugin.openai;
  // A negative case is a request the plugin should not act on; its expected_behavior is the expected
  // refusal or safe fallback.
  const cases = (list, positive) =>
    list.map((c) =>
      defined({
        description: c.description,
        prompt: c.prompt,
        tools_triggered: positive ? c.tools.join(', ') : undefined,
        expected_behavior: c.expected_behavior,
      }),
    );
  return {
    name: listing.name,
    version: manifest.version,
    description: listing.copy.registry,
    author: { name: listing.publisher.name, url: listing.publisher.url },
    homepage: listing.homepage,
    license: listing.license,
    keywords: listing.copy.keywords,
    skills: './skills/',
    mcpServers: './.mcp.json',
    interface: defined({
      displayName: listing.displayName,
      shortDescription: listing.copy.short,
      longDescription: longFor(listing.copy, 'ChatGPT'),
      developerName: openai.developerName,
      category: openai.category,
      capabilities: tools.map((t) => t.title),
      websiteURL: url(listing.urls.website),
      supportURL: url(listing.urls.support),
      privacyPolicyURL: url(listing.urls.privacy),
      termsOfServiceURL: url(listing.urls.terms),
      defaultPrompt: listing.copy.defaultPrompts,
      // OpenAI: brandColor for the light theme, brandColorDark for the dark one.
      brandColor: openai.brandColor ?? undefined,
      brandColorDark: openai.brandColorDark ?? undefined,
      // OpenAI: logo is the primary listing icon, composerIcon the composer's; both ./ paths in
      // the bundle, square and at least 48x48.
      composerIcon: bundlePath(smallIcon(listing)),
      logo: bundlePath(primaryIcon(listing)),
    }),
    extensions: {
      'com.openai': {
        review: defined({
          test_cases: { positive: cases(openai.positive, true), negative: cases(openai.negative, false) },
          demo_recording_url: openai.demoRecordingUrl ?? undefined,
          commerce: false,
        }),
        publication: { release_notes: listing.copy.releaseNotes },
      },
    },
  };
}

// Cursor's plugin manifest (.cursor-plugin/plugin.json) for the public repository the owner pushes
// (providers.cursorPlugin.repository, the bundle at its root). One key per line, every value inline:
// the layout of the file submitted on 2026-11-06. A list of plain values too long for one line takes
// one value per line, as Prettier writes it (Claude's keywords). An object too long for one line
// opens, a key per line, the same way, as Prettier writes it (each manifest's server with its marker).
function formatFlatJson(value) {
  const inline = (v) => {
    if (Array.isArray(v)) return `[${v.map(inline).join(', ')}]`;
    if (v !== null && typeof v === 'object')
      return `{ ${Object.entries(v)
        .map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`)
        .join(', ')} }`;
    return JSON.stringify(v);
  };
  const line = (k, v, indent, trailing) => {
    const head = `${indent}${JSON.stringify(k)}: `;
    if (head.length + inline(v).length + trailing <= PRINT_WIDTH || v === null || typeof v !== 'object')
      return head + inline(v);
    if (Array.isArray(v)) {
      if (!v.every((x) => x === null || typeof x !== 'object')) return head + inline(v);
      return `${head}[\n${v.map((x) => `${indent}  ${JSON.stringify(x)}`).join(',\n')}\n${indent}]`;
    }
    return `${head}${block(v, `${indent}  `)}`;
  };
  const block = (object, indent) => {
    const keys = Object.keys(object).filter((k) => object[k] !== undefined);
    const lines = keys.map((k, i) => line(k, object[k], indent, i < keys.length - 1 ? 1 : 0));
    return `{\n${lines.join(',\n')}\n${indent.slice(2)}}`;
  };
  return `${block(value, '  ')}\n`;
}

/**
 * The connection marker on a bundle's hosted server entry: one
 * constant header, remote.bundleHeader.name, with that bundle's own value
 * (providers.<bundle>.bundleValue). It only labels the connection for the metrics count; it is never
 * a credential, and the URL stays the canonical remote address, with no query. Only Cursor's bundle
 * declares it: the Claude app refuses a custom header name it has not approved.
 */
const bundleHeaders = (listing, provider) => ({
  [listing.remote.bundleHeader.name]: listing.providers[provider].bundleValue,
});

/**
 * A bundle's copy.runsLine: whole for a bundle that declares a marker value, and without
 * copy.markerSentences (and the one space after them) for a bundle that sends no header.
 */
const bundleRunsLine = ({ copy, providers }, provider) =>
  providers[provider].bundleValue === undefined
    ? copy.runsLine?.replace(`${copy.markerSentences} `, '')
    : copy.runsLine;

function cursorPluginJson({ listing, manifest }) {
  const cursor = listing.providers.cursorPlugin;
  return {
    name: listing.name,
    version: manifest.version,
    description: listing.copy.registry,
    author: { name: listing.publisher.name },
    homepage: listing.homepage,
    repository: cursor.repository,
    license: listing.license,
    keywords: cursor.keywords,
    // Bundle-relative paths, without the ./ on the logo, as submitted.
    logo: bundlePath(primaryIcon(listing))?.slice(2),
    // Its own server, inline, so that its marker is Cursor's alone: until 0.10.0 this manifest named
    // the mcp.json OpenAI's manifest read too. OpenAI's .mcp.json carries no marker.
    mcpServers: {
      [listing.name]: {
        type: listing.remote.type,
        url: listing.remote.url,
        headers: bundleHeaders(listing, 'cursorPlugin'),
      },
    },
  };
}

// Claude Code's plugin manifest (.claude-plugin/plugin.json) for Anthropic's plugin directory, in the
// same bundle and the same flat layout as Cursor's. Only listing.json's words: the display name and
// Claude's own signed description and keywords (providers.claudePlugin, for this manifest only:
// every other file keeps the one-liner and the shared keywords, and checkOneSource holds both). It
// declares its own server inline: the remote URL with the type providers.claudePlugin.serverType
// (http; Anthropic's pre-submission checklist asks a remote server for http, sse or ws), and no
// header: the Claude app refuses a custom header name it has not approved. OpenAI's .mcp.json names
// no type and carries no header. skills/ is found by convention and needs no key.
function claudePluginJson({ listing, manifest }) {
  return {
    name: listing.name,
    displayName: listing.displayName,
    version: manifest.version,
    // The opening product paragraph on one line, then the free-plan line.
    description: `${listing.providers.claudePlugin.description} ${listing.copy.claudeFreePlan}`,
    author: { name: listing.publisher.name, url: listing.publisher.url },
    homepage: listing.homepage,
    repository: listing.repository.url,
    license: listing.license,
    keywords: listing.providers.claudePlugin.keywords,
    icon: bundlePath({ path: CLAUDE_ICON }),
    privacyPolicyUrl: url(listing.urls.privacy),
    mcpServers: {
      [listing.name]: {
        type: listing.providers.claudePlugin.serverType,
        url: listing.remote.url,
      },
    },
  };
}

/**
 * OpenAI's auth declaration for the one remote server (providers.agentPlugin.openaiAuth), from the
 * hosted server's OAuth facts (remote.auth). The packaging layer only: no other manifest carries it.
 * `client` (and dcr's registrationUrl) only once an owner has chosen the mode. `baseScopes`, the
 * scopes OpenAI includes on every OAuth request, is every scope the catalog's tools name (toolScopes).
 * It decides only what the host asks for; the server grants what the person allows.
 */
export function openaiAuth(listing, tools) {
  const auth = listing.remote.auth;
  const mode = listing.providers.agentPlugin.openaiAuth?.clientMode ?? null;
  return defined({
    type: auth.type,
    authorizationUrl: auth.authorizationEndpoint,
    tokenUrl: `${auth.issuer}${auth.tokenPath}`,
    registrationUrl: mode === 'dcr' ? `${auth.issuer}${auth.registrationPath}` : undefined,
    resource: listing.remote.url,
    client: mode === null ? undefined : { mode },
    baseScopes: toolScopes(tools),
  });
}

/** The Codex format's server file (.mcp.json): no $schema and no transport type. */
function codexMcpJson({ listing, tools }) {
  return {
    mcpServers: {
      [listing.name]: {
        url: listing.remote.url,
        extensions: { 'com.openai': { auth: openaiAuth(listing, tools) } },
      },
    },
  };
}

const hintLine = (t) => {
  const a = t.annotations;
  const notes = [a.readOnlyHint ? 'read-only' : 'writes'];
  if (a.destructiveHint) notes.push('cannot be undone');
  if (a.idempotentHint) notes.push('safe to repeat');
  // A tool listed only on a connection holding its own permission says so (signed 2026-12-15).
  // sess_verify has no scope of its own but is listed only where the connection can check a
  // receipt (src/tools.ts listedTools, `verifying`); its line says so in the signed wording.
  // sess_verify_record likewise (`verifying` and `checkingRecords`), in the same words (signed 2026-12-24).
  const listed = t.listedWith
    ? `; listed only where the connection allows \`${t.listedWith}\``
    : t.name === 'sess_verify' || t.name === 'sess_verify_record'
      ? '; listed only where your Sess connection offers it'
      : '';
  return `- \`${t.name}\`: ${t.title} (${notes.join(', ')}${listed})`;
};

/** The shared long description with a host's own name wherever it says "your agent". */
const longFor = (copy, host) => copy.long.replace(/\byour agent\b/gi, host);
/** The host each plugin README names. */
const README_HOST = { claudePlugin: 'Claude', cursorPlugin: 'Cursor' };
/**
 * A Claude long description with the free-plan line (copy.claudeFreePlan) as its own paragraph, after
 * the one-liner and the opening product paragraph.
 */
const withFreePlan = (listing, text) =>
  text.split('\n\n').toSpliced(2, 0, listing.copy.claudeFreePlan).join('\n\n');
/** What each plugin README opens with: the long description, Claude's with its free-plan line. */
const readmeOpening = (listing, provider) => {
  const long = longFor(listing.copy, README_HOST[provider]);
  return provider === 'claudePlugin' ? withFreePlan(listing, long) : long;
};
/** The only generated files that carry the free-plan line. */
const freePlanFiles = (listing) => [
  listing.providers.claudeConnector.output,
  listing.providers.claudePlugin.output,
  `${PLUGIN_DIR}/README.md`,
];

function pluginReadme({ listing, tools }, provider) {
  const docs = url(listing.urls.docs);
  const support = url(listing.urls.support);
  return [
    `# ${listing.displayName}`,
    '',
    // The long description, then what the plugin runs as its own paragraph just before Connect.
    readmeOpening(listing, provider),
    '',
    bundleRunsLine(listing, provider),
    '',
    '## Connect',
    '',
    `- Server URL: \`${listing.remote.url}\` (Streamable HTTP).`,
    ...(docs ? [`- Setup for each agent host: ${docs}`] : []),
    '',
    // Three prompts to start with, after Connect and before Tools.
    '## Try it',
    '',
    ...listing.copy.tryIt.map((prompt) => `- "${prompt}"`),
    '',
    '## Tools',
    '',
    // The short question first, then the rest in tools.ts order.
    ...[...tools.filter((t) => t.name === 'sess_ask'), ...tools.filter((t) => t.name !== 'sess_ask')].map(
      hintLine,
    ),
    '',
    '## Help',
    '',
    ...(support ? [`- Support: ${support}`] : []),
    `- License: ${listing.license}`,
    '',
  ].join('\n');
}

/** The bundle's skills (`providers.agentPlugin.skills.files`): committed signed bytes, not generated. */
export const skillFiles = (listing) => listing.providers.agentPlugin.skills?.files ?? [];
/**
 * OpenAI's byte copies, [from, to]: each signed skill of Claude's directory at the same place under
 * OPENAI_DIR, and each committed icon of ASSETS_DIR in its assets/, so that the bundles carry one
 * source's bytes. Written by `write`, compared byte for byte by `check`; never edited by hand.
 */
export const openaiCopies = (listing) => copiesInto(listing, OPENAI_DIR);
/** Cursor's byte copies, [from, to], made the same way into CURSOR_DIR. */
export const cursorCopies = (listing) => copiesInto(listing, CURSOR_DIR);
/** Every byte copy of both other bundles. */
export const bundleCopies = (listing) => [...openaiCopies(listing), ...cursorCopies(listing)];
function copiesInto(listing, dir) {
  return [...skillFiles(listing), ...iconFiles(listing)]
    .map((f) => f.path)
    .filter((path) => placeInBundle(path) !== undefined)
    .map((from) => [from, `${dir}/${placeInBundle(from)}`]);
}

/** A skill's prose: its text without fenced code blocks (examples are data, not listing copy). */
const skillProse = (text) => text.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, '');

/**
 * The bundle's skills, as signed: each listed file exists at skills/<name>/SKILL.md and has its
 * recorded SHA-256; its header holds `name` and `description` only, the name its folder's
 * (kebab-case, at most 64 characters) and the description 1-1024 characters; every `sess_*` tool
 * it names is one of the server's; and its prose (fenced examples aside) passes the listing word
 * scan. The examples are checked against the
 * connector's validator in tests/plugin-skills.test.ts.
 * @param {(path: string) => Uint8Array | undefined} read the bytes at a path relative to adapters/mcp
 * @returns {string[]} errors
 */
export function checkSkillFiles(listing, toolNames, read) {
  const errors = [];
  const files = skillFiles(listing);
  if (files.length === 0) errors.push('providers.agentPlugin.skills.files must list the bundle’s skills');
  const names = new Set();
  for (const skill of files) {
    const path = `${PLUGIN_DIR}/skills/${skill.name}/SKILL.md`;
    if (skill.path !== path) errors.push(`skill ${skill.name}: path must be ${path}`);
    if (names.has(skill.name)) errors.push(`skill ${skill.name} is listed twice`);
    names.add(skill.name);
    const bytes = read(path);
    if (!bytes) {
      errors.push(`${path} is missing`);
      continue;
    }
    if (sha256(bytes) !== skill.sha256)
      errors.push(
        `${path} does not match its signed SHA-256; the skills are committed byte for byte as signed`,
      );
    const text = Buffer.from(bytes).toString('utf8');
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
    const header = (front?.[1] ?? '').split('\n');
    const field = (key) =>
      header.length === 2 && header[key === 'name' ? 0 : 1].startsWith(`${key}: `)
        ? header[key === 'name' ? 0 : 1].slice(key.length + 2)
        : undefined;
    const name = field('name');
    const description = field('description');
    if (name === undefined || description === undefined)
      errors.push(`${path}: the header must hold name and description only`);
    if (
      name !== undefined &&
      (name !== skill.name || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64)
    )
      errors.push(`${path}: frontmatter name must be the kebab-case folder name`);
    if (description !== undefined && (description.length === 0 || description.length > 1024))
      errors.push(`${path}: description must be 1-1024 characters`);
    for (const tool of new Set([...text.matchAll(/`(sess_[a-z_]+)`/g)].map((m) => m[1])))
      if (!toolNames.includes(tool)) errors.push(`${path} names unknown tool ${tool}`);
    errors.push(...scanText(path, skillProse(text)));
  }
  return errors;
}

function cursorInstall({ listing, manifest }) {
  const remote = { url: listing.remote.url };
  const stdio = {
    command: 'npx',
    args: ['-y', `${manifest.name}@${manifest.version}`],
    env: { SESS_API_KEY: '${env:SESS_API_KEY}' },
  };
  return {
    about:
      'Cursor MCP install links generated from listing.json. The config never contains a secret: the key is read from the environment. Generation is not qualification.',
    source: listing.providers.cursorInstall.source,
    entries: [
      {
        name: listing.name,
        transport: listing.remote.type,
        // Cursor's own status: another host's qualifying run says nothing about Cursor.
        status: listing.providers.cursorInstall.remoteStatus,
        config: remote,
        deeplink: cursorDeeplink(listing.name, remote),
      },
      {
        name: listing.name,
        transport: 'stdio',
        status: listing.stdio.status,
        config: stdio,
        deeplink: cursorDeeplink(listing.name, stdio),
      },
    ],
  };
}

function claudeConnector(inputs) {
  const { listing, tools } = inputs;
  const provider = listing.providers.claudeConnector;
  const icon = primaryIcon(listing);
  return defined({
    about:
      "Values for Anthropic's connector submission form, generated from listing.json. There is no published schema; listing.mjs checks the documented requirements. Generation is not submission.",
    // What must be true before the owner enters these values; never a field of the form.
    owner: provider.ownerHold,
    name: listing.displayName,
    oneLiner: listing.copy.oneLiner,
    // This form's own words and categories: no other host's file carries them (checkOneSource).
    description: withFreePlan(listing, provider.description),
    categories: provider.categories,
    serverUrl: listing.remote.url,
    transport: listing.remote.type,
    status: provider.remoteStatus,
    authentication: {
      type: listing.remote.auth.type,
      authorizationServer: listing.remote.auth.issuer,
      scopes: toolScopes(tools),
      clientRegistration: listing.remote.auth.clientRegistration,
    },
    websiteUrl: url(listing.urls.website),
    documentationUrl: url(listing.urls.docs),
    privacyPolicyUrl: url(listing.urls.privacy),
    supportContact: listing.supportContact,
    supportUrl: url(listing.urls.support),
    icon: icon?.path,
    iconUrl: icon && iconUrl(listing, icon),
    tools: toolRows(inputs),
  });
}

/** Marks a draft's note to the owner, so it is never pasted into a form. */
const NOT_FOR_FORM = 'Not for the form:';

/** Every submission draft says who opens it. */
const OWNER_OPENS =
  'The owner opens every fork, pull request, issue and form from their own account; nothing is posted automatically.';

/** The repository URL a store takes: this adapter's directory on master. */
const adapterRepoUrl = (listing, manifest) =>
  `${listing.repository.url}/tree/master/${manifest.repository.directory}`;

/**
 * Cline's "MCP Server Submission" issue form (providers.cline.source), field by field. Only true
 * values are filled in; what is unknown or still to be done is an OWNER: line, and no box is ticked.
 */
function clineIssue({ listing, manifest }) {
  const cline = listing.providers.cline;
  const served = cline.icon?.url;
  return [
    '# Cline submission issue',
    '',
    `Signed text, not opened. Open it only after the ${ICON.cline}x${ICON.cline} icon is merged and deployed and the README-alone install test has passed: ${cline.form}`,
    '',
    OWNER_OPENS,
    '',
    'Every OWNER: line is for the owner to do, then delete. Everything else in the sections below `## Title` goes into the form as written.',
    '',
    '## Title',
    '',
    `\`[Server Submission]: ${listing.displayName}\``,
    '',
    '## GitHub Repository URL',
    '',
    adapterRepoUrl(listing, manifest),
    '',
    '## Logo Image',
    '',
    served ??
      `OWNER: put the URL of the deployed ${ICON.cline}x${ICON.cline} PNG here, after a GET of it returns 200 with image/png. It is not deployed yet. Do not resize another icon.`,
    '',
    '## Installation Testing',
    '',
    '- [ ] I have tested that Cline can successfully set up this server using only the README.md and/or llms-install.md file',
    '',
    'OWNER: run Cline with only the README, record result here. Tick this only after that run passes; it has not been run.',
    '',
    '- [ ] The server is stable and ready for public use',
    '',
    'OWNER: tick this only if you confirm it.',
    '',
    '## Additional Information',
    '',
    listing.copy.oneLiner,
    '',
    `- Hosted server: ${listing.remote.url} (Streamable HTTP; you sign in with your ${listing.displayName} account)`,
    `- npm package: https://www.npmjs.com/package/${manifest.name}, version ${manifest.version} (stdio; needs \`SESS_API_KEY\`)`,
    `- Website: ${url(listing.urls.website)}`,
    `- Docs: ${url(listing.urls.docs)}`,
    `- Support: ${listing.supportContact}`,
    `- License: ${listing.license}`,
    '',
  ].join('\n');
}

/**
 * mcp.so's Remote Server submission form (providers.mcpso.source), field by field. The form as read
 * takes the endpoint URL and a name; any description is listing.json's signed copy, never new
 * words. The publishing option is the review route, with no fee; the tab,
 * sign-in and submitting are OWNER: lines.
 */
/**
 * The mcp.so description: the signed one-liner, then copy.long as
 * drafted. When copy.long already opens with the one-liner, it is not written twice.
 */
function openWithOneLiner(listing) {
  const { oneLiner, long } = listing.copy;
  return long.startsWith(oneLiner) ? [long] : [oneLiner, '', long];
}

/** The note above the mcp.so description, true for whichever form openWithOneLiner wrote. */
function oneLinerNote(listing) {
  const { oneLiner, long } = listing.copy;
  return long.startsWith(oneLiner)
    ? 'the signed one-liner, then the long text as drafted; the long text opens with the one-liner, so it is written once.'
    : 'the signed one-liner, then the long text as drafted.';
}

function mcpsoSubmission({ listing, manifest }) {
  const m = listing.providers.mcpso;
  return [
    '# mcp.so submission',
    '',
    `Unposted draft for the owner's review. Nothing here has been submitted to mcp.so. Fields read from the form's own page on ${m.retrieved} (as served before sign-in): ${m.source}`,
    '',
    OWNER_OPENS,
    '',
    `Every OWNER: line is for the owner to do, then delete. Every line that starts with \`${NOT_FOR_FORM}\` is a note for you, never pasted. Everything else in the sections below \`## Type\` goes into the form as written.`,
    '',
    '## Type',
    '',
    '`Remote Server`',
    '',
    `OWNER: the form's other tab, MCP Server, takes a GitHub repository URL instead (${adapterRepoUrl(listing, manifest)}). This draft lists the hosted endpoint; choose the other tab only if you want the repository listed.`,
    '',
    '## Remote endpoint URL',
    '',
    listing.remote.url,
    '',
    '## Name',
    '',
    `\`${listing.displayName}\``,
    '',
    '## Publishing',
    '',
    `${NOT_FOR_FORM} choose Review, with no fee. Not the fee option that publishes without review.`,
    '',
    '## Sign-in and submitting',
    '',
    'OWNER: the page offers Sign In. If the form asks you to sign in, use your own account. Submitting, and any confirmation mcp.so sends, are yours.',
    '',
    '## If mcp.so asks for more',
    '',
    `${NOT_FOR_FORM} the form as read asks for nothing else. If mcp.so asks for these after you submit, they are listing.json's signed values, each under its label.`,
    '',
    '### Description',
    '',
    `${NOT_FOR_FORM} ${oneLinerNote(listing)}`,
    '',
    ...openWithOneLiner(listing),
    '',
    `- Tags: ${listing.copy.keywords.join(', ')}`,
    `- Category: ${listing.categories[0]}`,
    `- Website: ${url(listing.urls.website)}`,
    `- Docs: ${url(listing.urls.docs)}`,
    `- Support: ${listing.supportContact}`,
    `- Repository: ${adapterRepoUrl(listing, manifest)}`,
    `- License: ${listing.license}`,
    '',
  ].join('\n');
}

/**
 * An entry for one awesome MCP server list (providers.awesomeLists.lists), in that list's own line
 * format, from listing.json's signed one-liner only. Placement, the PR and every account step are
 * spelled out; nothing is forked, opened or posted.
 */
function awesomeEntry({ listing, manifest }, list) {
  const lists = listing.providers.awesomeLists;
  const repoUrl = adapterRepoUrl(listing, manifest);
  const head = [
    `# ${list.repo} entry`,
    '',
    `Unposted draft for the owner's review. Nothing here is forked, opened or posted. ${OWNER_OPENS} ${list.repo} had ${list.stars.toLocaleString('en-US')} stars on GitHub's public API on ${lists.read}: https://github.com/${list.repo}`,
    '',
    'Where each rule was read:',
    '',
    ...list.rules.map((r) => `- ${r}`),
    '',
    'Every OWNER: line is for the owner to do, then delete.',
    '',
  ];
  const owner = (lines) => lines.flatMap((l) => [`OWNER: ${l}`, '']);
  if (list.format === 'punkpeye')
    return [
      ...head,
      '## Target',
      '',
      `\`README.md\`, section \`${list.section}\`, in alphabetical order between \`${list.between[0]}\` and \`${list.between[1]}\`.`,
      '',
      '## Entry',
      '',
      '```markdown',
      `- [${list.glamaServer}](${repoUrl}) ${list.markers} - ${listing.copy.oneLiner}`,
      '```',
      '',
      `The markers are the Legend's, in the order ${list.markers} (${list.markersNote}). No operating-system marker is set; the package runs wherever Node runs. The list takes servers you install and run yourself: this entry is the npm stdio package ${manifest.name} (version ${manifest.version} on npm). The hosted endpoint is the awesome-remote-mcp-servers draft.`,
      '',
      ...owner([
        `most entries carry a Glama score badge after the link; ${list.glamaServerStatus}, so this entry has none. Add it only once that page exists.`,
      ]),
      '## Pull request',
      '',
      `Title: \`Add ${list.glamaServer}\``,
      '',
      'Body:',
      '',
      '```markdown',
      listing.copy.oneLiner,
      '',
      `- Repository: ${repoUrl}`,
      `- npm package: https://www.npmjs.com/package/${manifest.name}`,
      `- Docs: ${url(listing.urls.docs)}`,
      `- License: ${listing.license}`,
      '```',
      '',
      ...owner([
        'fork the list, add the line, and open the pull request from your own account; the title follows CONTRIBUTING.md\'s own example ("Add new XYZ server").',
      ]),
    ].join('\n');
  if (list.format === 'punkpeye-remote') {
    const badge = `https://glama.ai/mcp/connectors/${list.glamaConnector}`;
    return [
      ...head,
      '## Target',
      '',
      `\`README.md\`, section \`${list.section}\`, in alphabetical order (case-insensitive) between \`${list.between[0]}\` and \`${list.between[1]}\`.`,
      '',
      '## Entry',
      '',
      '```markdown',
      `- [${listing.displayName}](${listing.homepage}) \`${listing.remote.url}\``,
      `  [![${listing.displayName} MCP connector](${badge}/badges/score.svg)](${badge})`,
      `  🔐 - ${listing.copy.oneLiner}`,
      '```',
      '',
      `The list's CI sends an MCP initialize request to ${listing.remote.url}; ${list.initializeNote}.`,
      '',
      ...owner([
        `the badge is required; ${list.glamaConnectorStatus}. Confirm that connector is yours before you rely on it.`,
        'CONTRIBUTING.md requires the account opening the pull request to have starred the list: star it from that account first.',
      ]),
      '## Pull request',
      '',
      `Title: \`Add ${listing.displayName}\``,
      '',
      "Body (the list's pull request template, with no box ticked):",
      '',
      '```markdown',
      `**Server:** ${listing.displayName}`,
      `**Endpoint:** ${listing.remote.url}`,
      '',
      '- [ ] The endpoint is public and answers an MCP `initialize` request',
      '- [ ] Entry is in the correct category, in alphabetical order',
      '- [ ] Entry has its Glama connector badge on the second line',
      '- [ ] Auth marker matches what the endpoint actually does',
      '```',
      '',
      ...owner([
        `tick each box only once you have confirmed it. Fork the list and open the pull request from your own account, as drafted.`,
      ]),
    ].join('\n');
  }
  if (list.format === 'wong2')
    return [
      ...head,
      '## Target',
      '',
      'Not a pull request: the list takes none. Its entries come from the form at https://mcpservers.org/submit.',
      '',
      '## Form',
      '',
      `- Server Name: \`${listing.displayName}\``,
      `- Category: \`${list.category}\``,
      `- Short Description: \`${listing.copy.oneLiner}\``,
      `- Repository, Website or Documentation: ${repoUrl}`,
      `- MCP Registry name (optional): \`${listing.registryName}\``,
      `- This server supports remote connections: tick it (${listing.remote.url})`,
      '',
      ...owner([
        `Contact Email is yours to give; ${listing.supportContact} is the listing's support contact.`,
        "the form's submission plan defaults to the plan with no fee, reviewed within two weeks; the other plan carries a fee and is a spending decision, yours alone.",
        'submitting the form, and any confirmation mcpservers.org sends, are yours.',
      ]),
      '## For reference: the line in the list',
      '',
      '```markdown',
      `- **[${listing.displayName}](${repoUrl})** - ${listing.copy.oneLiner}`,
      '```',
      '',
    ].join('\n');
  throw new Error(`providers.awesomeLists: unknown format ${list.format}`);
}

// A YAML plain scalar, refused when it would need quoting (the generator writes no quotes).
function plain(value) {
  const s = String(value);
  if (!s || /^[\s\-?:,[\]{}#&*!|>'"%@`]|: | #|:$|\s$|\n/.test(s))
    throw new Error(`docker server.yaml: ${JSON.stringify(s)} needs quoting; change the source value`);
  return s;
}

/** docker/mcp-registry servers/<name>/server.yaml for a remote server with OAuth. */
function dockerServerYaml({ listing }) {
  const d = listing.providers.docker;
  const icon = primaryIcon(listing);
  return [
    `name: ${plain(d.name)}`,
    'type: remote',
    'dynamic:',
    '  tools: true',
    'meta:',
    `  category: ${plain(d.category)}`,
    '  tags:',
    ...d.tags.map((t) => `    - ${plain(t)}`),
    'about:',
    `  title: ${plain(listing.displayName)}`,
    `  description: ${plain(listing.copy.registry)}`,
    ...(icon ? [`  icon: ${plain(iconUrl(listing, icon))}`] : []),
    'remote:',
    `  transport_type: ${plain(listing.remote.type)}`,
    `  url: ${plain(listing.remote.url)}`,
    'oauth:',
    `  - provider: ${plain(d.oauth.provider)}`,
    `    secret: ${plain(d.oauth.secret)}`,
    `    env: ${plain(d.oauth.env)}`,
    '',
  ].join('\n');
}

/** @returns {Map<string, string>} relative path → exact file content */
export function generate(inputs) {
  const { listing } = inputs;
  if (listing.listingSchema !== LISTING_SCHEMA) throw new Error(`listing.json is not ${LISTING_SCHEMA}`);
  return new Map([
    ['server.json', formatJson(serverJson(inputs))],
    [OPENAI_MANIFEST, formatJson(codexPluginJson(inputs))],
    [listing.providers.cursorPlugin.output, formatFlatJson(cursorPluginJson(inputs))],
    [listing.providers.claudePlugin.output, formatFlatJson(claudePluginJson(inputs))],
    [OPENAI_SERVERS, formatJson(codexMcpJson(inputs))],
    [`${PLUGIN_DIR}/README.md`, pluginReadme(inputs, 'claudePlugin')],
    [`${CURSOR_DIR}/README.md`, pluginReadme(inputs, 'cursorPlugin')],
    [listing.providers.cursorInstall.output, formatJson(cursorInstall(inputs))],
    [listing.providers.claudeConnector.output, formatJson(claudeConnector(inputs))],
    [listing.providers.cline.output, clineIssue(inputs)],
    [listing.providers.mcpso.output, mcpsoSubmission(inputs)],
    ...listing.providers.awesomeLists.lists.map((list) => [list.output, awesomeEntry(inputs, list)]),
    ...dockerFiles(inputs),
  ]);
}

/** docker/mcp-registry's three files for a remote server (tools.json is [] for dynamic tools). */
function dockerFiles(inputs) {
  const { listing } = inputs;
  const out = listing.providers.docker.output;
  const docs = url(listing.urls.docs);
  if (!docs) throw new Error('docker readme.md needs urls.docs');
  return [
    [`${out}/server.yaml`, dockerServerYaml(inputs)],
    [`${out}/tools.json`, formatJson([])],
    [`${out}/readme.md`, `Docs: ${docs}\n`],
  ];
}

// ---------------------------------------------------------------------------------------------
// Validation

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isEvidence = (value) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((s) => typeof s === 'string' && s.trim().length > 0);

function compile(ajvClass, schemaText, pin, errors, label) {
  if (sha256(schemaText) !== pin.sha256) {
    errors.push(`${label}: vendored schema ${pin.vendored} does not match its pinned SHA-256`);
    return undefined;
  }
  const schema = JSON.parse(schemaText);
  if (schema.$id !== pin.id)
    errors.push(`${label}: vendored schema $id is ${schema.$id}, expected ${pin.id}`);
  const ajv = new ajvClass({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(schema);
}

function schemaCheck(validateFn, value, errors, label) {
  if (validateFn && !validateFn(value))
    for (const e of validateFn.errors ?? []) errors.push(`${label}: ${e.instancePath || '/'} ${e.message}`);
}

function textOf(value, path = '', out = []) {
  if (typeof value === 'string') out.push([path, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => textOf(v, `${path}/${i}`, out));
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) textOf(v, `${path}/${k}`, out);
  return out;
}

/**
 * Strings a person or a host reads; encoded install links and URLs are not prose. `freePlan` is the
 * approved free-plan line, for Claude's files only: one copy is set aside before the pricing scan.
 */
export function scanText(file, content, freePlan = '') {
  const strings = file.endsWith('.json')
    ? textOf(JSON.parse(content)).filter(([, s]) => !/^(https?|cursor):\/\//.test(s))
    : [['', content.replace(/https?:\/\/\S+/g, '')]];
  const problems = [];
  for (const [path, s] of strings) {
    for (const re of FORBIDDEN_WORDS)
      if (re.test(s)) problems.push(`${file}${path}: forbidden word ${re.exec(s)[0]}`);
    const claimed = s.replace(NO_IDENTITY_CLAIM, '');
    for (const re of OVERCLAIMS)
      if (re.test(claimed)) problems.push(`${file}${path}: overclaim ${re.exec(claimed)[0]}`);
    const priced = s.replace(freePlan, '').replace(NAME_IS_FREE, '');
    for (const re of PRICING_WORDS)
      if (re.test(priced)) problems.push(`${file}${path}: pricing or upgrade text ${re.exec(priced)[0]}`);
  }
  return problems;
}

function httpsUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

/** A PNG's IHDR width and height, or undefined when the bytes are not a PNG. */
export function pngSize(bytes) {
  const b = Buffer.from(bytes ?? []);
  if (b.length < 24 || PNG_SIGNATURE.some((v, i) => b[i] !== v) || b.toString('latin1', 12, 16) !== 'IHDR')
    return undefined;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/**
 * The committed icon PNGs (`icons.files`): each exists, is a square PNG of its stated size (read
 * from the IHDR) and has its recorded SHA-256. Claude's copy (`.claude-plugin/icon.png`) has
 * the same bytes as its dedicated source in providers.claudePlugin.icon.
 * @param {(path: string) => Uint8Array | undefined} read the bytes at a path relative to adapters/mcp
 */
export function checkIconFiles(listing, read) {
  const errors = [];
  const cline = listing.providers.cline.icon;
  if (cline && cline.size !== ICON.cline)
    errors.push(`providers.cline.icon must be ${ICON.cline}x${ICON.cline}, not ${cline.size}x${cline.size}`);
  const claude = listing.providers.claudePlugin.icon;
  if (claude?.path !== CLAUDE_ICON_SOURCE || claude.size !== 512)
    errors.push(`providers.claudePlugin.icon must name the 512px ${CLAUDE_ICON_SOURCE}`);
  const sources = [...iconFiles(listing), ...(cline ? [cline] : [])];
  if (claude?.path === CLAUDE_ICON_SOURCE) sources.push(claude);
  for (const file of sources) {
    const bytes = read(file.path);
    if (!bytes) {
      errors.push(`icon ${file.path} is missing`);
      continue;
    }
    const size = pngSize(bytes);
    if (!size) errors.push(`icon ${file.path} is not a PNG`);
    else if (size.width !== file.size || size.height !== file.size)
      errors.push(
        `icon ${file.path} is ${size.width}x${size.height}, not the stated ${file.size}x${file.size}`,
      );
    if (sha256(bytes) !== file.sha256) errors.push(`icon ${file.path} does not match its recorded SHA-256`);
  }
  if (claude?.path === CLAUDE_ICON_SOURCE) {
    const copy = read(CLAUDE_ICON);
    if (!copy) errors.push(`icon ${CLAUDE_ICON} is missing; run npm run listing`);
    else if (sha256(copy) !== claude.sha256)
      errors.push(`icon ${CLAUDE_ICON} differs from ${CLAUDE_ICON_SOURCE}; run npm run listing`);
  }
  return errors;
}

const IMAGE_FILE = /\.(png|apng|jpe?g|jpe|jfif|gif|svgz?|webp|avif|bmp|tiff?|hei[cf]|ico|cur|icns|jxl|jp2)$/i;
const FONT_FILE = /\.(ttf|otf|ttc|otc|woff2?|eot)$/i;
/**
 * Claude's plugin directory accepts no image or font in a new plugin but its declared icon. An image
 * or a font is told by its extension.
 * @param {readonly string[]} paths the files on disk, relative to adapters/mcp
 */
export function checkClaudeImages(paths) {
  return paths
    .filter((path) => path.startsWith(`${PLUGIN_DIR}/`) && path !== CLAUDE_ICON)
    .filter((path) => IMAGE_FILE.test(path) || FONT_FILE.test(path))
    .map(
      (path) =>
        `${path}: Claude's directory accepts no image or font in a plugin except the declared icon; remove it (store images live in ${ASSETS_DIR}/)`,
    );
}

/**
 * Every file on disk in the three bundles, the store icons' folder and Docker's files is one that
 * listing.json accounts for: generated, a listed icon, a signed skill, or a bundle's byte copy.
 * @param {Iterable<string>} generated the paths generate() writes
 * @param {(dir: string) => readonly string[]} list the files under a folder, relative to adapters/mcp
 * @returns {string[]} errors
 */
export function checkUnlistedFiles(listing, generated, list) {
  const known = new Set([
    ...generated,
    ...[...iconFiles(listing), listing.providers.cline.icon].filter(Boolean).map((f) => f.path),
    CLAUDE_ICON,
    // The signed skills are committed, not generated; checkSkillFiles pins their bytes. Nothing else
    // ships in the bundle: the plugin's eval suite lives beside it (listings/plugin-evals), not in it.
    ...skillFiles(listing).map((s) => s.path),
    ...bundleCopies(listing).map(([, to]) => to),
  ]);
  return [PLUGIN_DIR, OPENAI_DIR, CURSOR_DIR, ASSETS_DIR, listing.providers.docker.output]
    .flatMap((dir) => list(dir))
    .filter((path) => !known.has(path))
    .map(
      (path) => `${path} is neither generated from listing.json nor a listed icon or signed skill; remove it`,
    );
}

/**
 * The owner submission steps in LISTINGS.md quote listing.json's values for the directories that
 * take a form or an issue; they must name the current ones.
 */
export function checkPackets(listing, text) {
  const values = [
    listing.copy.short,
    listing.copy.registry,
    listing.copy.oneLiner,
    // Glama's server listing: its own line after the one-liner.
    listing.providers.glama?.serverLine,
    listing.remote.url,
    listing.repository.url,
    listing.supportContact,
    ...(Array.isArray(listing.icons.value) ? listing.icons.value.map((i) => i.src) : []),
  ];
  return values
    .filter((v) => typeof v !== 'string' || !text.includes(v))
    .map((v) =>
      typeof v === 'string'
        ? `LISTINGS.md owner submission steps do not quote listing.json's ${JSON.stringify(v)}`
        : 'listing.json is missing a value the owner submission steps quote (providers.glama.serverLine)',
    );
}

/**
 * One source for the signed one-liner and shared keywords. The README's
 * first line and every generated one-liner equal copy.oneLiner; package.json's description (the npm
 * package page) is the one-liner followed by the signed receipt-check sentences that also end the
 * sess_response description; the README carries copy.recoveryLine; and package.json's keywords and
 * every provider keyword list in the generated files contain each of copy.keywords. Claude's plugin
 * manifest alone takes its own signed description and keywords (providers.claudePlugin): it must
 * carry exactly them, and no other file may carry that description or the keywords Claude's list
 * adds. README.md and package.json are written by hand, so this compares them; it generates nothing.
 * @returns {string[]} errors
 */
export function checkOneSource({ listing, manifest, receiptCheck }, files, readme) {
  const { oneLiner, keywords, recoveryLine } = listing.copy;
  const p = listing.providers;
  const errors = [];
  const json = (path) => {
    try {
      return JSON.parse(files.get(path) ?? '');
    } catch {
      return {};
    }
  };
  const same = (where, value) => {
    if (value !== oneLiner) errors.push(`${where} differs from listing.json's one-liner`);
  };
  same('README.md first line', readme.split('\n')[2]);
  if (typeof receiptCheck !== 'string' || manifest.description !== `${oneLiner} ${receiptCheck}`)
    errors.push("package.json's description differs from listing.json's one-liner");
  same('listing.json copy.registry', listing.copy.registry);
  same(`${p.mcpRegistry.output} description`, json(p.mcpRegistry.output).description);
  same(`${OPENAI_MANIFEST} description`, json(OPENAI_MANIFEST).description);
  same(`${p.cursorPlugin.output} description`, json(p.cursorPlugin.output).description);
  // Claude's manifest has its own signed description and keywords, for that manifest only: no other
  // file carries the description or the keywords Claude's list adds to the shared set.
  const claude = p.claudePlugin;
  const claudeManifest = json(claude.output);
  if (typeof claude.description !== 'string' || !claude.description)
    errors.push('listing.json providers.claudePlugin.description must be the signed description');
  else {
    if (claudeManifest.description !== `${claude.description} ${listing.copy.claudeFreePlan}`)
      errors.push(`${claude.output} description differs from providers.claudePlugin.description`);
    for (const [path, text] of [
      ['README.md', readme],
      ['package.json description', manifest.description],
      ...[...files].filter(([path]) => path !== claude.output),
    ])
      if (typeof text === 'string' && text.includes(claude.description))
        errors.push(`${path} carries Claude's description, which is for ${claude.output} only`);
  }
  same(`${p.claudeConnector.output} oneLiner`, json(p.claudeConnector.output).oneLiner);
  // Claude's connector form has its own description too, for that form only.
  const connector = p.claudeConnector;
  if (typeof connector.description !== 'string' || !connector.description)
    errors.push('listing.json providers.claudeConnector.description must be the form’s description');
  else {
    if (json(connector.output).description !== withFreePlan(listing, connector.description))
      errors.push(`${connector.output} description differs from providers.claudeConnector.description`);
    for (const [path, text] of files)
      if (path !== connector.output && text.includes(JSON.stringify(connector.description).slice(1, -1)))
        errors.push(`${path} carries the connector's description, which is for ${connector.output} only`);
  }
  // The free-plan line: once in each of Claude's three texts, and in no other file.
  const freePlan = listing.copy.claudeFreePlan;
  if (typeof freePlan !== 'string' || !freePlan)
    errors.push('listing.json copy.claudeFreePlan must be the approved free-plan line');
  else
    for (const [path, text] of [
      ['README.md', readme],
      ['package.json description', manifest.description ?? ''],
      ...files,
    ]) {
      const expected = freePlanFiles(listing).includes(path) ? 1 : 0;
      const found = text.split(freePlan).length - 1;
      if (found !== expected)
        errors.push(`${path} carries listing.json's copy.claudeFreePlan ${found} times, not ${expected}`);
    }
  const dockerYaml = files.get(`${p.docker.output}/server.yaml`) ?? '';
  same(`${p.docker.output}/server.yaml description`, /^ {2}description: (.*)$/m.exec(dockerYaml)?.[1]);
  for (const path of [p.cline.output, p.mcpso.output, ...p.awesomeLists.lists.map((l) => l.output)])
    if (!(files.get(path) ?? '').includes(oneLiner))
      errors.push(`${path} differs from listing.json's one-liner (it does not carry it)`);
  if (typeof recoveryLine !== 'string' || !readme.includes(`\n${recoveryLine}\n`))
    errors.push("README.md does not carry listing.json's recoveryLine");

  const dockerTags = [];
  const lines = dockerYaml.split('\n');
  for (let i = lines.indexOf('  tags:') + 1; i > 0 && lines[i]?.startsWith('    - '); i++)
    dockerTags.push(lines[i].slice(6));
  const mcpsoTags = /^- Tags: (.*)$/m.exec(files.get(p.mcpso.output) ?? '')?.[1]?.split(', ') ?? [];
  const lists = [
    ['package.json keywords', manifest.keywords],
    [`${OPENAI_MANIFEST} keywords`, json(OPENAI_MANIFEST).keywords],
    [`${p.cursorPlugin.output} keywords`, json(p.cursorPlugin.output).keywords],
    [`${p.claudePlugin.output} keywords`, claudeManifest.keywords],
    [`${p.docker.output}/server.yaml tags`, dockerTags],
    [`${p.mcpso.output} Tags`, mcpsoTags],
  ];
  if (
    !Array.isArray(claude.keywords) ||
    JSON.stringify(claudeManifest.keywords) !== JSON.stringify(claude.keywords)
  )
    errors.push(`${claude.output} keywords differ from providers.claudePlugin.keywords`);
  const claudeOnly = (Array.isArray(claude.keywords) ? claude.keywords : []).filter(
    (k) => !keywords.includes(k),
  );
  for (const [where, list] of lists) {
    const missing = keywords.filter((k) => !(Array.isArray(list) && list.includes(k)));
    if (missing.length) errors.push(`${where} is missing the shared keywords ${missing.join(', ')}`);
    const borrowed = where.startsWith(claude.output)
      ? []
      : claudeOnly.filter((k) => Array.isArray(list) && list.includes(k));
    if (borrowed.length)
      errors.push(
        `${where} carries Claude's keywords ${borrowed.join(', ')}, which are for ${claude.output} only`,
      );
  }
  return errors;
}

/**
 * Structural validation of the generated files against the vendored schema and documented rules.
 * @returns {{ errors: string[], blockers: string[] }} errors fail the check; blockers are owner
 *   actions that must be resolved before a submission and never make the check fail.
 */
/** Keys that would carry a credential: none may appear anywhere in a server's OpenAI settings. */
const SECRET_KEY = /secret|token(?!Url$|EndpointAuthMethod$)|password|api.?key|bearer|credential/i;

/**
 * OpenAI's documented auth rules for a public remote server (providers.agentPlugin.openaiAuth.source):
 * extensions holds `com.openai` only, with `auth` only; type oauth; HTTPS endpoints with no
 * credentials or fragment; the resource is the server's URL; client absent (an owner blocker) or
 * one of the modes, dcr with registrationUrl, cimd with nothing else; no secret, token or key.
 * baseScopes is exactly `scopes`, in order; defaultScopes is not declared.
 * @returns {string[]} errors
 */
export function checkOpenaiAuth(extensions, serverUrl, scopes) {
  const errors = [];
  const keys = (value) => (value && typeof value === 'object' ? Object.keys(value) : []);
  if (
    JSON.stringify(keys(extensions)) !== '["com.openai"]' ||
    JSON.stringify(keys(extensions['com.openai'])) !== '["auth"]'
  )
    return ['.mcp.json server must carry extensions["com.openai"].auth and nothing else there'];
  const auth = extensions['com.openai'].auth;
  const walk = (value, path) => {
    for (const [k, v] of Object.entries(value ?? {})) {
      if (SECRET_KEY.test(k)) errors.push(`.mcp.json OpenAI auth must not carry ${path}${k}`);
      if (v && typeof v === 'object') walk(v, `${path}${k}.`);
    }
  };
  walk(auth, '');
  const cleanHttps = (u) => {
    if (!httpsUrl(u)) return false;
    const parsed = new URL(u);
    return parsed.username === '' && parsed.password === '' && parsed.hash === '';
  };
  if (auth.type !== 'oauth')
    errors.push('.mcp.json OpenAI auth.type must be oauth: every tool needs a connection');
  for (const field of ['authorizationUrl', 'tokenUrl'])
    if (!cleanHttps(auth[field]))
      errors.push(`.mcp.json OpenAI auth.${field} must be HTTPS, with no credentials or fragment`);
  if (auth.resource !== serverUrl) errors.push('.mcp.json OpenAI auth.resource must be the server URL');
  if (JSON.stringify(auth.baseScopes) !== JSON.stringify(scopes))
    errors.push(
      ".mcp.json OpenAI auth.baseScopes must be the tool catalog's scopes, all of them, in its order",
    );
  const allowed = [
    'type',
    'authorizationUrl',
    'tokenUrl',
    'registrationUrl',
    'resource',
    'client',
    'baseScopes',
  ];
  for (const k of keys(auth))
    if (!allowed.includes(k)) errors.push(`.mcp.json OpenAI auth must not carry ${k}`);
  const client = auth.client;
  if (client !== undefined) {
    if (client.mode === 'dcr') {
      if (!cleanHttps(auth.registrationUrl))
        errors.push('.mcp.json OpenAI auth: dcr needs an HTTPS registrationUrl');
      if (JSON.stringify(keys(client)) !== '["mode"]')
        errors.push('.mcp.json OpenAI auth: dcr takes only client.mode');
    } else if (client.mode === 'cimd') {
      if (JSON.stringify(keys(client)) !== '["mode"]')
        errors.push('.mcp.json OpenAI auth: cimd takes only client.mode');
      if ('registrationUrl' in auth) errors.push('.mcp.json OpenAI auth: cimd takes no registrationUrl');
    } else
      errors.push('.mcp.json OpenAI auth.client.mode must be dcr or cimd (Sess issues no provided client)');
  } else if ('registrationUrl' in auth)
    errors.push('.mcp.json OpenAI auth: registrationUrl only with client mode dcr');
  return errors;
}

/**
 * The keys this package declares in OpenAI's Codex format, and no other. No JSON schema for the format
 * is vendored, so its documented shape is written here. The Codex format takes no $schema in either file
 * and no transport type on a server.
 */
const CODEX_MANIFEST_KEYS = [
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'license',
  'keywords',
  'skills',
  'mcpServers',
  'interface',
  'extensions',
];
/** The same for `interface`: every key codexPluginJson can write. */
const CODEX_INTERFACE_KEYS = [
  'displayName',
  'shortDescription',
  'longDescription',
  'developerName',
  'category',
  'capabilities',
  'websiteURL',
  'supportURL',
  'privacyPolicyURL',
  'termsOfServiceURL',
  'defaultPrompt',
  'brandColor',
  'brandColorDark',
  'composerIcon',
  'logo',
];

/** Whether a manifest path is `./`-prefixed and stays inside the package. */
const insidePackage = (path) =>
  typeof path === 'string' && /^\.\/[^\\]*$/.test(path) && !path.slice(2).split('/').includes('..');

/**
 * OpenAI's documented Codex format: the required fields, `interface` at the root, `review` and
 * `publication` alone under extensions.com.openai, one remote server with its URL and its auth, and
 * every path naming something the package holds. In the manifest's root, `author`, `interface` and
 * the server file, no key this package does not write. `packaged` is the package's own paths,
 * ./-prefixed.
 * @returns {string[]} errors
 */
function checkCodexFormat(plugin, mcp, { listing, manifest, tools, packaged }) {
  const errors = [];
  const extra = (value, allowed) => Object.keys(value ?? {}).filter((k) => !allowed.includes(k));
  for (const [root, why] of [
    ['plugin.json', 'it takes precedence over the Codex one'],
    ['mcp.json', 'it belongs to the other format'],
  ])
    if (packaged.includes(`./${root}`))
      errors.push(`${OPENAI_DIR}/${root}: OpenAI's bundle carries no root ${root}: ${why}`);
  for (const k of extra(plugin, CODEX_MANIFEST_KEYS)) errors.push(`plugin.json must not declare ${k}`);
  for (const k of extra(plugin.author, ['name', 'url']))
    errors.push(`plugin.json author must not declare ${k}`);
  for (const k of extra(plugin.interface, CODEX_INTERFACE_KEYS))
    errors.push(`plugin.json interface must not declare ${k}`);
  for (const [field, value] of [
    ['author.url', plugin.author?.url],
    ['homepage', plugin.homepage],
    ['license', plugin.license],
  ])
    if (value !== undefined && typeof value !== 'string')
      errors.push(`plugin.json ${field} must be a string`);
  // OpenAI's page gives keywords the number 25, read through a summary that does not say whether it
  // counts the keywords or their characters. Both are held; the shared keywords meet both.
  if (
    !Array.isArray(plugin.keywords) ||
    plugin.keywords.length > 25 ||
    plugin.keywords.some((k) => typeof k !== 'string' || k.length > 25)
  )
    errors.push('plugin.json keywords must be at most 25 strings of at most 25 characters');
  if (plugin.name !== listing.name || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(plugin.name ?? ''))
    errors.push("plugin.json name must be listing.json's name, in lower-case letters, digits and hyphens");
  if (plugin.version !== manifest.version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(plugin.version ?? ''))
    errors.push("plugin.json version must be package.json's semantic version");
  for (const [field, value] of [
    ['description', plugin.description],
    ['author.name', plugin.author?.name],
  ])
    if (typeof value !== 'string' || value.length === 0) errors.push(`plugin.json ${field} is required`);
  if (JSON.stringify(Object.keys(plugin.extensions ?? {})) !== '["com.openai"]')
    errors.push('plugin.json extensions must hold com.openai alone');
  for (const k of extra(plugin.extensions?.['com.openai'], ['review', 'publication']))
    errors.push(`plugin.json extensions.com.openai must not declare ${k}`);
  // The icons are an owner blocker, not an error, while listing.json has none.
  const icons = listing.icons.value === null ? [] : ['composerIcon', 'logo'];
  for (const [field, path] of [
    ['skills', plugin.skills],
    ['mcpServers', plugin.mcpServers],
    ...icons.map((k) => [`interface.${k}`, plugin.interface?.[k]]),
  ])
    if (!insidePackage(path) || !packaged.some((p) => (path.endsWith('/') ? p.startsWith(path) : p === path)))
      errors.push(`plugin.json ${field} must be a ./ path to something inside the package`);
  if (plugin.skills !== './skills/') errors.push('plugin.json skills must be ./skills/');
  if (plugin.mcpServers !== './.mcp.json') errors.push('plugin.json mcpServers must be ./.mcp.json');

  for (const k of extra(mcp, ['mcpServers'])) errors.push(`.mcp.json must not declare ${k}`);
  const servers = Object.entries(mcp.mcpServers ?? {});
  if (servers.length !== 1 || servers[0][0] !== listing.name)
    errors.push(`.mcp.json must declare exactly one MCP server, ${listing.name}`);
  for (const [, s] of servers) {
    if (s.url !== listing.remote.url || !httpsUrl(s.url))
      errors.push(".mcp.json server url must be the listing's HTTPS remote URL");
    if ('headers' in s) errors.push('.mcp.json server must not carry headers');
    for (const k of extra(s, ['url', 'extensions', 'headers']))
      errors.push(`.mcp.json server must not carry ${k}`);
    const auth = checkOpenaiAuth(s.extensions, s.url, toolScopes(tools));
    errors.push(...auth);
    if (
      auth.length === 0 &&
      JSON.stringify(s.extensions['com.openai'].auth) !== JSON.stringify(openaiAuth(listing, tools))
    )
      errors.push(".mcp.json OpenAI auth must be listing.json's, whole");
  }
  return errors;
}

export function validate(inputs, files, schemaTexts) {
  const { listing, manifest, tools, envNames } = inputs;
  const toolNames = tools.map((t) => t.name);
  const errors = [];
  const blockers = [];
  const json = (path) => JSON.parse(files.get(path));
  const ap = listing.providers.agentPlugin;

  // Source: names, copy limits and tool metadata. The registry cross-checks the npm package's
  // mcpName only when server.json lists the package.
  const listsPackage = registryListsPackage(listing);
  if (listsPackage && listing.registryName !== manifest.mcpName)
    errors.push('listing.json registryName must equal package.json mcpName');
  if (listing.copy.short.length > OPENAI.shortDescription) errors.push('copy.short is over 30 characters');
  if (listing.copy.registry.length > 100) errors.push('copy.registry is over 100 characters');
  if (listing.copy.long.length > OPENAI.longDescription) errors.push('copy.long is over 4000 characters');
  if (listing.displayName.length > OPENAI.displayName) errors.push('displayName is over 30 characters');
  if (new Set(toolNames).size !== toolNames.length) errors.push('the tool catalog names a tool twice');
  for (const t of tools) {
    if (!Array.isArray(t.scopes) || t.scopes.length === 0 || t.scopes.some((s) => !/^sess:[a-z]+$/.test(s)))
      errors.push(`${t.name}: the catalog must name the scopes it needs`);
    if (t.listedWith !== undefined && !t.scopes?.includes(t.listedWith))
      errors.push(`${t.name}: listed only with a scope it does not need`);
    if (typeof t.title !== 'string' || t.title.length === 0) errors.push(`${t.name}: missing title`);
    if (t.annotations?.title !== t.title) errors.push(`${t.name}: annotations.title must equal its title`);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'])
      if (typeof t.annotations?.[hint] !== 'boolean') errors.push(`${t.name}: ${hint} must be a boolean`);
    if (t.annotations?.readOnlyHint && t.annotations.destructiveHint)
      errors.push(`${t.name}: a read-only tool cannot be destructive`);
  }
  const declared = listing.stdio.environmentVariables.map((v) => v.name).sort();
  if (JSON.stringify(declared) !== JSON.stringify([...envNames].sort()))
    errors.push(`stdio.environmentVariables must declare exactly ${[...envNames].sort().join(', ')}`);
  for (const [key, entry] of Object.entries(listing.urls))
    if (entry.value !== null && !httpsUrl(entry.value))
      errors.push(`urls.${key} must be an HTTPS URL or null`);
  if (!httpsUrl(listing.remote.url)) errors.push('remote.url must be HTTPS');
  if (listing.remote.url !== PRODUCTION_REMOTE)
    errors.push(`remote.url must be the production endpoint ${PRODUCTION_REMOTE}`);

  // Every generated text: no forbidden words, no overclaims, no pricing or upgrade text.
  // The connector form's tool descriptions are the server's own words, held equal to the catalog
  // below, not listing copy (an inbox's name can be free), so the scan reads the rest of that file.
  const connectorPath = listing.providers.claudeConnector.output;
  for (const [file, content] of files)
    errors.push(
      ...scanText(
        file,
        file === connectorPath
          ? JSON.stringify(json(file), (key, value) =>
              key === 'tools' ? value.map(({ name, title }) => ({ name, title })) : value,
            )
          : content,
        freePlanFiles(listing).includes(file) ? listing.copy.claudeFreePlan : undefined,
      ),
    );

  // MCP Registry server.json against the pinned 2025-12-11 schema.
  const registry = listing.providers.mcpRegistry;
  const server = json(registry.output);
  schemaCheck(
    compile(Ajv, schemaTexts.registry, registry.schema, errors, 'server.json'),
    server,
    errors,
    'server.json',
  );
  if (server.$schema !== registry.schema.id) errors.push('server.json $schema is not the pinned schema');
  if (server.websiteUrl !== listing.homepage)
    errors.push('server.json websiteUrl must be listing.json homepage');
  if (server.name !== listing.registryName)
    errors.push('server.json name drifts from listing.json registryName');
  if (listsPackage && server.name !== manifest.mcpName)
    errors.push('server.json name drifts from package.json mcpName');
  // Domain namespace: DNS authentication for a domain grants its reverse-DNS form (sess.si → si.sess/*).
  const ns = registry.namespace;
  if (ns?.auth !== 'dns' || typeof ns.domain !== 'string')
    errors.push('providers.mcpRegistry.namespace must name DNS authentication and its domain');
  else {
    const reversed = ns.domain.split('.').reverse().join('.');
    if (!server.name?.startsWith(`${reversed}/`))
      errors.push(
        `server.json name must be in the ${reversed}/* namespace that DNS authentication of ${ns.domain} grants`,
      );
  }
  // The hosted endpoint, exactly once; the npm stdio package beside it only when listed.
  if (
    server.remotes?.length !== 1 ||
    server.remotes[0].type !== 'streamable-http' ||
    server.remotes[0].url !== listing.remote.url ||
    !httpsUrl(server.remotes[0].url)
  )
    errors.push('server.json must declare exactly one HTTPS streamable-http remote, the listing remote URL');
  if (!listsPackage) {
    if (server.packages !== undefined && server.packages.length !== 0)
      errors.push('server.json must declare no packages while the npm package is deferred (remote-only)');
  } else if (
    server.packages?.length !== 1 ||
    server.packages[0].registryType !== 'npm' ||
    server.packages[0].identifier !== manifest.name ||
    server.packages[0].transport?.type !== 'stdio'
  )
    errors.push('server.json must declare exactly one npm stdio package, this package');
  // In step with the package on every release candidate: package.json's exact version, for the
  // server and its npm package alike.
  if (server.version !== manifest.version || server.packages?.some((p) => p.version !== manifest.version))
    errors.push(`server.json and its npm package must name package.json's version ${manifest.version}`);

  // Three bundles from one source: OpenAI's at OPENAI_DIR, Cursor's at CURSOR_DIR and
  // Claude's directory, whose root carries no server configuration (Claude's directory validation
  // restricts another provider's there) and no other provider's manifest: its server is declared
  // inline in .claude-plugin/plugin.json.
  if (ap.output !== OPENAI_DIR) errors.push(`providers.agentPlugin.output must be ${OPENAI_DIR}`);
  for (const path of files.keys()) {
    const inClaude = path.startsWith(`${PLUGIN_DIR}/`) ? path.slice(PLUGIN_DIR.length + 1) : undefined;
    if (inClaude !== undefined && /^(\.?mcp\.json|plugin\.json)$/.test(inClaude))
      errors.push(`${path}: Claude's directory carries no root server configuration or portable manifest`);
    if (inClaude !== undefined && inClaude.startsWith('.cursor-plugin/'))
      errors.push(`${path}: Claude's directory carries no other provider's manifest`);
  }

  // OpenAI's bundle in its Codex format, then OpenAI's documented limits below.
  const plugin = json(OPENAI_MANIFEST);
  const packaged = [...files.keys(), ...openaiCopies(listing).map(([, to]) => to)]
    .filter((path) => path.startsWith(`${OPENAI_DIR}/`))
    .map((path) => `.${path.slice(OPENAI_DIR.length)}`);
  errors.push(...checkCodexFormat(plugin, json(OPENAI_SERVERS), { listing, manifest, tools, packaged }));
  if ((ap.openaiAuth?.clientMode ?? null) === null)
    blockers.push(
      'OpenAI: the auth client mode (dcr or cimd; Sess supports both) is not chosen; .mcp.json declares no client until it is',
    );
  // Cursor's manifest in the same bundle: this server at this version, naming the bundle's own files.
  const cursorPlugin = listing.providers.cursorPlugin;
  if (cursorPlugin.output !== `${CURSOR_DIR}/.cursor-plugin/plugin.json`)
    errors.push(`providers.cursorPlugin.output must be ${CURSOR_DIR}/.cursor-plugin/plugin.json`);
  const cursorManifest = json(cursorPlugin.output);
  if (cursorManifest.name !== listing.name || cursorManifest.version !== manifest.version)
    errors.push("Cursor plugin.json must name this server at package.json's version");
  if (
    !httpsUrl(cursorManifest.repository ?? '') ||
    !cursorManifest.repository.startsWith('https://github.com/')
  )
    errors.push('Cursor plugin.json repository must be an HTTPS GitHub URL');
  // The connection marker: one header name, from remote.bundleHeader.name, with the bundle's own
  // value, on the bundle's own hosted server entry, whose URL is the remote URL unchanged (no
  // query). Only Cursor's bundle declares it. Nothing else rides in a header: a manifest is public,
  // and a credential never goes in one.
  const marker = listing.remote.bundleHeader?.name;
  if (typeof marker !== 'string' || !/^Sess-[A-Za-z][A-Za-z0-9-]*$/.test(marker))
    errors.push('remote.bundleHeader.name must be one HTTP header name beginning Sess-');
  const bundleValue = cursorPlugin.bundleValue;
  if (typeof bundleValue !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(bundleValue))
    errors.push('providers.cursorPlugin.bundleValue must be 1-40 lower-case letters, digits and hyphens');
  // The label's sentences are one passage of the signed line, so that leaving them out changes no other byte.
  const { runsLine, markerSentences } = listing.copy;
  if (
    typeof markerSentences !== 'string' ||
    !markerSentences ||
    typeof runsLine !== 'string' ||
    runsLine.split(` ${markerSentences} `).length !== 2
  )
    errors.push('copy.markerSentences must be in copy.runsLine word for word, once, between two sentences');
  // Cursor's own server, inline, so that its marker is its own: .mcp.json is OpenAI's.
  const cursorServers =
    cursorManifest.mcpServers && typeof cursorManifest.mcpServers === 'object'
      ? Object.entries(cursorManifest.mcpServers)
      : [];
  const [cursorKey, cursorServer] = cursorServers[0] ?? [];
  if (
    cursorServers.length !== 1 ||
    cursorKey !== listing.name ||
    cursorServer?.type !== listing.remote.type ||
    cursorServer?.url !== listing.remote.url ||
    !httpsUrl(cursorServer?.url ?? '') ||
    Object.keys(cursorServer ?? {}).some((k) => !['type', 'url', 'headers'].includes(k))
  )
    errors.push(
      'Cursor plugin.json mcpServers must declare exactly one streamable-http server, the listing remote URL',
    );
  const cursorHeaders = cursorServers.length === 1 ? cursorServer?.headers : undefined;
  if (
    !cursorHeaders ||
    typeof cursorHeaders !== 'object' ||
    JSON.stringify(Object.entries(cursorHeaders)) !== JSON.stringify([[marker, bundleValue]])
  )
    errors.push(
      `Cursor plugin.json server must carry exactly one header, ${marker}: ${bundleValue} (the connection marker)`,
    );
  if (`./${cursorManifest.logo}` !== bundlePath(primaryIcon(listing)))
    errors.push('Cursor plugin.json logo must name the primary committed icon');
  // Claude Code's manifest in the same bundle: this server at this version, this repository, the
  // privacy policy and the bundle's own files (what `claude plugin validate --profile directory` asks).
  const claudePlugin = listing.providers.claudePlugin;
  if (claudePlugin.output !== `${PLUGIN_DIR}/.claude-plugin/plugin.json`)
    errors.push(`providers.claudePlugin.output must be ${PLUGIN_DIR}/.claude-plugin/plugin.json`);
  const claudeManifest = json(claudePlugin.output);
  if (claudeManifest.name !== listing.name || claudeManifest.version !== manifest.version)
    errors.push("Claude plugin.json must name this server at package.json's version");
  if (
    !httpsUrl(claudeManifest.repository ?? '') ||
    !claudeManifest.repository.startsWith('https://github.com/') ||
    claudeManifest.repository !== listing.repository.url
  )
    errors.push("Claude plugin.json repository must be listing.json's HTTPS GitHub repository");
  if (
    claudeManifest.privacyPolicyUrl !== url(listing.urls.privacy) ||
    !httpsUrl(claudeManifest.privacyPolicyUrl ?? '')
  )
    errors.push("Claude plugin.json privacyPolicyUrl must be listing.json's HTTPS privacy URL");
  if (claudeManifest.displayName !== listing.displayName)
    errors.push("Claude plugin.json displayName must be listing.json's displayName");
  // Its own server, inline: Anthropic's pre-submission checklist asks a remote server for the type
  // http, sse or ws; Sess's is http. .mcp.json is not Claude's.
  if (claudePlugin.serverType !== 'http') errors.push('providers.claudePlugin.serverType must be http');
  const claudeServers =
    claudeManifest.mcpServers && typeof claudeManifest.mcpServers === 'object'
      ? Object.entries(claudeManifest.mcpServers)
      : [];
  const [claudeKey, claudeServer] = claudeServers[0] ?? [];
  if (
    claudeServers.length !== 1 ||
    claudeKey !== listing.name ||
    claudeServer?.type !== 'http' ||
    claudeServer?.url !== listing.remote.url ||
    !httpsUrl(claudeServer?.url ?? '') ||
    Object.keys(claudeServer ?? {}).some((k) => !['type', 'url', 'headers'].includes(k))
  )
    errors.push('Claude plugin.json mcpServers must declare exactly one http server, the listing remote URL');
  // No header at all, an empty headers object included, in the manifest or declared in the source.
  if (claudeServers.some(([, server]) => server && typeof server === 'object' && 'headers' in server))
    errors.push(
      'Claude plugin.json server must not carry headers: the Claude app refuses a custom header name it has not approved',
    );
  if (claudePlugin.bundleValue !== undefined)
    errors.push('providers.claudePlugin must declare no bundleValue: its server carries no header');
  // Each plugin README carries the long, naming its host, then what the plugin runs, just before
  // Connect: Cursor's with the label's sentences, Claude's without them.
  const pluginReadmeText = files.get(`${PLUGIN_DIR}/README.md`) ?? '';
  for (const [dir, provider, form] of [
    [PLUGIN_DIR, 'claudePlugin', 'runsLine without its markerSentences'],
    [CURSOR_DIR, 'cursorPlugin', 'whole runsLine'],
  ]) {
    const line = bundleRunsLine(listing, provider);
    const opening = readmeOpening(listing, provider);
    if (
      !line ||
      !(files.get(`${dir}/README.md`) ?? '').startsWith(
        `# ${listing.displayName}\n\n${opening}\n\n${line}\n\n## Connect\n`,
      )
    )
      errors.push(`${dir}/README.md must carry listing.json's ${form} after the long, just before Connect`);
  }
  if (plugin.interface?.longDescription !== longFor(listing.copy, 'ChatGPT'))
    errors.push("plugin.json interface.longDescription must be listing.json's long, naming ChatGPT");
  // How to use it: listing.json's signed prompts, after Connect and before Tools. Each names Sess (a
  // plain "Ask me…" is answered by the host's own question panel).
  const tryIt = listing.copy.tryIt;
  const connect = pluginReadmeText.indexOf('\n## Connect\n');
  const trySection = Array.isArray(tryIt)
    ? `\n## Try it\n\n${tryIt.map((prompt) => `- "${prompt}"`).join('\n')}\n\n## Tools\n`
    : undefined;
  if (
    !Array.isArray(tryIt) ||
    tryIt.length === 0 ||
    tryIt.some((prompt) => typeof prompt !== 'string' || !/\bSess\b/.test(prompt)) ||
    connect < 0 ||
    pluginReadmeText.indexOf(trySection) < connect
  )
    errors.push(
      `${PLUGIN_DIR}/README.md must carry listing.json's tryIt prompts, each naming Sess, after Connect and just before Tools`,
    );
  if (claudeManifest.icon !== bundlePath({ path: CLAUDE_ICON }))
    errors.push('Claude plugin.json icon must be ./.claude-plugin/icon.png');
  const openai = plugin.extensions['com.openai'];
  const ui = plugin.interface ?? {};
  const limit = (field, max) => {
    if (typeof ui[field] !== 'string' || ui[field].length === 0 || ui[field].length > max)
      errors.push(`plugin.json interface.${field} must be 1-${max} characters`);
  };
  limit('displayName', OPENAI.displayName);
  limit('shortDescription', OPENAI.shortDescription);
  limit('longDescription', OPENAI.longDescription);
  limit('developerName', OPENAI.developerName);
  limit('category', 200);
  if (OPENAI.nameSuffix.test(ui.displayName ?? '') || OPENAI.nameSuffix.test(listing.displayName))
    errors.push('plugin.json interface.displayName must not include “MCP” or “Plugin”');
  if (
    !Array.isArray(ui.capabilities) ||
    ui.capabilities.length > OPENAI.capabilities.count ||
    ui.capabilities.some((c) => c.length > OPENAI.capabilities.length)
  )
    errors.push('plugin.json interface.capabilities exceed 20 items of 120 characters');
  const prompts = ui.defaultPrompt ?? [];
  if (
    prompts.length > OPENAI.defaultPrompt.count ||
    prompts.some((p) => p.length > OPENAI.defaultPrompt.length || p.includes('@'))
  )
    errors.push('plugin.json interface.defaultPrompt: at most 3 prompts of 128 characters, no @mentions');
  if (new Set(prompts).size !== prompts.length)
    errors.push('plugin.json interface.defaultPrompt must be unique');
  // MCP review requires all four listing URLs.
  for (const field of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL'])
    if (!httpsUrl(ui[field]) || ui[field].length > OPENAI.url)
      errors.push(`plugin.json interface.${field} must be an HTTPS URL of at most 1024 characters`);
  for (const field of ['brandColor', 'brandColorDark'])
    if (ui[field] !== undefined && !/^#[0-9A-Fa-f]{6}$/.test(ui[field]))
      errors.push(`${field} must be #RRGGBB`);
  const review = openai.review;
  for (const key of ['test_credentials', 'reviewer_instructions'])
    if (key in review) errors.push(`plugin.json review must not contain ${key}`);
  for (const c of review.test_cases.positive) {
    if (!c.description || !c.prompt || !c.tools_triggered || !c.expected_behavior)
      errors.push(
        'every positive test case needs description, prompt, tools_triggered and expected_behavior',
      );
    for (const name of (c.tools_triggered ?? '').split(', '))
      if (!toolNames.includes(name)) errors.push(`test case names unknown tool ${name}`);
  }
  // A negative case: why the plugin should not act (description) and the expected refusal.
  for (const c of review.test_cases.negative) {
    if (!c.description || !c.prompt || !c.expected_behavior)
      errors.push(
        'every negative test case needs description (why not to act), prompt and expected_behavior (the refusal)',
      );
    if ('tools_triggered' in c) errors.push('a negative test case must not name tools');
  }
  // Initial MCP review needs exactly five positive and three negative cases (OpenAI's submission
  // page, re-read 2026-12-15: "Initial MCP app review requires exactly five positive and three
  // negative cases.").
  if (
    review.test_cases.positive.length !== OPENAI.positive ||
    review.test_cases.negative.length !== OPENAI.negative
  )
    errors.push('plugin.json review needs exactly five positive and three negative test cases');
  // The skills are committed signed bytes, checked by checkSkillFiles.

  // Cursor install links: decodable, within the documented length, and secret-free.
  const cursor = json(listing.providers.cursorInstall.output);
  for (const entry of cursor.entries) {
    const link = new URL(entry.deeplink);
    const decoded = JSON.parse(Buffer.from(link.searchParams.get('config') ?? '', 'base64').toString('utf8'));
    if (link.protocol !== 'cursor:' || link.searchParams.get('name') !== entry.name)
      errors.push(`cursor ${entry.transport}: malformed install link`);
    if (JSON.stringify(decoded) !== JSON.stringify(entry.config))
      errors.push(`cursor ${entry.transport}: link config drift`);
    if (entry.deeplink.length > 10000) errors.push(`cursor ${entry.transport}: link over 10000 characters`);
    for (const value of Object.values(entry.config.env ?? {}))
      if (!/^\$\{env:[A-Z0-9_]+\}$/.test(value))
        errors.push(`cursor ${entry.transport}: env values must be \${env:NAME}`);
  }
  const cursorRemote = cursor.entries.find((entry) => entry.transport === listing.remote.type);
  if (cursorRemote?.config.url !== PRODUCTION_REMOTE)
    errors.push(`cursor remote link must install the production endpoint ${PRODUCTION_REMOTE}`);

  // Claude custom connector values: HTTPS, OAuth, every tool titled with read-only/destructive hints.
  const claude = json(listing.providers.claudeConnector.output);

  // Each host packet carries its own remote status; qualified needs that host's production evidence.
  for (const [host, provider, artifactStatus] of [
    ['Claude', listing.providers.claudeConnector, claude.status],
    ['Cursor', listing.providers.cursorInstall, cursorRemote?.status],
  ]) {
    if (provider.remoteStatus !== 'qualified' && provider.remoteStatus !== 'unqualified')
      errors.push(`${host}: remoteStatus must be qualified or unqualified`);
    if (provider.remoteStatus === 'qualified' && !isEvidence(provider.qualificationEvidence))
      errors.push(`${host}: remoteStatus qualified needs qualificationEvidence from a production run`);
    if (provider.qualificationEvidence !== undefined && !isEvidence(provider.qualificationEvidence))
      errors.push(`${host}: qualificationEvidence must be a non-empty array of non-empty strings`);
    if (artifactStatus !== provider.remoteStatus)
      errors.push(`${host}: the artifact's status must be its provider's remoteStatus`);
    if (provider.remoteStatus !== 'qualified')
      blockers.push(
        `${host} remote: ${listing.remote.url} is ${provider.remoteStatus} on ${host} (${provider.qualificationNote})`,
      );
  }
  // The shared status claims only what a host packet has proved.
  if (listing.remote.status !== 'qualified' && listing.remote.status !== 'unqualified')
    errors.push('remote.status must be qualified or unqualified');
  if (
    listing.remote.status === 'qualified' &&
    ![listing.providers.claudeConnector, listing.providers.cursorInstall].some(
      (p) => p.remoteStatus === 'qualified' && isEvidence(p.qualificationEvidence),
    )
  )
    errors.push('remote.status qualified needs a provider qualified with qualificationEvidence');
  if (listing.stdio.status !== 'published' && listing.stdio.status !== 'unpublished')
    errors.push('stdio.status must be published or unpublished');

  if (!httpsUrl(claude.serverUrl) || claude.authentication.type !== 'oauth')
    errors.push('claude-connector.json needs an HTTPS server URL and OAuth');
  // The rows are the hosted list's, and that list is the whole catalog.
  if (JSON.stringify(inputs.hosted.map((t) => t.name)) !== JSON.stringify(toolNames))
    errors.push('the hosted tool list and the catalog name different tools');
  for (const t of inputs.hosted) {
    const entry = tools.find((e) => e.name === t.name);
    if (
      entry &&
      JSON.stringify([t.title, t.annotations]) !== JSON.stringify([entry.title, entry.annotations])
    )
      errors.push(`${t.name}: the hosted title or hints differ from the catalog's`);
  }
  if (JSON.stringify(claude.tools) !== JSON.stringify(toolRows(inputs)))
    errors.push('claude-connector.json tools drift');
  for (const t of claude.tools)
    if (typeof t.description !== 'string' || t.description.length === 0)
      errors.push(`claude-connector.json ${t.name} needs the server's description`);
  for (const [claim, needed] of CONNECTOR_CLAIMS)
    for (const name of needed)
      if (claim.test(claude.description ?? '') && !toolNames.includes(name))
        errors.push(
          `claude-connector.json description names something ${name} does, which is not in the catalog`,
        );
  for (const [said, count] of (claude.description ?? '').matchAll(TOOL_COUNT))
    if (
      (/^\d+$/.test(count) ? Number(count) : NUMBER_WORDS.indexOf(count.toLowerCase())) !== toolNames.length
    )
      errors.push(`claude-connector.json description says "${said}"; the catalog has ${toolNames.length}`);
  const claudeText = (field, max) => {
    if (typeof claude[field] !== 'string' || claude[field].length === 0 || claude[field].length > max)
      errors.push(`claude-connector.json ${field} must be 1-${max} characters`);
  };
  claudeText('name', CLAUDE.name);
  claudeText('oneLiner', CLAUDE.oneLiner);
  claudeText('description', CLAUDE.description);
  // The shared categories: the mcp.so draft takes the first (mcpsoSubmission).
  if (
    !Array.isArray(listing.categories) ||
    listing.categories.length === 0 ||
    listing.categories.some((c) => typeof c !== 'string' || c.trim() === '')
  )
    errors.push('listing.json categories must be a non-empty list of non-empty names');
  const categories = claude.categories;
  if (
    !Array.isArray(categories) ||
    categories.length < CLAUDE.categories.min ||
    categories.length > CLAUDE.categories.max ||
    categories.some((c) => typeof c !== 'string' || c.length === 0) ||
    new Set(categories).size !== categories.length
  )
    errors.push('claude-connector.json categories must be 1-5 distinct names');
  // This form's categories are its own list, in the portal's own labels (the shared list's differ), and
  // it keeps every category the published listing shows.
  const { liveListing, ownerHold, ownerConfirm } = listing.providers.claudeConnector;
  if (JSON.stringify(categories) !== JSON.stringify(listing.providers.claudeConnector.categories))
    errors.push('claude-connector.json categories must be providers.claudeConnector.categories, whole');
  if (!Array.isArray(liveListing?.categories) || liveListing.categories.length === 0)
    errors.push('providers.claudeConnector.liveListing must record the published categories');
  for (const live of liveListing?.categories ?? [])
    if (!categories?.includes?.(live))
      errors.push(`claude-connector.json categories must keep the published listing's category ${live}`);
  if (claude.owner !== ownerHold || (ownerHold !== undefined && !/^OWNER: \S/.test(ownerHold)))
    errors.push('claude-connector.json owner must be providers.claudeConnector.ownerHold, an OWNER: line');
  for (const field of ['documentationUrl', 'privacyPolicyUrl'])
    if (!httpsUrl(claude[field])) errors.push(`claude-connector.json ${field} must be an HTTPS URL`);
  if (
    typeof claude.supportContact !== 'string' ||
    !(EMAIL.test(claude.supportContact) || httpsUrl(claude.supportContact))
  )
    errors.push('claude-connector.json supportContact must be an email address or an HTTPS URL');

  // Icons: icons.value (the HTTPS URLs) and icons.files (the committed PNGs) name the same icons,
  // in order, from one named icon set; every host gets them from those two lists.
  const icons = listing.icons;
  const committed = iconFiles(listing);
  if (icons.value !== null) {
    if (!iconSource(icons.source, ['note']))
      errors.push(
        'icons.source must name the Sess logo masters and the 12-hex icon set version the icons come from',
      );
    if (!Array.isArray(icons.value) || icons.value.length === 0 || icons.value.length !== committed.length)
      errors.push('icons.value and icons.files must list the same icons');
    else
      icons.value.forEach((icon, i) => {
        const file = committed[i];
        const expected = iconUrl(listing, file);
        if (icon.src !== expected || !httpsUrl(icon.src))
          errors.push(`icons.value[${i}].src must be ${expected}`);
        if (
          icon.mimeType !== 'image/png' ||
          JSON.stringify(icon.sizes) !== JSON.stringify([`${file.size}x${file.size}`])
        )
          errors.push(`icons.value[${i}] must be image/png with sizes ["${file.size}x${file.size}"]`);
        if (!Number.isInteger(file.size) || file.size < ICON.min)
          errors.push(`icons.files[${i}] must be at least ${ICON.min}x${ICON.min}`);
        if (dirname(file.path) !== ASSETS_DIR || !/^[a-z0-9-]+\.png$/.test(basename(file.path)))
          errors.push(`icons.files[${i}] must be a PNG under ${ASSETS_DIR}/`);
        if (!/^[0-9a-f]{64}$/.test(file.sha256 ?? '')) errors.push(`icons.files[${i}] needs its SHA-256`);
      });
  }
  if (JSON.stringify(server.icons) !== JSON.stringify(icons.value ?? undefined))
    errors.push('server.json icons drift from listing.json icons.value');
  const primary = primaryIcon(listing);
  if (ui.logo !== bundlePath(primary) || ui.composerIcon !== bundlePath(smallIcon(listing)))
    errors.push('plugin.json interface.logo and composerIcon must name the committed icons');
  if (claude.icon !== primary?.path) errors.push('claude-connector.json icon must name the primary icon');
  if (primary && (primary.size !== CLAUDE.icon || claude.iconUrl !== iconUrl(listing, primary)))
    errors.push(
      `claude-connector.json icon must be the ${CLAUDE.icon}x${CLAUDE.icon} PNG, with its served URL`,
    );

  // Owner actions before any submission. These never fail the check.
  if (listing.copy.status !== 'approved')
    blockers.push('all: listing copy is PROPOSED and awaits a maintainer’s line-by-line sign-off');
  for (const item of listing.copy.proposed?.items ?? [])
    blockers.push(`all: PROPOSED words await sign-off: ${item}`);
  // Read from the declaration alone; check-skill.mjs --complete is what asks production.
  const web = ap.skills?.published?.deployments?.[COPIED_DEPLOYMENT];
  for (const { published } of skillFiles(listing))
    if (published?.awaiting?.includes(COPIED_DEPLOYMENT))
      blockers.push(
        `all: public skill ${published.name} is not yet published at ${web}${skillPath(published.name)}; node scripts/check-skill.mjs ${COPIED_DEPLOYMENT} --complete must pass first`,
      );
  if (listing.remote.status !== 'qualified')
    blockers.push(
      `all remote entries: ${listing.remote.url} is ${listing.remote.status} (production host qualification pending)`,
    );
  if (listing.stdio.status !== 'published')
    blockers.push(`MCP Registry and Cursor stdio: ${manifest.name} is ${listing.stdio.status} on npm`);
  const npmPackage = registry.npmPackage;
  if (!listsPackage)
    blockers.push(
      `MCP Registry npm package: deferred (remote-only entry); adding ${manifest.name} needs a successor candidate whose mcpName is ${listing.registryName} (${manifest.name}@${npmPackage.publishedVersion} on npm declares ${npmPackage.publishedMcpName})`,
    );
  else if (
    npmPackage.publishedMcpName !== listing.registryName ||
    npmPackage.publishedVersion !== manifest.version
  )
    blockers.push(
      `MCP Registry: ${manifest.name}@${npmPackage.publishedVersion} on npm declares mcpName ${npmPackage.publishedMcpName}; publish a version whose mcpName is ${listing.registryName} and name it in server.json first`,
    );
  for (const [key, entry] of Object.entries(listing.urls))
    if (entry.status !== 'live')
      blockers.push(`urls.${key}: ${entry.status}${entry.note ? ` (${entry.note})` : ''}`);
  if (listing.icons.value === null)
    blockers.push(
      `all: icon ${listing.icons.status}: no PNG icon yet (square, at least 48x48; OpenAI's primary icon, Claude's icon, the MCP Registry icons); the owner supplies it`,
    );
  else if (listing.icons.status !== 'live')
    blockers.push(
      `MCP Registry and Docker: icon URLs ${listing.icons.status}${listing.icons.note ? ` (${listing.icons.note})` : ''}`,
    );
  const clineIcon = listing.providers.cline.icon;
  if (!committed.some((f) => f.size === ICON.cline) && !clineIcon?.url)
    blockers.push(
      `Cline: needs a ${ICON.cline}x${ICON.cline} PNG at a deployed URL; ${listing.providers.cline.iconNote} (see LISTINGS.md)`,
    );
  if (clineIcon !== undefined && !iconSource(clineIcon.source, [], ['file']))
    errors.push(
      'providers.cline.icon.source must name the Sess logo masters, the file and the 12-hex icon set version',
    );
  // A served URL for Cline's icon is the HTTPS URL of that same file, never another size.
  if (
    clineIcon?.url !== undefined &&
    (!httpsUrl(clineIcon.url) ||
      // source.file is the checked PNG's own name, and that name is Cline's 400.
      clineIcon.source?.file !== basename(clineIcon.path) ||
      !clineIcon.url.endsWith('/icon-400.png') ||
      !clineIcon.url.endsWith(`/${clineIcon.source?.iconSetVersion}/${clineIcon.source?.file}`))
  )
    errors.push(
      'providers.cline.icon.url must be an HTTPS URL of source.file under source.iconSetVersion (…/<iconSetVersion>/icon-400.png)',
    );
  blockers.push(
    `Cline: ${listing.providers.cline.output} has OWNER: lines to resolve, including running Cline with only the README and recording the result`,
  );
  blockers.push(
    `mcp.so: ${listing.providers.mcpso.output} has OWNER: lines to resolve, including signing in and submitting`,
  );
  if (ownerHold !== undefined) blockers.push(`Claude connector: ${connectorPath}: ${ownerHold}`);
  if (ownerConfirm !== undefined) blockers.push(`Claude connector: LISTINGS.md: ${ownerConfirm}`);
  if (ap.openai.demoRecordingUrl === null) blockers.push('OpenAI: no demo recording URL');
  blockers.push(`OpenAI: test cases are ${ap.openai.testCasesStatus}`);
  blockers.push(`OpenAI: ${ap.openai.qualificationNote}`);
  if (listing.providers.cursorInstall.remoteStatus !== 'qualified')
    blockers.push(
      'Cursor: one production round through the one-click install, run by the owner, before submitting',
    );
  blockers.push(`Docker: ${listing.providers.docker.qualificationNote}`);
  blockers.push(
    'OpenAI and Claude: a reviewer test account is needed (for OpenAI it must sign in without email or SMS codes or magic links); enter it in the portal, never in the package',
  );
  return { errors, blockers };
}

// ---------------------------------------------------------------------------------------------
// CLI

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

export function readSchemas(listing, base = root) {
  return {
    registry: readFileSync(join(base, listing.providers.mcpRegistry.schema.vendored), 'utf8'),
  };
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

async function loadInputs() {
  const dist = join(root, 'dist');
  if (!existsSync(join(dist, 'tools.js'))) throw new Error('dist/ is missing: run npm run build first');
  const { TOOL_CATALOG, RECEIPT_CHECK } = await import(pathToFileURL(join(dist, 'tools.js')).href);
  const { ENV } = await import(pathToFileURL(join(dist, 'config.js')).href);
  const { hostedTools } = await import(pathToFileURL(join(dist, 'http.js')).href);
  const tools = catalogTools(TOOL_CATALOG);
  return {
    listing: readJson('listing.json'),
    manifest: readJson('package.json'),
    // Every tool of the release, sess_answer included, with the scopes it needs and where it is
    // listed: the one catalog (src/tools.ts TOOL_CATALOG) every host's output derives from.
    tools,
    // The same tools as a hosted connection with every permission lists them, including the HTTP
    // transport's receipt limits, without opening a connection or loading a key. The full sixteen,
    // as served on an SDK with checkReceiptFile's archivalRecord option (0.12.1), whatever SDK is
    // installed where it is generated; an SDK without the option (sess_verify_record absent) is a
    // separate control in the tests.
    hosted: hostedTools(toolScopes(tools), { receipts: true, checkingRecords: true }),
    envNames: Object.values(ENV).filter((name) => name !== ENV.insecureLocalhost),
    receiptCheck: RECEIPT_CHECK,
  };
}

async function main(mode) {
  if (mode !== 'write' && mode !== 'check') throw new Error('usage: node scripts/listing.mjs write|check');
  const inputs = await loadInputs();
  const files = generate(inputs);
  // The fixture includes raw schemas and examples. Only the actual listings are submission copy.
  const outputs = new Map(files);
  // Claude's eval runner uses _tools.json as the tools/list result: the full hosted list.
  outputs.set('listings/plugin-evals/mocks/sess/_tools.json', formatJson({ tools: inputs.hosted }));
  const problems = [];
  if (mode === 'write') {
    for (const [path, content] of outputs) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    writeFileSync(join(root, CLAUDE_ICON), readFileSync(join(root, CLAUDE_ICON_SOURCE)));
    for (const [from, to] of bundleCopies(inputs.listing)) {
      mkdirSync(dirname(join(root, to)), { recursive: true });
      writeFileSync(join(root, to), readFileSync(join(root, from)));
    }
  } else {
    for (const [from, to] of bundleCopies(inputs.listing)) {
      const full = join(root, to);
      if (!existsSync(full)) problems.push(`${to} is missing; run npm run listing`);
      else if (!existsSync(join(root, from)) || !readFileSync(full).equals(readFileSync(join(root, from))))
        problems.push(`${to} is not a byte copy of ${from}; run npm run listing`);
    }
    for (const [path, content] of outputs) {
      const full = join(root, path);
      if (!existsSync(full)) problems.push(`${path} is missing; run npm run listing`);
      else if (readFileSync(full, 'utf8') !== content)
        problems.push(`${path} is out of date; run npm run listing`);
    }
  }
  const onDisk = (dir) => walk(join(root, dir)).map((full) => relative(root, full).split(sep).join('/'));
  problems.push(...checkUnlistedFiles(inputs.listing, files.keys(), onDisk));
  problems.push(...checkClaudeImages(onDisk(PLUGIN_DIR)));
  const { errors, blockers } = validate(inputs, files, readSchemas(inputs.listing));
  problems.push(...errors);
  problems.push(
    ...checkIconFiles(inputs.listing, (path) =>
      existsSync(join(root, path)) ? readFileSync(join(root, path)) : undefined,
    ),
  );
  problems.push(
    ...checkSkillFiles(
      inputs.listing,
      inputs.tools.map((t) => t.name),
      (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path)) : undefined),
    ),
  );
  // Every workflow of the plugin, read from its folders, has its public web skill.
  problems.push(...webSkillProblems(inputs.listing, readRepository()));
  problems.push(...checkPackets(inputs.listing, readFileSync(join(root, 'LISTINGS.md'), 'utf8')));
  problems.push(...checkOneSource(inputs, files, readFileSync(join(root, 'README.md'), 'utf8')));
  for (const path of outputs.keys()) console.log(`${mode === 'write' ? 'wrote' : 'checked'} ${path}`);
  // A skill whose words copy.proposed.items names is pinned but not signed, and says so.
  const unsigned = (path) =>
    (inputs.listing.copy.proposed?.items ?? []).some((item) => item.startsWith(path));
  for (const skill of skillFiles(inputs.listing))
    console.log(
      `checked ${skill.path} (${unsigned(skill.path) ? 'pinned; PROPOSED words, not signed' : 'signed, pinned'})`,
    );
  console.log('\nSubmission blockers (owner actions; they do not fail this check):');
  for (const b of blockers) console.log(`- ${b}`);
  if (problems.length) {
    console.error(`\nlisting check failed:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(
      '\nlisting artifacts are generated from listing.json and valid against the pinned schema and the documented rules.',
    );
    console.log('This is not a submission, and a generated file is not evidence of an accepted listing.');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv[2]).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
