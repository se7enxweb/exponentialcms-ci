# exponentialcms-ci

[![Cross-repo sync](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/sync.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/sync.yml) [![Lint](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/lint.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/lint.yml) [![License: MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later](https://img.shields.io/badge/license-MIT%20OR%20LGPL--2.1--or--later%20OR%20GPL--2.0--or--later-blue)](LICENSING.md)

The shared CI of the [Exponential](https://github.com/se7enxweb/exponential) TypeScript SDK. Every `@exponentialcms/*`
package keeps its own repository, releases and docs; this repository holds what must stay the same in all of them.

| Workflow | What |
|---|---|
| [`package-ci.yml`](.github/workflows/package-ci.yml) | reusable: the checks of one package on Node.js 20, 22 and 24. Each step (lint, generate:check, typecheck, test, test:install, build, check:cjs, contract:check, docs:check, examples) runs when the package has that npm script. Then the release gates ([`scripts/package-gates.mjs`](scripts/package-gates.mjs) `--pack`: metadata, license files and expression, README sections, CONTRIBUTING, CHANGELOG, API reference, hygiene, `npm pack` contents, publint, Are the types wrong?), REUSE lint and `npm publish --dry-run` |
| [`runtimes.yml`](.github/workflows/runtimes.yml) | reusable: a package's runtime cases (`test/runtime/cases.mjs`) in Node.js, Bun, Deno 2 and workerd (Miniflare) against [`scripts/runtime/echo-server.mjs`](scripts/runtime/echo-server.mjs): multipart File/Blob uploads, AbortSignal timeouts, Server-Sent Events resumed with Last-Event-ID |
| [`kernel-smoke.yml`](.github/workflows/kernel-smoke.yml) | daily, on push, reusable: starts Exponential main (the nightly container image, SQLite) with its GraphQL API and an API key, runs the packages' contract tests on Node.js and their live runtime cases on Node.js, Bun and Deno; a failure opens an issue labelled `kernel-drift` |
| [`release-verify.yml`](.github/workflows/release-verify.yml) | daily: [`scripts/release-verify.mjs`](scripts/release-verify.mjs) `--full` over every repository, then [`scripts/release-publish.mjs`](scripts/release-publish.mjs) as a dry run, then [`scripts/registry-e2e.sh`](scripts/registry-e2e.sh): the packs in a local Verdaccio and the six starters built and run from it against the demo site; report-only until the train passes, `strict: true` by hand to fail on any problem |
| [`pins.yml`](.github/workflows/pins.yml) | reusable: moves the internal development pins (`github:se7enxweb/<repo>#<commit>`) of a package to the head of main, refreshes the lockfile and proposes it on a branch `deps/exponentialcms-pins-<hash>`, then starts the package's CI there |
| [`sync.yml`](.github/workflows/sync.yml) | daily: packs every package others depend on from main, installs each dependent package with those packs in place of its pins and type-checks it, regenerates `@exponentialcms/api` and checks generated content types against `@exponentialcms/datatypes`; a failure opens an issue labelled `sync-drift` |

## The release train

[`release.json`](release.json) holds the version every package is published at next; [`repos.json`](repos.json) the
repositories. Every package is released at the same version, and every internal dependency range is `^<version>`.

```sh
# every repository, the static gates (fast) or everything (npm ci, build, pack, publint, attw: slow)
node scripts/release-verify.mjs
node scripts/release-verify.mjs --full

# the coordinated publish, in dependency order, stopping at the first failure: a dry run unless --release
node scripts/release-publish.mjs
EXP_RELEASE_CONFIRM=<version of release.json> node scripts/release-publish.mjs --release --work <dir>
```

The release edits (version, internal ranges, CHANGELOG section, README note, `docs/api-reference.md` regenerated)
live in [`scripts/lib/release-edits.mjs`](scripts/lib/release-edits.mjs), shared by `release-verify.mjs --release`
and `release-publish.mjs`, and are tested by `node --test test/*.test.mjs`. `unpublishedTags` in `release.json` holds
a note per tag that exists on GitHub but never reached npm; the CHANGELOG section of every repository that has that
tag starts with it.

`release-publish.mjs --release` commits the version per package, waits for CI, pushes the tag `v<version>`, waits
for the package's Release workflow (`release.yml`: the gates again, then `npm publish --provenance`) and verifies the
package from the registry before it starts the next one. Tags and published versions are permanent: a failure
stops the run; it goes on with `--from <repo>` once fixed, and a published version is never replaced.

Each package's `.github/workflows/release.yml` is a copy of [`templates/release.yml`](templates/release.yml); it needs
the secret `NPM_TOKEN` (or npm trusted publishing once the package exists on npm).

## Use in a package

`.github/workflows/ci.yml`:

```yaml
name: CI
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  check:
    uses: se7enxweb/exponentialcms-ci/.github/workflows/package-ci.yml@main
  # runtime-agnostic packages: their test/runtime/cases.mjs in Node.js, Bun, Deno and workerd
  runtimes:
    uses: se7enxweb/exponentialcms-ci/.github/workflows/runtimes.yml@main
```

`.github/workflows/release.yml`: a copy of [`templates/release.yml`](templates/release.yml).

`.github/workflows/pins.yml` (packages with internal dependencies):

```yaml
name: Internal pins
on:
  schedule:
    - cron: '41 6 * * 1'
  workflow_dispatch:
permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: write
jobs:
  pins:
    uses: se7enxweb/exponentialcms-ci/.github/workflows/pins.yml@main
```

A new package goes into [`repos.json`](repos.json) so the sync check covers it.

## Secrets (optional)

- `EXPONENTIAL_LIVE_URL`, `EXPONENTIAL_LIVE_KEY` here: the sync check generates the content types from that live site
  (read only) instead of the generator's fixture.

## License

Available under the MIT License, the GNU Lesser General Public License v2.1 or later, or the GNU General Public
License v2.0 or later, at your choice: `MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later`.

Copyright (c) 2026 7x (se7enx.com); Copyright (C) Exponential Foundation and 7x. See [LICENSING.md](LICENSING.md)
and the license texts [LICENSE-MIT](LICENSE-MIT), [LICENSE-LGPL-2.1-or-later](LICENSE-LGPL-2.1-or-later) and
[LICENSE-GPL-2.0-or-later](LICENSE-GPL-2.0-or-later).
