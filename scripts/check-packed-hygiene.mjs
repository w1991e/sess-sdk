// Packed-tarball hygiene guard for every published @sess.si package. Plain Node, no dependencies:
// it reads the exact .tgz bytes npm pack produced (gzip + ustar/pax, parsed here) and refuses
// anything a public package must not carry. Called by each package's packed check (root
// scripts/check-package.mjs, adapters/mcp and adapters/openclaw scripts/check-package.mjs,
// create-agent/scripts/release-guard.mjs pack), so every release workflow enforces it.
//
//   node scripts/check-packed-hygiene.mjs <package.tgz> [...]
//
// The same module's process table (PROCESS_RULES) also checks every tracked file at the tip, so
// private process references cannot come back into the public repository either:
//
//   node scripts/check-packed-hygiene.mjs --tracked
//
// The references still deferred are a baseline, scripts/public-source-pending.json: per exact file,
// its reason and each finding held there (rule, matched text, count). No directory is exempt. The
// check fails on a finding in a file not in the baseline, on a finding a baseline file does not
// record or more occurrences of one than recorded, and on fewer than recorded (then regenerate
// it in the same change; the write mode only lowers or drops, so the baseline only shrinks):
//
//   node scripts/check-packed-hygiene.mjs --write-pending
//   node scripts/check-packed-hygiene.mjs --write-pending --add <file> [...] --reason <text>
//
// --add admits named files not yet in the baseline, explicitly and visibly in review. The
// baseline lists the very words the check refuses, so it is the one tracked path the tip check
// does not read besides NOTICE; it is strictly validated instead (every recorded text must match
// its rule and be found in its file, every reason must pass the table) and is never packed.
//
// The table also checks the messages of a pull request's own commits (CI passes the pull
// request's base..head):
//
//   node scripts/check-packed-hygiene.mjs --messages <base>..<head>
//
// Findings name file:line, the rule and its reason. A credential-shaped match is never echoed.
// Self-test: node --test scripts/test-packed-hygiene.mjs
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

/** Paths no published package ships. Matched against the path inside the package. */
export const PATH_RULES = [
  {
    id: 'source-map',
    pattern: /\.map$/i,
    reason: 'source maps expose build layout and are not needed at runtime',
  },
  {
    // No package ships a spec/ documentation directory today, so there is no exception.
    id: 'test-or-fixture',
    pattern: /(?:^|\/)(?:tests?|__tests__|fixtures?|specs?)\/|\.(?:test|spec)\.[^/]+$/i,
    reason: 'tests and fixtures are development material, not package content',
  },
];

/** Hosts a packed file may name in a URL. Everything else is refused. */
export const PUBLIC_HOSTS = new Set([
  'sess.si',
  'api.sess.si',
  'app.sess.si',
  'mcp.sess.si',
  'docs.sess.si',
  'github.com',
  'registry.npmjs.org',
  'www.npmjs.com',
  'slsa.dev',
  'www.apache.org',
  'modelcontextprotocol.io',
  'static.modelcontextprotocol.io',
  'www.w3.org',
  'www.nayuki.io',
  'creativecommons.org',
  'api.met.no',
  'www.weather.gov',
  'api.weather.gov',
  'example.com',
  // The JSON Schema dialect identifier a response schema carries: compared as text, never fetched.
  'json-schema.org',
]);
/** Loopback literals: documented local test flags only ever point at the caller's own machine. */
export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/**
 * Not hosts: documentation placeholders (`scheme://host[:port]`) and runtime-built URLs whose
 * authority is a template interpolation (`http://${host}`) or absent (`https://` in prose).
 */
export const PLACEHOLDER_HOSTS = new Set(['', 'host']);
const isTemplateHost = (host) => host.startsWith('$');
/** Refused with a specific reason (they are also absent from PUBLIC_HOSTS). */
export const DENIED_HOSTS = [
  { pattern: /(?:^|\.)preview\.sess\.si$/, reason: 'preview environment host' },
  { pattern: /(?:^|\.)ondigitalocean\.app$/, reason: 'hosting provider default host (non-public)' },
  { pattern: /(?:^|\.)sigstage\.dev$/, reason: 'staging host' },
  { pattern: /(?:^|[.-])staging(?:[.-]|$)/, reason: 'staging host' },
  { pattern: /\.(?:internal|local)$/, reason: 'private network host' },
];

