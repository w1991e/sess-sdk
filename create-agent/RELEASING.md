# Releasing @sess.si/create-agent

Releases run only from `.github/workflows/create-agent-release.yml`, on a tag `create-agent-v<version>`
whose commit is on reviewed `master`. The workflow tests and packs the initializer once, then stages
exactly those bytes with npm provenance. Nothing is installable until a maintainer approves the staged
version with npm 2FA. Release candidates (`-rc.N`) go to `next`, never to `latest`; a stable version
(`X.Y.Z`) goes to `latest`. The guards are
`create-agent/scripts/release-guard.mjs`, self-tested by
`node --test create-agent/scripts/test-release-guard.mjs`.

**Do not push a release tag before steps 1–3 exist.** A job that references a missing environment
makes GitHub create it automatically, without protection rules, and the publish job would then run
without maintainer approval.

`0.3.3` is prepared for `latest`, to be released on `@sess.si/sdk` 0.9.0, and not yet published.
Its template's pin moved to 0.9.0 at the SDK's registry transition (`npm run pin:update`); tag
`create-agent-v0.3.3` only after that has merged, since the guard accepts any published pin. The
current release is `0.3.2` (npm `latest`, 2026-12-04, from the tag `create-agent-v0.3.2`;
release run 47243662402; its template pins `@sess.si/sdk` 0.8.0;
[release/v0.3.2-packet.md](release/v0.3.2-packet.md), integrity equal to the registry tarball). It
replaced `0.3.1` (npm `latest` from 2026-11-29; release run 46311944896; its template pins
`@sess.si/sdk` 0.7.0; [release/v0.3.1-packet.md](release/v0.3.1-packet.md), integrity equal to the
registry tarball), which replaced `0.3.0` (npm `latest` from 2026-11-22; release run 44971923768; its template pins
`@sess.si/sdk` 0.5.0; [release/v0.3.0-packet.md](release/v0.3.0-packet.md), integrity equal to the
registry tarball), which replaced `0.2.0` (npm `latest` from 2026-11-19; release run 44622425673;
[release/v0.2.0-packet.md](release/v0.2.0-packet.md), integrity equal to the registry tarball), which
replaced `0.1.0` (npm `latest` from 2026-11-01; [release/v0.1.0-packet.md](release/v0.1.0-packet.md),
integrity equal to the registry tarball). No version is prepared. The last published candidate is
`0.1.0-rc.6` (npm `next`, 2026-10-27; release run 40469398018; SHA-256 and integrity as recorded in [release/rc6-packet.md](release/rc6-packet.md),
equal to the registry tarball). `0.1.0-rc.5` ([release/rc5-packet.md](release/rc5-packet.md)),
`0.1.0-rc.4` ([release/rc4-packet.md](release/rc4-packet.md)) and `0.1.0-rc.3`
([release/rc3-packet.md](release/rc3-packet.md)) are published as well. Each version gets such a
packet, `release/rc<N>-packet.md` or `release/v<version>-packet.md`, updated in the same PR as any
packed change. Changes by version are in [CHANGELOG.md](CHANGELOG.md).

## One-time maintainer setup

1. **GitHub environment `npm-create-agent-release`** in this repository: add a required reviewer, and
   restrict its deployment refs to tags matching `create-agent-v*`.
2. **Create the npm package.** A trusted publisher can only be configured for a package that exists.
   Stage a never-approved bootstrap version locally (`npm stage publish` of a placeholder from a
   maintainer account). Only once a public `0.0.0-stage` placeholder exists (npm publishes one with
   the bootstrap stage), and if `latest` lands on it, deprecate it with a pointer to `@next`.
3. **Stage-only npm trusted publisher** for `@sess.si/create-agent`, bound to repository
   `w1991e/sess-sdk`, workflow `create-agent-release.yml` and environment `npm-create-agent-release`,
   with direct publishing not permitted. Do not reject the bootstrap stage yet (see "Each release",
   step 5).

## Each release

1. Merge the reviewed version bump. The template's `@sess.si/sdk` must be the published pin in
   `release/sdk-candidate.json`; the guard refuses an unpublished or ranged SDK.
2. Tag the merged master commit `create-agent-v<version>` and push the tag.
3. Approve the `npm-create-agent-release` environment on the run. The publish job stages the tested
   tarball; its summary shows the SHA-256.
4. `npm stage list @sess.si/create-agent --json`, `npm stage download <stage-id>`, check the SHA-256,
   `npm stage view <stage-id>` (tag `next` for a release candidate, `latest` for a stable version),
   then `npm stage approve <stage-id>` with 2FA.
5. First release only: after its stage is approved, reject the never-approved bootstrap stage
   (`npm stage list @sess.si/create-agent --json`, then reject it). Never reject it before: rejecting
   the bootstrap stage before the first release is approved deletes the npm package and its trusted
   publisher.
6. The readback job verifies the registry integrity, dist-tag and provenance. Then
   `npm create @sess.si/agent@latest my-agent` installs a stable version, and
   `npm create @sess.si/agent@next my-agent` a release candidate.
