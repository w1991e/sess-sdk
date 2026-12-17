// A separate stdio process for tests/answer-stdio.test.ts (Sess L-1038): the connector's own stdio
// entry (`main` in src/server.ts) over the repository root's SDK source (0.11.0, which has the link
// operations, so sess_answer is listed). The test bundles that entry to plain JavaScript with the
// rolldown its vitest already installs (tests/answer-stdio.test.ts), so this child needs no type
// stripping and no module hooks and runs on the adapter's Node floor, 22.14.0; the bundle's path is
// this script's one argument. The SDK's `readLink` decodes a synthetic Sess response: `fetch` is
// replaced before the bundle loads, and it answers only GETs of the links the test names in
// SESS_TEST_LINKS (a JSON map of path to "private", "ask" or "address"). Nothing leaves this process.
import { pathToFileURL } from 'node:url';

const links = JSON.parse(process.env.SESS_TEST_LINKS ?? '{}');
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const kind = links[url.pathname];
  if (method !== 'GET' || kind === undefined)
    return json(404, { error: { code: 'NOT_FOUND', request_id: 'req_synthetic', message: 'Not found.' } });
  return json(
    200,
    {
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
    },
    kind === 'address' ? { 'content-location': url.pathname.toLowerCase() } : {},
  );
  // L-1030: an inbox's read names its held address, as Sess does; the root SDK requires it there.
};

const { main } = await import(pathToFileURL(process.argv[2]).href);
await main();
