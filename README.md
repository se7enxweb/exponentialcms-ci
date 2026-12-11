# exponentialcms-ci

[![Cross-repo sync](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/sync.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/sync.yml) [![Lint](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/lint.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/lint.yml) [![License: MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later](https://img.shields.io/badge/license-MIT%20OR%20LGPL--2.1--or--later%20OR%20GPL--2.0--or--later-blue)](LICENSING.md)

The shared CI of the [Exponential](https://github.com/se7enxweb/exponential) TypeScript SDK. Every `@exponentialcms/*`
package keeps its own repository, releases and docs; this repository holds what must stay the same in all of them.

| Workflow | What |
|---|---|
| [`package-ci.yml`](.github/workflows/package-ci.yml) | reusable: the checks of one package on Node.js 20, 22 and 24. Each step (lint, generate:check, typecheck, test, test:install, build, check:cjs, contract:check, docs:check, examples) runs when the package has that npm script. Then the release gates ([`scripts/package-gates.mjs`](scripts/package-gates.mjs) `--pack`: metadata, license files and expression, README sections, CONTRIBUTING, CHANGELOG, API reference, hygiene, `npm pack` contents, publint, Are the types wrong?, every packed `.d.ts` type-checked with `skipLibCheck: false`), REUSE lint and `npm publish --dry-run` |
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

### Staged publishing, in rounds

npm staged publishing (npm 11.15.0 or later, Node.js 22.14 or later) splits a publish in two: `npm stage publish`
places the version in the registry without 2FA, and a maintainer approves it with 2FA on npmjs.com (Staged Packages,
up to 100 at once); only then is it installable. A brand-new package shows a placeholder `0.0.0-stage` until then.
A package can only be built against the registry once the internal packages it needs are live, so the train goes out
in rounds, one dependency layer each ([`scripts/lib/stage-rounds.mjs`](scripts/lib/stage-rounds.mjs), tested by
`node --test test/*.test.mjs`):

```sh
# one round: every package whose internal dependencies are live is built, committed, tagged and staged
EXP_RELEASE_CONFIRM=<version> EXP_NPM_TOKEN_FILE=<file> node scripts/release-publish.mjs --stage --work <dir>
# after the approval on npmjs.com: the approved versions verified from the registry, their GitHub releases created
EXP_RELEASE_CONFIRM=<version> EXP_NPM_TOKEN_FILE=<file> node scripts/release-publish.mjs --check-approved --work <dir>
```

`--stage` reuses a tag that exists already (never moves it), runs CI for the whole round at once, stages each package
from its tagged checkout with the token in a temporary npmrc, and writes `<work>/stage-round-<n>.txt` (package,
version, stage id) and `<work>/stage-state.json`. Run it again after each approval: live packages are skipped, staged
ones are never staged again. 1.0.2, the first npm release, was staged this way from the tagged checkouts, so its
versions carry no provenance attestation.

Later releases are published from CI, on a GitHub-hosted runner (npm generates provenance only there; the exp-ci
self-hosted runners cannot). Each package's `.github/workflows/release.yml` is a copy of
[`templates/release.yml`](templates/release.yml): on the tag it runs `npm publish --provenance`, authenticated through
npm trusted publishing (OIDC, `npm trust github <package> --file release.yml --repo se7enxweb/<repository>
--allow-publish --allow-stage-publish`) or the secret `NPM_TOKEN`. When npm refuses a direct publish (`E_STAGE_REQUIRED`,
a package not on npm yet, or a token that may only stage), the same run stages the version with
`npm stage publish --provenance`; the maintainer then approves it on npmjs.com and `--check-approved` verifies it.
A package with a trusted publisher that allows publishing goes live without the approval step. Either way the version
carries a provenance attestation. [`scripts/release-provenance.mjs`](scripts/release-provenance.mjs) pushes the tags of
such a release in dependency order, one Release workflow at a time, after checking each release commit and its CI;
`--verify` lists which versions carry an attestation. A package whose train version was taken already is released at
its own version (release.json `versions`), and internal ranges stay anywhere from `^<rangeFloor>` up to the
dependency's version:

```sh
node scripts/release-provenance.mjs --repos-dir <dir>            # checks only
node scripts/release-provenance.mjs --repos-dir <dir> --push     # tags, waits for each Release workflow
node scripts/release-provenance.mjs --verify                     # provenance on npm, package by package
```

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
