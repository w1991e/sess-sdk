# Migrating to the registry package

Install the exact published version from npm (for example `npm install --save-exact @sess.si/sdk@0.13.0`) and commit the npm-generated lockfile; remove any local tarball, `file:` path, `npm link` or Git dependency.
Owner API operations and receipt verification go through `@sess.si/sdk`; keep your own checkpoints, startup lock and application logic, and verify every accepted round before using its data.
Before you create an Ask that collects names (`respondents.name: true`), update to `@sess.si/sdk` 0.13.0 or later. An earlier version creates the Ask and then refuses its answers; updating afterwards does not repair that Ask. Create it again, or read its answers with `sess.asks.retrieve`.
See [Integration](integration.md) for checkpoints and recovery, and [Compatibility](compatibility.md) for supported runtimes.
