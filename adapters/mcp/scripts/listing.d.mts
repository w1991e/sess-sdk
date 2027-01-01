// Types for scripts/listing.mjs, used by tests/listing.test.ts.
export interface ListingInputs {
  listing: any;
  manifest: any;
  /** Every tool of the release, from src/tools.ts TOOL_CATALOG (catalogTools): scopes and listedWith. */
  tools: readonly any[];
  /** The same tools as a hosted connection with every permission lists them (src/http.ts hostedTools). */
  hosted: readonly any[];
  envNames: readonly string[];
  /** The signed receipt-check sentences (CD-09 with R21-I2) after the one-liner in package.json. */
  receiptCheck: string;
}
export interface SchemaTexts {
  registry: string;
}
export const LISTING_SCHEMA: string;
export const FORBIDDEN_WORDS: RegExp[];
export const OVERCLAIMS: RegExp[];
export const PRICING_WORDS: RegExp[];
export const NAME_IS_FREE: RegExp;
export const PRODUCTION_REMOTE: string;
export function registryListsPackage(listing: any): boolean;
export function catalogTools(catalog: readonly any[]): any[];
export function toolScopes(tools: readonly any[]): string[];
export function openaiAuth(listing: any, tools: readonly any[]): Record<string, unknown>;
export function checkOpenaiAuth(extensions: any, serverUrl: string, scopes: readonly string[]): string[];
export function formatJson(value: unknown): string;
export function cursorDeeplink(name: string, config: unknown): string;
export function generate(inputs: ListingInputs): Map<string, string>;
export function scanText(file: string, content: string, freePlan?: string): string[];
export function validate(
  inputs: ListingInputs,
  files: Map<string, string>,
  schemaTexts: SchemaTexts,
): { errors: string[]; blockers: string[] };
export function pngSize(bytes: Uint8Array | undefined): { width: number; height: number } | undefined;
export function checkIconFiles(listing: any, read: (path: string) => Uint8Array | undefined): string[];
/** An error for each image or font of Claude's directory other than its declared icon. */
export function checkClaudeImages(paths: readonly string[]): string[];
/** An error for each file of the bundles, ASSETS_DIR and Docker's folder that listing.json does not account for. */
export function checkUnlistedFiles(
  listing: any,
  generated: Iterable<string>,
  list: (dir: string) => readonly string[],
): string[];
export function skillFiles(listing: any): {
  name: string;
  path: string;
  sha256: string;
  /** Where the skill is also a public web skill (scripts/check-skill.mjs). */
  published?: {
    name: string;
    on: string[];
    /** The deployments that do not publish it yet. */
    awaiting?: string[];
    copies?: Record<string, string>;
    digests?: Record<string, string>;
  };
}[];
/** Claude's directory: its manifest and declared icon, the README and the signed skills. */
export const PLUGIN_DIR: string;
/** The icons every other store takes, outside Claude's directory. */
export const ASSETS_DIR: string;
/** OpenAI's bundle, in its Codex format. */
export const OPENAI_DIR: string;
/** Cursor's plugin, the root of its public repository. */
export const CURSOR_DIR: string;
/** OpenAI's byte copies of the signed skills and of the icons in ASSETS_DIR, [from, to]. */
export function openaiCopies(listing: any): [string, string][];
/** Cursor's byte copies of the same files, [from, to]. */
export function cursorCopies(listing: any): [string, string][];
/** Both bundles' byte copies. */
export function bundleCopies(listing: any): [string, string][];
export function checkSkillFiles(
  listing: any,
  toolNames: readonly string[],
  read: (path: string) => Uint8Array | undefined,
): string[];
export function checkPackets(listing: any, text: string): string[];
export function checkOneSource(
  inputs: Pick<ListingInputs, 'listing' | 'manifest' | 'receiptCheck'>,
  files: Map<string, string>,
  readme: string,
): string[];
export function readSchemas(listing: any, base?: string): SchemaTexts;
