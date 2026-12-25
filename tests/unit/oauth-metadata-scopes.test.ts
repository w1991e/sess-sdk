// The connector's two authorization metadata documents list every permission the deployment offers:
// always `sess:interact`, `sess:inboxes` where inboxes are on, and possibly names not known yet. The
// generated types take any name in both, and a granted `scope` is the space-separated list it is.
// The contract snapshot is read too, so a narrowed description fails here, not in a caller.
import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { components } from '../../src/generated/openapi.js';

type Schemas = components['schemas'];
const OFFERED = ['sess:interact', 'sess:inboxes', 'sess:a-name-not-known-yet'];
const contract = JSON.parse(readFileSync('contract/openapi.json', 'utf8')) as {
  components: { schemas: Record<string, { properties: Record<string, Record<string, unknown>> }> };
};

describe('authorization metadata takes every offered permission', () => {
  it('both metadata types take the advertised scopes and names not known yet', () => {
    expectTypeOf<Schemas['ProtectedResourceMetadata']['scopes_supported']>().toEqualTypeOf<string[]>();
    expectTypeOf<Schemas['AuthorizationServerMetadata']['scopes_supported']>().toEqualTypeOf<string[]>();
    expectTypeOf<Schemas['OAuthTokenResponse']['scope']>().toEqualTypeOf<string>();
    const resource: Schemas['ProtectedResourceMetadata'] = {
      resource: 'https://mcp.agent.example/mcp',
      authorization_servers: ['https://agent.example'],
      scopes_supported: OFFERED,
      bearer_methods_supported: ['header'],
      resource_name: 'Sess',
    };
    const server: Pick<Schemas['AuthorizationServerMetadata'], 'scopes_supported'> = {
      scopes_supported: OFFERED,
    };
    const token: Pick<Schemas['OAuthTokenResponse'], 'scope'> = { scope: OFFERED.join(' ') };
    expect(resource.scopes_supported).toEqual(OFFERED);
    expect(server.scopes_supported).toEqual(OFFERED);
    expect(token.scope.split(' ')).toEqual(OFFERED);
  });

  it.each(['ProtectedResourceMetadata', 'AuthorizationServerMetadata'])(
    'the snapshot’s %s lists names of any kind, always with sess:interact',
    (name) => {
      const scopes = contract.components.schemas[name]!.properties.scopes_supported!;
      expect(scopes.items).toEqual({ type: 'string' });
      expect(scopes.contains).toEqual({ const: 'sess:interact', type: 'string' });
      expect(scopes).not.toHaveProperty('enum');
      expect(scopes.description).toContain('`sess:inboxes`');
    },
  );
});
