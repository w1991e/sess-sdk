# Contributing

Use maintained Node 24, or a supported maintained Node 22 patch. Install locked tools explicitly:

```sh
npm ci --ignore-scripts
npm run check
```

Checks cover contract/type drift, formatting, compilation, semantic/security tests, README code and
links, package secret boundaries, and the actual packed consumer. No production key is required.
Package smoke installs dependencies offline from the cache populated by `npm ci`.

To update the public contract, first inspect the runtime change, replace the reviewed snapshot and
provenance lock together, and run `npm run generate`. A maintainer does all three with
`node scripts/copy-from-sess.mjs contract --sess <checkout> --commit <sha>`. Do not download schemas on import or installation.
Use `npx --no-install prettier --write .` only after the locked dependency installation.

`npm run check:package` records npm pack's actual tarball filename in
`.artifacts/package-result.json`, along with its package name, source, digests and sizes.
Use the recorded `.artifacts/` path to install that tarball for development; it is not a registry release. The package has
no install, prepare, prepack or publish lifecycle hook and no private runtime dependency.

Report a defect or ask for something with the issue forms (Bug or Feature). Questions about using
Sess or your account go to [support](https://docs.sess.si/support/), not to an issue.

Keep fixes focused. Add tests for behavior and meaningful failure modes. One independent review
and relevant green CI are the ordinary path. Never use actual credentials, private links or customer
data in tests, issues, artifacts or examples. Follow [Security reporting](SECURITY.md) for vulnerabilities.