/**
 * Private process and private-repository references. sess-sdk and its packages are public; the
 * Sess runtime repository (its name, paths, workspace package names, pull requests and commits),
 * the names of the roles in its process and the numbers of its records are not. These rules run
 * on every packed file (CONTENT_RULES; for the root SDK, see processRulesFor) and on every tracked
 * file at the tip (scanTracked), where a file named NOTICE and the baseline (PENDING_FILE) are the
 * exceptions.
 *
 * Each pattern is written so that its own source text does not match it (a one-letter class
 * such as [A], or an escaped slash), so this file passes the check it defines; comments here
 * describe the shapes instead of quoting them. Public names stay legal: the public SDK repository,
 * the published MCP registry namespaces (io.github.<owner>/sess, si.sess/sess), the @sess.si
 * scope and sess.si hosts.
 */
export const PROCESS_RULES = [
  { id: 'internal-docs', pattern: /\bDOCS\//, reason: 'internal monorepo document path' },
  { id: 'internal-execution', pattern: /\bEXECUTION\//, reason: 'internal execution record path' },
  { id: 'agent-config', pattern: /\.claude\//, reason: 'internal agent configuration path' },
  {
    id: 'private-repo-path',
    // A path inside the runtime repository: its apps, its workspace packages, its infrastructure.
    pattern:
      /(?<![\w.@/-])(?:apps\/(?:api|app|site|worker|runtime|control-room|protocol-lab)|packages\/(?:spec|core|security|evidence|db|renderer|events|conformance|agent-target|session-web|adapter-[\w-]+|sdk-[\w-]+)|infra\/digitalocean)\//,
    reason: 'private repository path',
  },
  {
    id: 'private-package',
    // A runtime workspace package name in its private scope. The SDK's own historical name in
    // that scope (sdk) and the public @sess.si scope are not private.
    pattern: /(?<![\w.-])@sess\/(?!sdk\b)[a-z][\w-]*/,
    reason: 'private repository package name',
  },
  {
    id: 'private-repo',
    // The runtime repository by its owner/name. Preceded by a dot it is the published MCP
    // registry namespace, and followed by -sdk it is this public repository.
    pattern: /(?<![\w.-])w1991e\/sess(?![\w-])/,
    reason: 'private repository name',
  },
  {
    id: 'private-pr',
    // A repository name (with or without its owner, optionally "master,"), optionally PR, then #n.
    pattern: /(?<![\w@/.-])(?:w1991e\/)?sess(?:-sdk)?(?:\s+master,)?\s+(?:PR\s+)?#\d+/i,
    reason: 'private repository pull request reference',
  },
  {
    id: 'private-commit',
    pattern: /(?<![\w@/.-])sess\s+(?:commit\s+|at\s+)?[0-9a-f]{40}\b/i,
    reason: 'private repository commit reference',
  },
  { id: 'internal-review', pattern: /\bASTR[A]\b/, reason: 'internal review process name' },
  {
    id: 'internal-decision-maker',
    pattern: /\bfounde[r]s?\b/i,
    reason: 'internal decision-maker reference',
  },
  {
    id: 'internal-agent-process',
    pattern: /\borchestrato[r]s?\b/i,
    reason: 'internal agent process reference',
  },
  { id: 'internal-signer', pattern: /\bFabl[e]\b/, reason: 'internal signer name' },
  {
    id: 'internal-row-id',
    // A capital L, a hyphen and digits, standing alone (not inside a longer token).
    pattern: /(?<![\w-])L-\d+(?![\w-])/,
    reason: 'internal ledger row id',
  },
  {
    id: 'internal-decision',
    // A decision's four-digit number, or an amendment's number. The plain words are English.
    pattern: /\b[Dd]ecisions?\s+0\d{3}\b|\bAmendments?\s+\d+\b/,
    reason: 'internal decision or amendment number',
  },
  {
    id: 'internal-mailbox',
    // The word message followed by a number of two or more digits. A message is ordinary text.
    pattern: /\bmessages?\s+\d{2,}\b/i,
    reason: 'internal mailbox message number',
  },
  {
    id: 'internal-train',
    // The delivery train's word, as a whole word only (cart, card and careful are other words).
    pattern: /\bcar[s]?\b/i,
    reason: 'internal delivery train word',
  },
  {
    id: 'local-path',
    // A home directory followed by a user name and a slash.
    pattern: /\/Users\/[\w.-]+\/|\/home\/[\w.-]+\//,
    reason: 'local machine path',
  },
];

/** Text rules applied line by line to every packed text file. */
export const CONTENT_RULES = [
  {
    id: 'source-map-comment',
    pattern: /[#@]\s*sourceMappingURL\s*=/,
    reason: 'source map references point at files that are not shipped',
  },
  {
    // Catches these hosts even without a scheme, or after a template interpolation.
    id: 'non-public-host-name',
    pattern: /(?:\bpreview\.sess\.si|\.ondigitalocean\.app|\bsigstage\.dev)\b/i,
    reason: 'preview, staging or hosting-provider host name',
  },
  // Credential-shaped strings. secret: true means the matched text is never printed.
  {
    id: 'sess-credential',
    pattern: /sess_(?:sk|mg|tk|mk)_[A-Za-z0-9_-]{16,}/,
    reason: 'Sess owner/management/token credential shape',
    secret: true,
  },
  {
    id: 'human-link-token',
    // At least the token length: a token glued to more token characters is still a token.
    pattern: /\/s\/[A-Za-z0-9_-]{43,}|\/n\/[A-Za-z0-9_-]{22,}/,
    reason: 'human link capability token shape (/s/<43+ chars> or /n/<22+ chars>)',
    secret: true,
  },
  {
    id: 'stripe-key',
    pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{8,}|\bsk_test_[A-Za-z0-9]{8,}/,
    reason: 'payment provider secret key shape',
    secret: true,
  },
  {
    id: 'github-token',
    pattern: /\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/,
    reason: 'GitHub token shape',
    secret: true,
  },
  { id: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/, reason: 'npm token shape', secret: true },
  { id: 'aws-key', pattern: /\bAKIA[0-9A-Z]{16}\b/, reason: 'AWS access key ID shape', secret: true },
  {
    id: 'private-key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    reason: 'private key PEM header',
    secret: true,
  },
  {
    id: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
    reason: 'JWT-shaped string',
    secret: true,
  },
  // Model-provider keys: the adapters and recipes are run with these, so they must never ship.
  // \b before sk keeps words such as task- or desk- out; each body is long and key-alphabet only.
  {
    id: 'anthropic-key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/,
    reason: 'Anthropic API/admin key shape (sk-ant-api03-, sk-ant-admin01-)',
    secret: true,
  },
  {
    id: 'openai-key',
    pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/,
    reason: 'OpenAI project, service-account or admin key shape',
    secret: true,
  },
  {
    // Legacy OpenAI keys: sk- then 32+ letters and digits with at least one digit (not prose).
    id: 'openai-legacy-key',
    pattern: /\bsk-(?=[A-Za-z]*\d)[A-Za-z0-9]{32,}(?![\w-])/,
    reason: 'OpenAI legacy secret key shape',
    secret: true,
  },
  {
    id: 'openrouter-key',
    pattern: /\bsk-or-v1-[A-Za-z0-9]{32,}/,
    reason: 'OpenRouter API key shape',
    secret: true,
  },
  {
    id: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}(?![\w-])/,
    reason: 'Google API key shape',
    secret: true,
  },
  // No Cursor API key format is publicly documented, so there is no Cursor-specific rule.
  // Internal references about a development checkout or machine, refused in packed files only
  // (the repository's own recipe tests legitimately exercise git worktrees).
  { id: 'internal-worktree', pattern: /\bworktrees?\b/i, reason: 'internal development checkout reference' },
  { id: 'local-keychain', pattern: /\bKeychain\b/i, reason: 'local credential store reference' },
  // Private process and private-repository references: the same table as the tip check.
  ...PROCESS_RULES,
];

/** A URL with userinfo (user[:password]@host) is a secret finding: the match is never printed. */
export const URL_USERINFO_REASON = 'URL carries userinfo (user[:password]@), a credential position';
const URL_USERINFO_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/'"`<>]*@/gi;
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/?#'"`<>()[\]{}\\,;|]*)/gi;

/** The host a URL authority names, lower-cased, without userinfo or port. */
export function hostOf(authority) {
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1).toLowerCase();
  if (hostPort.startsWith('[')) return hostPort.slice(0, hostPort.indexOf(']') + 1);
  return hostPort.replace(/:\d*$/, '').replace(/\.$/, '');
}

/** Why a URL host is refused, or null when it is public or loopback. */
export function hostFinding(host) {
  if (PUBLIC_HOSTS.has(host) || LOOPBACK_HOSTS.has(host)) return null;
  if (PLACEHOLDER_HOSTS.has(host) || isTemplateHost(host)) return null;
  const denied = DENIED_HOSTS.find((d) => d.pattern.test(host));
  return denied ? denied.reason : 'host is not on the public allowlist';
}

const excerpt = (text) => (text.length > 80 ? `${text.slice(0, 77)}...` : text);

/** Findings of the given text rules on one line. match is omitted for credential rules. */
function lineFindings(file, line, text, rules) {
  const findings = [];
  for (const rule of rules) {
    const match = text.match(rule.pattern);
    if (match)
      findings.push({
        file,
        line,
        rule: rule.id,
        reason: rule.reason,
        ...(rule.secret ? {} : { match: excerpt(match[0]) }),
      });
  }
  return findings;
}

/**
 * Tracked files the tip check does not read, by file name: NOTICE. The baseline (PENDING_FILE) is
 * the one other, by exact path: it records the deferred words and is validated instead.
 */
export const TRACKED_EXCEPTIONS = new Set(['NOTICE']);

/**
 * The tip check: PROCESS_RULES over every file git tracks under root (index paths, working-tree
 * bytes; a symbolic link is checked as its target text). Returns { files, findings }.
 */
export function scanTracked(root = process.cwd()) {
  const paths = trackedPaths(root);
  if (!paths.length) throw new Error('public-source: no tracked files; the check cannot pass.');
  const findings = [];
  let files = 0;
  for (const path of paths) {
    if (TRACKED_EXCEPTIONS.has(basename(path)) || path === PENDING_FILE) continue;
    const bytes = trackedBytes(root, path);
    // A tracked file deleted in the working tree is not public text at this tip.
    if (!bytes) continue;
    files += 1;
    if (bytes.subarray(0, 8192).includes(0)) continue;
    bytes
      .toString('utf8')
      .split(/\r?\n/)
      .forEach((text, index) => findings.push(...lineFindings(path, index + 1, text, PROCESS_RULES)));
  }
  return { files, findings };
}

function trackedPaths(root) {
  const listed = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return listed.split('\0').filter(Boolean);
}

/** A tracked file's working-tree bytes (a symbolic link as its target text), or null if gone. */
function trackedBytes(root, path) {
  const absolute = join(root, path);
  try {
    const info = lstatSync(absolute);
    return info.isSymbolicLink() ? Buffer.from(readlinkSync(absolute)) : readFileSync(absolute);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The baseline of deferred findings, relative to the repository root; never packed. */
export const PENDING_FILE = 'scripts/public-source-pending.json';
const PENDING_COMMENT =
  'Written by node scripts/check-packed-hygiene.mjs --write-pending; only reasons are written by hand. The findings still deferred, per exact file: rule, matched text and count. The tip check fails on any other finding, on more occurrences than recorded and on fewer (then rewrite it: the write mode only lowers or drops).';

const keyOf = (rule, text) => `${rule}\0${text}`;
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Every occurrence of a process reference in one tracked file, counted by rule and matched text
 * (every match on a line, not only the first). Returns a Map of keyOf(rule, text) to count; an
 * empty Map for a file that is gone, untracked or binary.
 */
export function fileOccurrences(root, path, tracked = new Set(trackedPaths(root))) {
  const counts = new Map();
  if (!tracked.has(path)) return counts;
  const bytes = trackedBytes(root, path);
  if (!bytes || bytes.subarray(0, 8192).includes(0)) return counts;
  for (const line of bytes.toString('utf8').split(/\r?\n/))
    for (const rule of PROCESS_RULES) {
      const global = new RegExp(rule.pattern.source, `${rule.pattern.flags.replace('g', '')}g`);
      for (const [text] of line.matchAll(global)) {
        if (!text) continue;
        const key = keyOf(rule.id, text);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  return counts;
}

function baselineError(message) {
  return new Error(`${PENDING_FILE}: ${message}`);
}

/** The canonical text of a baseline: files by path, findings by rule then text. */
export function serializeBaseline(files) {
  const sorted = [...files]
    .sort((a, b) => byKey(a.path, b.path))
    .map(({ path, reason, findings }) => ({
      path,
      reason,
      findings: [...findings]
        .sort((a, b) => byKey(keyOf(a.rule, a.text), keyOf(b.rule, b.text)))
        .map(({ rule, text, count }) => ({ rule, text, count })),
    }));
  return `${JSON.stringify({ $comment: PENDING_COMMENT, files: sorted }, null, 2)}\n`;
}

/**
 * Reads and strictly validates the baseline: exact relative paths (no globs, no directories),
 * one-line reasons that pass the process table, findings whose text matches their rule, counts
 * of at least 1, no extra fields, no duplicates, in canonical order and form. A missing file is
 * an empty baseline.
 */
export function loadBaseline(root = process.cwd()) {
  let text;
  try {
    text = readFileSync(join(root, PENDING_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(text);
  const exactKeys = (value, keys, where) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw baselineError(`${where} must be an object.`);
    const found = Object.keys(value);
    if (found.length !== keys.length || found.some((key, i) => key !== keys[i]))
      throw baselineError(`${where} must have exactly the fields ${keys.join(', ')}, in that order.`);
  };
  exactKeys(parsed, ['$comment', 'files'], 'the baseline');
  if (parsed.$comment !== PENDING_COMMENT) throw baselineError('$comment is not the written one.');
  if (!Array.isArray(parsed.files)) throw baselineError('"files" must be a list.');
  const rules = new Map(PROCESS_RULES.map((rule) => [rule.id, rule]));
  for (const [index, entry] of parsed.files.entries()) {
    exactKeys(entry, ['path', 'reason', 'findings'], `files[${index}]`);
    const { path, reason, findings } = entry;
    if (typeof path !== 'string' || !path || /[*?\\]|^\/|\/$|(^|\/)\.\.?(\/|$)/.test(path))
      throw baselineError(`an entry needs an exact relative file path (${JSON.stringify(path)}).`);
    if (path === PENDING_FILE) throw baselineError('the baseline cannot list itself.');
    if (typeof reason !== 'string' || !reason.trim() || /[\r\n]/.test(reason))
      throw baselineError(`${path} needs a one-line reason.`);
    if (lineFindings(PENDING_FILE, 0, reason, PROCESS_RULES).length)
      throw baselineError(`${path}'s reason carries a reference the table refuses.`);
    if (!Array.isArray(findings) || !findings.length)
      throw baselineError(`${path} needs at least one finding.`);
    for (const [i, finding] of findings.entries()) {
      exactKeys(finding, ['rule', 'text', 'count'], `${path} findings[${i}]`);
      const rule = rules.get(finding.rule);
      if (!rule) throw baselineError(`${path}: ${JSON.stringify(finding.rule)} is not a process rule.`);
      if (typeof finding.text !== 'string' || !finding.text || /[\r\n]/.test(finding.text))
        throw baselineError(`${path}: a finding needs its one-line matched text.`);
      const whole = finding.text.match(rule.pattern);
      if (!whole || whole[0] !== finding.text)
        throw baselineError(`${path}: ${JSON.stringify(finding.text)} is not a match of ${rule.id}.`);
      if (!Number.isInteger(finding.count) || finding.count < 1)
        throw baselineError(`${path}: ${finding.rule} count must be a whole number of at least 1.`);
    }
  }
  if (serializeBaseline(parsed.files) !== text)
    throw baselineError(
      'not in canonical form (sorted, no duplicates, as written); rewrite it with --write-pending.',
    );
  const paths = parsed.files.map((entry) => entry.path);
  if (new Set(paths).size !== paths.length) throw baselineError('a path is listed twice.');
  for (const { path, findings } of parsed.files) {
    const keys = findings.map((f) => keyOf(f.rule, f.text));
    if (new Set(keys).size !== keys.length) throw baselineError(`${path} lists a finding twice.`);
  }
  return parsed.files;
}

/**
 * Holds the tip against the baseline. Returns { unlisted, grown, shrunk, held }: findings in files
 * the baseline does not name; per baseline file, every rule and text found more often than
 * recorded (or not recorded at all); every one found less often (or not at all); and the count
 * of occurrences held. unlisted and grown fail as references that came back; shrunk fails until
 * the baseline is rewritten with --write-pending in the same change.
 */
export function compareBaseline(root, findings, files) {
  const listed = new Set(files.map((entry) => entry.path));
  const unlisted = findings.filter((f) => !listed.has(f.file));
  const tracked = new Set(trackedPaths(root));
  const grown = [];
  const shrunk = [];
  let held = 0;
  for (const { path, findings: recorded } of files) {
    const found = fileOccurrences(root, path, tracked);
    const expected = new Map(recorded.map((f) => [keyOf(f.rule, f.text), f.count]));
    for (const [key, count] of found) {
      const [rule, text] = key.split('\0');
      const was = expected.get(key) ?? 0;
      if (count > was) grown.push({ path, rule, text, recorded: was, found: count });
      held += Math.min(count, was);
    }
    for (const [key, was] of expected) {
      const count = found.get(key) ?? 0;
      const [rule, text] = key.split('\0');
      if (count < was) shrunk.push({ path, rule, text, recorded: was, found: count });
    }
  }
  return { unlisted, grown, shrunk, held };
}

/**
 * The write mode. Rewrites the baseline from the tip, lowering counts and dropping findings and
 * files no longer found. It never adds: it refuses when a listed file holds a finding it does not
 * record or more of one, and it leaves out findings in files it does not list (the tip check still
 * refuses them), except the files named in `add`: each not yet listed, with its findings today,
 * under `reason`. Returns the new files.
 */
export function rewriteBaseline(root = process.cwd(), { add = [], reason } = {}) {
  const files = loadBaseline(root);
  const listed = new Set(files.map((entry) => entry.path));
  for (const path of add)
    if (listed.has(path)) throw baselineError(`${path} is already listed; a listed file only shrinks.`);
  if (add.length && (typeof reason !== 'string' || !reason.trim()))
    throw baselineError('--add needs --reason <text>.');
  const { findings } = scanTracked(root);
  const { grown } = compareBaseline(root, findings, files);
  const refused = grown.map(
    (g) => `${g.path} ${g.rule} [${g.text}]: ${g.found} found, ${g.recorded} recorded`,
  );
  if (refused.length)
    throw baselineError(`the write mode only lowers or drops; refused:\n  ${refused.join('\n  ')}`);
  const tracked = new Set(trackedPaths(root));
  const entryOf = (path, why) => ({
    path,
    reason: why,
    findings: [...fileOccurrences(root, path, tracked)].map(([key, count]) => {
      const [rule, text] = key.split('\0');
      return { rule, text, count };
    }),
  });
  const next = [
    ...files.map((entry) => entryOf(entry.path, entry.reason)),
    ...add.map((path) => entryOf(path, reason)),
  ];
  for (const entry of next)
    if (add.includes(entry.path) && !entry.findings.length)
      throw baselineError(`${entry.path} has no finding to add.`);
  const kept = next.filter((entry) => entry.findings.length);
  mkdirSync(dirname(join(root, PENDING_FILE)), { recursive: true });
  writeFileSync(join(root, PENDING_FILE), serializeBaseline(kept));
  // Read back through the validator, so the write mode never leaves a baseline the check refuses.
  return loadBaseline(root);
}

/**
 * The message check: PROCESS_RULES over the messages of the commits in `range` (`base..head`, the
 * pull request's own commits; a range is required, so merged history is never read). Findings name
 * the commit's short hash and the message line. Returns { commits, findings }.
 */
export function scanMessages(range, root = process.cwd()) {
  if (!/^[^\s.][^\s]*\.\.[^\s.][^\s]*$/.test(range))
    throw new Error(`public-source: a commit range base..head is required, not ${JSON.stringify(range)}`);
  const log = execFileSync('git', ['log', '--format=%h%x00%B%x1e', range, '--'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const findings = [];
  let commits = 0;
  for (const record of log.split('\x1e')) {
    const [hash, message] = record.replace(/^\n/, '').split('\0');
    if (!hash || message === undefined) continue;
    commits += 1;
    message
      .split(/\r?\n/)
      .forEach((text, index) =>
        findings.push(...lineFindings(`commit ${hash}`, index + 1, text, PROCESS_RULES)),
      );
  }
  return { commits, findings };
}

/**
 * Scans packed entries ({ path, bytes }) and returns findings { file, line, rule, reason, match? }.
 * match is omitted for credential rules.
 */
export function scanEntries(entries, { processRules = true } = {}) {
  const rules = processRules ? CONTENT_RULES : CONTENT_RULES.filter((r) => !PROCESS_RULES.includes(r));
  const findings = [];
  for (const { path, bytes } of entries) {
    for (const rule of PATH_RULES)
      if (rule.pattern.test(path)) findings.push({ file: path, line: 0, rule: rule.id, reason: rule.reason });
    // Binary files (a NUL byte) are covered by the path rules only.
    if (bytes.subarray(0, 8192).includes(0)) continue;
    const lines = bytes.toString('utf8').split(/\r?\n/);
    lines.forEach((text, index) => {
      const line = index + 1;
      findings.push(...lineFindings(path, line, text, rules));
      // Any userinfo is refused before a host is judged, and never echoed: it is where a URL
      // carries a password or token, whatever the host. Fail closed: an @ anywhere before the
      // path (even after a stray ? or #) counts.
      for (const _ of text.matchAll(URL_USERINFO_PATTERN))
        findings.push({ file: path, line, rule: 'url-userinfo', reason: URL_USERINFO_REASON });
      for (const [, authority] of text.matchAll(URL_PATTERN)) {
        const host = hostOf(authority);
        const reason = hostFinding(host);
        if (reason)
          findings.push({ file: path, line, rule: 'non-public-host', reason, match: excerpt(host) });
      }
    });
  }
  return findings;
}

/** Regular-file entries of a gzip'd tar archive, with npm's leading package/ removed. */
export function readTarball(bytes) {
  const tar = gunzipSync(bytes);
  const entries = [];
  let offset = 0;
  let pax = {};
  let longName = null;
  const field = (block, start, length) => {
    const raw = block.subarray(start, start + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? length : end).toString('utf8');
  };
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(field(header, 124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('Malformed tar header size.');
    const type = String.fromCharCode(header[156] || 48);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (body.length !== size) throw new Error('Truncated tar archive.');
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      pax = {};
      for (const record of body.toString('utf8').split('\n')) {
        const m = /^\d+ ([^=]+)=(.*)$/.exec(record);
        if (m) pax[m[1]] = m[2];
      }
      continue;
    }
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'g') continue;
    let path = field(header, 0, 100);
    const prefix = field(header, 257, 6).startsWith('ustar') ? field(header, 345, 155) : '';
    if (prefix) path = `${prefix}/${path}`;
    path = pax.path ?? longName ?? path;
    pax = {};
    longName = null;
    if (type !== '0' && type !== '\0' && type !== '7') {
      // Directories carry no content; links and devices have no place in a package.
      if (type !== '5') entries.push({ path: path.replace(/^package\//, ''), bytes: Buffer.alloc(0), type });
      continue;
    }
    entries.push({ path: path.replace(/^package\//, ''), bytes: Buffer.from(body) });
  }
  return entries;
}

/**
 * Whether the process table applies to a package whose bytes are pinned to a published version.
 * The published bytes of `pinnedVersion` stay as published, so they are not refused; any other
 * version (the next one being prepared) is held to the table. Every other rule always applies.
 */
export function processRulesFor(version, pinnedVersion) {
  if (typeof version !== 'string' || typeof pinnedVersion !== 'string' || !version || !pinnedVersion)
    throw new Error('processRulesFor: both versions are required.');
  return version !== pinnedVersion;
}

/** Scans one packed .tgz. Returns { files, findings }. options.processRules defaults to true. */
export function checkTarball(tgzPath, options = {}) {
  const entries = readTarball(readFileSync(tgzPath));
  const findings = scanEntries(
    entries.filter((e) => !e.type),
    options,
  );
  for (const e of entries.filter((x) => x.type))
    findings.push({ file: e.path, line: 0, rule: 'non-file-entry', reason: `tar entry type ${e.type}` });
  return { files: entries.length, findings };
}

export function formatFinding(f) {
  return `${f.file}:${f.line} ${f.rule}: ${f.reason}${f.match ? ` [${f.match}]` : ''}`;
}

/** Throws with every finding listed when the tarball is not clean; returns the file count. */
export function assertPackedHygiene(tgzPath, options = {}) {
  const { files, findings } = checkTarball(tgzPath, options);
  if (findings.length)
    throw new Error(
      `packed-hygiene: ${findings.length} finding(s) in ${tgzPath}:\n  ${findings.map(formatFinding).join('\n  ')}`,
    );
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const paths = process.argv.slice(2);
  if (paths.length === 1 && paths[0] === '--tracked') {
    const { files, findings } = scanTracked();
    const baseline = loadBaseline();
    const { unlisted, grown, shrunk, held } = compareBaseline(process.cwd(), findings, baseline);
    if (unlisted.length || grown.length || shrunk.length) {
      console.error(
        `public-source: FAIL (${files} tracked files, ${unlisted.length} findings in files not in the baseline, ${grown.length} grown and ${shrunk.length} shrunk baseline findings)`,
      );
      for (const f of unlisted) console.error(`  ${formatFinding(f)}`);
      for (const g of grown)
        console.error(
          `  ${g.path} ${g.rule} [${g.text}]: ${g.found} found, ${g.recorded} recorded in ${PENDING_FILE}; a deferred reference cannot grow`,
        );
      for (const s of shrunk)
        console.error(`  ${s.path} ${s.rule} [${s.text}]: ${s.found} found, ${s.recorded} recorded`);
      if (shrunk.length)
        console.error(
          `  Deferred references were removed: run node scripts/check-packed-hygiene.mjs --write-pending and commit ${PENDING_FILE} in the same change.`,
        );
      process.exit(1);
    }
    console.log(`public-source: PASS (${files} tracked files)`);
    if (baseline.length)
      console.log(
        `public-source: ${held} occurrences held in ${baseline.length} baseline files (${PENDING_FILE})`,
      );
    process.exit(0);
  }
  if (paths[0] === '--write-pending') {
    const add = [];
    let reason;
    for (let i = 1; i < paths.length; i += 2) {
      if (paths[i] === '--add' && paths[i + 1]) add.push(paths[i + 1]);
      else if (paths[i] === '--reason' && paths[i + 1] !== undefined && reason === undefined)
        reason = paths[i + 1];
      else {
        console.error(
          'usage: node scripts/check-packed-hygiene.mjs --write-pending [--add <file> ... --reason <text>]',
        );
        process.exit(2);
      }
    }
    if (reason !== undefined && !add.length) {
      console.error('public-source: --reason is only for --add.');
      process.exit(2);
    }
    try {
      const written = rewriteBaseline(process.cwd(), { add, reason });
      const occurrences = written.reduce(
        (sum, entry) => sum + entry.findings.reduce((n, f) => n + f.count, 0),
        0,
      );
      console.log(
        `public-source: wrote ${PENDING_FILE} (${written.length} files, ${occurrences} occurrences)`,
      );
      process.exit(0);
    } catch (error) {
      console.error(`public-source: ${error.message}`);
      process.exit(1);
    }
  }
  if (paths.length === 2 && paths[0] === '--messages') {
    const { commits, findings } = scanMessages(paths[1]);
    if (findings.length) {
      console.error(`public-source: FAIL (${commits} commit messages, ${findings.length} findings)`);
      for (const f of findings) console.error(`  ${formatFinding(f)}`);
      process.exit(1);
    }
    console.log(`public-source: PASS (${commits} commit messages)`);
    process.exit(0);
  }
  if (!paths.length || paths.includes('--tracked') || paths.includes('--messages')) {
    console.error(
      'usage: node scripts/check-packed-hygiene.mjs <package.tgz> [...] | --tracked | --write-pending [--add <file> ... --reason <text>] | --messages <base>..<head>',
    );
    process.exit(2);
  }
  let failed = false;
  for (const path of paths) {
    const { files, findings } = checkTarball(path);
    if (findings.length) {
      failed = true;
      console.error(`packed-hygiene: FAIL ${path} (${files} files, ${findings.length} findings)`);
      for (const f of findings) console.error(`  ${formatFinding(f)}`);
    } else console.log(`packed-hygiene: PASS ${path} (${files} files)`);
  }
  process.exit(failed ? 1 : 0);
}
