// A separate stdio process for tests/answer-stdio.test.ts: the connector's own stdio
// entry (`main` in src/server.ts) over the repository root's SDK source (it has the link
// operations, so sess_answer is listed). The test bundles that entry to plain JavaScript with the
// rolldown its vitest already installs (tests/answer-stdio.test.ts), so this child needs no type
// stripping and no module hooks and runs on the adapter's Node floor, 22.14.0; the bundle's path is
// this script's one argument. `fetch` is replaced before the bundle loads: it answers only the links
// the test names in SESS_TEST_LINKS (a JSON map of path to the body of its read), refuses a read that
// asks for another version of the link's JSON, takes any answer and says on stderr what it was asked.
// Nothing leaves this process.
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
  // A list is what the link reads as in turn, the last from then on.
  const served = links[url.pathname];
  const body =
    Array.isArray(served) && method === 'GET' && served.length > 1 ? served.shift() : [served].flat()[0];
  if (body === undefined)
    return json(404, { error: { code: 'NOT_FOUND', request_id: 'req_synthetic', message: 'Not found.' } });
  if (method !== 'GET') {
    process.stderr.write('synthetic: an answer was sent\n');
    return json(200, {
      status: 'accepted',
      surface_revision: body.surface_revision,
      ...(body.address_kind === 'agent'
        ? {
            invocation_id: 'inv_00000000000000000000000001',
            participant_credential: `sess_pc_${'p'.repeat(43)}`,
          }
        : body.help.start
          ? { link: `${url.origin}/n/${'C'.repeat(22)}` }
          : {}),
    });
  }
  process.stderr.write('synthetic: the link was read\n');
  if (new Headers(init.headers).get('sess-link-version') !== '3') return new Response(null, { status: 406 });
  // An address's read names its held address, as Sess does; the root SDK requires it there.
  return json(
    200,
    body,
    url.pathname.startsWith('/a/') ? { 'content-location': url.pathname.toLowerCase() } : {},
  );
};

const { main } = await import(pathToFileURL(process.argv[2]).href);
await main();
