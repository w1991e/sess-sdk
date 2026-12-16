// A separate stdio process for tests/answer-stdio.test.ts (Sess L-1038): the connector's own stdio
// entry (`main` in src/server.ts) over the repository root's SDK source (0.11.0, which has the link
// operations, so sess_answer is listed), its sources run with Node's type stripping. The SDK's
// `readLink` decodes a synthetic Sess response: `fetch` is replaced before anything loads, and it
// answers only GETs of the links the test names in SESS_TEST_LINKS (a JSON map of path to "private",
// "ask" or "address"). Nothing leaves this process.
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const adapter = new URL('../../', import.meta.url);
const root = new URL('../../../../', import.meta.url);
// The SDK's own dependencies resolve to this package's copies, as vitest.config.ts aliases them.
const shared = new Set(['jose', 'canonicalize', 'standardwebhooks']);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@sess.si/sdk') return { url: new URL('src/index.ts', root).href, shortCircuit: true };
    if (shared.has(specifier.split('/')[0]))
      return nextResolve(specifier, { ...context, parentURL: new URL('package.json', adapter).href });
    const parent = context.parentURL ?? '';
    if (/^\.\.?\//.test(specifier) && specifier.endsWith('.js') && parent.endsWith('.ts')) {
      const ts = new URL(`${specifier.slice(0, -3)}.ts`, parent);
      if (existsSync(fileURLToPath(ts))) return { url: ts.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const links = JSON.parse(process.env.SESS_TEST_LINKS ?? '{}');
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const kind = links[url.pathname];
  if (method !== 'GET' || kind === undefined)
    return json(404, { error: { code: 'NOT_FOUND', request_id: 'req_synthetic', message: 'Not found.' } });
  return json(200, {
    version: 1,
    state: 'active',
    surface_revision: 1,
    interaction: {
      title: 'Approve the refund?',
      actions: [
        { id: 'approve', label: 'Approve', intent: 'approve' },
        { id: 'reject', label: 'Reject', intent: 'reject' },
      ],
    },
    response_schema: {
      type: 'object',
      additionalProperties: false,
      properties: { note: { type: 'string' } },
    },
    help: {
      what: 'A question for you.',
      answer: 'Send an answer to this link.',
      wait: 'Read the link again.',
      keep: 'Keep the signed file.',
      tools: 'Ask your owner.',
      guide: 'https://sess.test/guide',
      ...(kind === 'private' ? {} : { start: 'Answering here also starts your own exchange.' }),
    },
  });
};

const { main } = await import(new URL('src/server.ts', adapter).href);
await main();
