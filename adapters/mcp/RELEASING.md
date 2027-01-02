# Releasing `@sess.si/mcp`

Maintainer document; not shipped in the package. A release is the tag `mcp-v<version>` on a
reviewed master commit, published by `.github/workflows/mcp-release.yml`. Nothing is published
from a laptop. Preparing a release does not authorize publishing. The workflow stages the tested
tarball only after a maintainer approves the protected environment, and nothing is installable
until a maintainer approves the staged version with npm 2FA. Release candidates (`-rc.N`) go to
`next`, never to `latest`; a stable version (no `-rc.N`) goes to `latest`.

The 2026-12-27 registry readback confirmed `0.13.1` on npm `latest`. The
[release workflow](https://github.com/w1991e/sess-sdk/actions/runs/52186516253) published it
from `mcp-v0.13.1` with SDK 0.12.1 and tool schema `sess-mcp-tools/14`.
See [CHANGELOG.md](CHANGELOG.md) for the changes and [compatibility.json](compatibility.json)
for the archive digests, source commit and publication time.

The preceding version, `0.13.0`, shipped earlier that day on the same SDK and tool schema
([release run 52159070687](https://github.com/w1991e/sess-sdk/actions/runs/52159070687)).
Previous releases include `0.12.1` (on `@sess.si/sdk` 0.12.0, tool schemas `sess-mcp-tools/10`,
since 2026-12-21T18:23:54Z, release run 50866226157),
`0.12.0` (on `@sess.si/sdk` 0.12.0, tool schemas
`sess-mcp-tools/10`, since 2026-12-20T20:21:25Z; release run 50674564775; not deprecated),
`0.11.1` (on `@sess.si/sdk` 0.11.0, tool schemas `sess-mcp-tools/9`, unchanged, since
2026-12-18T19:09:52Z; release run 50366036724; not deprecated), `0.11.0` (on `@sess.si/sdk`
0.11.0, tool schemas `sess-mcp-tools/9`, since 2026-12-18T04:05:07Z; release run 50220830452; not
deprecated),
`0.10.0` (on `@sess.si/sdk` 0.10.0, tool schemas `sess-mcp-tools/8`, since 2026-12-14T22:35:36Z;
not deprecated), `0.9.0` (on `@sess.si/sdk` 0.9.0, tool schemas
`sess-mcp-tools/7`, since 2026-12-04T23:09:03Z; not deprecated), `0.8.0` (on `@sess.si/sdk`
0.8.0, tool schemas `sess-mcp-tools/6`, since 2026-12-04T01:26:44Z; not deprecated), `0.7.0` (on
`@sess.si/sdk` 0.7.0, since 2026-11-29T21:23:26Z), `0.6.0` (on `@sess.si/sdk` 0.6.0, since
2026-11-24T01:00:55Z), `0.5.0` (on `@sess.si/sdk` 0.5.0, since 2026-11-22T01:26:29Z), `0.4.0` (on
`@sess.si/sdk` 0.4.0, since 2026-11-19T19:25:40Z), `0.3.0` (on `@sess.si/sdk` 0.3.0, since
2026-11-10T22:12:00Z), `0.2.0` and `0.1.1`. `next` stays at
the last release candidate, `0.1.0-rc.4`. The MCP Registry submission of `server.json` is the
owner's: as read on 2026-12-22, the Registry's latest `si.sess/sess` is 0.11.1 (published there on
2026-12-19), with no 0.12.1 entry. Sess activated `@sess.si/mcp@0.13.1` on the hosted server on
2026-12-28 UTC. The npm release, hosted deployment and MCP Registry submission are separate steps.

`0.14.0` is prepared, not published (tag `mcp-v0.14.0`, on `@sess.si/sdk` 0.13.0, tool schemas
`sess-mcp-tools/15`). It must not ship on an earlier SDK, and the release guard refuses it:
`compatibility.json` names 0.13.0 as the SDK it ships on (`release.prepared.sessSdkVersion`), while
the dependency, the lock and `sessSdk` stay on the published 0.12.1 until the SDK's registry
transition. Until then the README's install lines name the published `0.13.1`.

The last published candidate is `0.1.0-rc.4` (npm `next`, 2026-10-27; integrity and SHA-256 as
recorded in its release record and `compatibility.json`). `0.1.0-rc.3`, `0.1.0-rc.2` and
`0.1.0-rc.1` are published as well. Those four release records' maintainer steps are historical:
they were executed and are not re-run.

## Prerequisites (owner actions)

> **Do not push an `mcp-v*` tag until the stage-only npm trusted publisher for `@sess.si/mcp`
> (step 4) is configured.** The `npm-mcp-release` environment must keep its required reviewer and
> `mcp-v*` tag rule: a job that references a missing environment makes GitHub create it
> automatically, without protection rules, and the publish job would then run without maintainer
> approval.

1. **SDK published — done.** The pinned `@sess.si/sdk@0.12.1` (`release/sdk-candidate.json`) is
   on npm under the dist-tag `latest`, with provenance, and its registry tarball has exactly the
   pinned SHA-256 and integrity. `package-lock.json` resolves it from the registry (switched with
   `npm run sdk:switch-to-registry -- --apply`). `npm run setup`, `npm run check`, CI and the
   release workflow all refuse a candidate-mode lock. Depend on the exact pinned version, never on
   a dist-tag of `@sess.si/sdk`. For a future SDK pin, publish it first, then repeat the
   switch and merge the reviewed lockfile change before releasing.
2. **GitHub environment `npm-mcp-release` — exists** in `w1991e/sess-sdk`:
   - a required reviewer: the maintainer who approves each publication run. Self-review is
     allowed, so a sole maintainer can approve a run they started; the release gate is the npm 2FA
     approval of the staged version;
   - deployment rule restricted to tags matching `mcp-v*`;
   - no secrets: publishing uses npm trusted publishing (OIDC), not a token.
3. **npm package — exists; release candidates rc.1–rc.4 are published on `next`.** A never-approved bootstrap stage
   created `@sess.si/mcp` so that a trusted publisher can be configured. Only once a public
   `0.0.0-stage` placeholder exists (npm publishes one with the bootstrap stage), and if `latest`
   lands on it, deprecate it with a pointer to `@next` (`latest` never points at a prerelease). The
   package's presence on npm is not a release. Once `0.1.0` is approved, `latest` is the release,
   not the placeholder.
4. **Stage-only npm trusted publisher for `@sess.si/mcp`**, bound to repository `w1991e/sess-sdk`,
   workflow `mcp-release.yml` and environment `npm-mcp-release`, with direct publishing not
   permitted. Do not reject the bootstrap stage yet (see "Cutting a release", step 5).
   Consult the current [npm trusted-publisher guide](https://docs.npmjs.com/trusted-publishers/) when configuring it and
   match every OIDC identity field exactly. Do not install an automation token as a workaround.
5. **MCP registry namespace — `si.sess/sess`.** The owner chose the domain namespace `si.sess/*`
   (DNS authentication of `sess.si`) for the registry entry, replacing `io.github.w1991e/sess`.
   `0.1.0` on npm declares `io.github.w1991e/sess`, so its entry was remote-only; `0.1.1`, whose
   `mcpName` is `si.sess/sess`, is published and listed with the npm package (2026-11-06). Submitting `server.json`
   is a separate owner action, with `mcp-publisher login dns` and the owner's key (`LISTINGS.md`).

## Cutting a release

1. Bump `version` in `package.json`, `src/version.ts` and `compatibility.json` (`package.version`),
   and the `@sess.si/mcp@` install lines in `README.md` and `COMPATIBILITY.md`, run `npm run listing` to regenerate `server.json` and the other listing artifacts from
   `listing.json`, update `CHANGELOG.md`, merge to master.
2. Tag the merged commit: `git tag mcp-v<version> <commit> && git push origin mcp-v<version>`.
3. Review the prepare job's summary (tested tarball link and SHA-256), then approve the
   `npm-mcp-release` deployment. The publish job stages the tested tarball.
4. `npm stage list @sess.si/mcp --json`, `npm stage download <stage-id>`, check the SHA-256,
   `npm stage view <stage-id>` (tag `next` for a release candidate, `latest` for a stable version), then
   `npm stage approve <stage-id>` with 2FA. The readback job then verifies the registry.
5. First release only: after its stage is approved, reject the never-approved bootstrap stage
   (`npm stage list @sess.si/mcp --json`, then reject it). Never reject it before: rejecting the
   bootstrap stage before the first release is approved deletes the npm package and its trusted
   publisher.

Each candidate gets a release record, kept by the maintainers, recording its contents, the
expected tarball filename, SHA-256 and integrity from `npm run check` (`.artifacts/package-result.json`)
and these steps; update it with any packed change.

## What the workflow verifies

Prepare job (`contents: read`, no OIDC identity), Node 24.21.0 and npm 11.19.0:

- the tag is exactly `refs/tags/mcp-v<package.json version>` in `w1991e/sess-sdk`; the package is
  `@sess.si/mcp` at `adapters/mcp` in that repository, public, not private; `mcpName` equals the
  `server.json` name and `server.json` names the same npm package and version;
- the version ships on the SDK its `compatibility.json` release entry names (`sessSdkVersion`, an
  exact version): the `package.json` dependency, the lock and `compatibility.json`'s `sessSdk` must
  all be that version, or the release is refused. A version prepared ahead of its SDK's registry
  transition is held this way until the transition moves every record to the published SDK, and
  `npm run check` records its packed artifact as `releasable: false` with the reason;
- the lock resolves `@sess.si/sdk` to the genuine registry tarball with the pinned integrity
  (`setup --require-registry`; the candidate mode is refused);
- the tagged commit is reachable from `origin/master`, and the tree is clean;
- full checks: build, typecheck, unit tests, release-guard self-test and the packed-consumer check
  (offline `--ignore-scripts` install, import-time side effects, installed bin over stdio with the
  official MCP client), plus `npm audit --omit=dev`;
- the tested tarball's SHA-256/SHA-512 and its source commit (clean tree, registry SDK) are
  recorded and uploaded as the exact artifact.

Publish job (environment `npm-mcp-release`; only this job has `id-token: write`):

- downloads that artifact by ID; the checkout supplies only `package.json` and the dependency-free
  guard script; nothing is installed or rebuilt;
- re-verifies name, version, filename, Node, registry SDK mode, the recorded `releasable` status,
  source commit and both digests against the prepare job's outputs;
- `npm stage publish <tarball> --ignore-scripts --provenance --access public --tag <tag>`, where a
  `-rc.N` version always uses `next` (never `latest`) and a stable version `latest`. The trusted publisher is stage-only; a
  maintainer verifies the staged digest and runs `npm stage approve` with npm 2FA;
- a read-only `readback` job then waits for that approval and reads the registry back: version, repository and directory, integrity equal to the tested
  bytes, the dist-tag (and that an rc is not `latest`), dependencies, and provenance attestations.

Run the guard tests locally with `npm run release:self-test`; they refuse a wrong tag, version,
package name or path, the candidate SDK, a version on an SDK other than the one it ships on (0.6.0
on `@sess.si/sdk` 0.5.0), an off-master commit, a dirty tree, changed bytes and a mismatched
readback. Nothing in them publishes or reads the registry.

## After publication

Record the published version, integrity, dist-tag and provenance link in `compatibility.json`, and in
the same change record its tool list for `tests/held-tool-list.test.ts` (its header says how), which
fails without it. Then qualify the registry install (`npx -y @sess.si/mcp@<version>`) before
documenting it as tested.
Submitting `server.json` to the MCP registry is a separate owner action with `mcp-publisher`; see
[LISTINGS.md](LISTINGS.md).
