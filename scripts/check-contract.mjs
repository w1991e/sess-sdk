import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import openapiTS, { astToString } from 'openapi-typescript';
import prettier from 'prettier';

// Local reviewed snapshot only. No import/install/build-time remote schema discovery.
const bytes = await readFile('contract/openapi.json');
const lock = JSON.parse(await readFile('contract/contract-lock.json', 'utf8'));
const digest = createHash('sha256').update(bytes).digest('hex');
const gitBlob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
if (digest !== lock.snapshot_sha256 || gitBlob !== lock.source_git_blob_sha1)
  throw new Error('Contract bytes differ from reviewed lock; inspect and explicitly update provenance.');
const version = JSON.parse(await readFile('node_modules/openapi-typescript/package.json', 'utf8')).version;
if (version !== lock.generator_version) throw new Error('Contract generator version drift.');
const config = await prettier.resolveConfig('src/generated/openapi.ts');
// The snapshot's descriptions cite the runtime repository's internal document paths
// (its spec directory's <name>.md). The generated JSDoc ships in the package's .d.ts, so it names the
// specification instead (scripts/check-packed-hygiene.mjs refuses internal paths). Types are unchanged.
// Some descriptions also name, in parentheses, the runtime's private workspace package and the
// function there that computes the value (a scope, a slash, a package name, then an identifier).
// That is the runtime's implementation, not the wire contract, so the parenthesis is left out.
const publicDescriptions = (text) =>
  text
    .replace(/DOCS\/spec\/([a-z0-9-]+)\.md/g, 'the Sess $1 specification')
    .replace(/ \(@sess\/(?!sdk\b)[a-z][\w-]* [A-Za-z_$][\w$]*\)/g, '');
// The snapshot's examples (`example`, `examples`) are documentation for the API reference, not
// types. Generated as JSDoc @example blocks they would ship in the package's .d.ts with
// placeholder hosts and synthetic credential-shaped values, which the packed-hygiene guard
// refuses. They are left out of the generation; the snapshot itself is unchanged and types are
// unchanged. Keys inside a `properties` or `patternProperties` map are property names, not
// keywords, and are kept.
const withoutExamples = (value, inPropertyMap = false) => {
  if (Array.isArray(value)) return value.map((item) => withoutExamples(item));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => inPropertyMap || (key !== 'example' && key !== 'examples'))
      .map(([key, item]) => [
        key,
        withoutExamples(item, !inPropertyMap && (key === 'properties' || key === 'patternProperties')),
      ]),
  );
};
const generated = await prettier.format(
  publicDescriptions(astToString(await openapiTS(withoutExamples(JSON.parse(bytes))))),
  { ...config, parser: 'typescript' },
);
if (process.argv.includes('--write')) await writeFile('src/generated/openapi.ts', generated);
else if (generated !== (await readFile('src/generated/openapi.ts', 'utf8')))
  throw new Error('Generated wire types drift; run npm run generate after reviewing the contract.');
console.log(`Contract verified: sha256:${digest}; openapi-typescript ${version}.`);
// Every Surface text limit the code and its documents state equals this snapshot.
await import('./check-limits.mjs');
