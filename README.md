# exponentialcms-ci

[![Cross-repo sync](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/sync.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/sync.yml) [![Lint](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/lint.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-ci/actions/workflows/lint.yml) [![License: GPL-2.0-or-later OR LGPL-2.1-or-later OR MIT](https://img.shields.io/badge/license-GPL--2.0--or--later%20OR%20LGPL--2.1--or--later%20OR%20MIT-blue)](LICENSE)

The shared CI of the [Exponential](https://github.com/se7enxweb/exponential) TypeScript SDK. Every `@exponentialcms/*`
package keeps its own repository, releases and docs; this repository holds what must stay the same in all of them.

| Workflow | What |
|---|---|
| [`package-ci.yml`](.github/workflows/package-ci.yml) | reusable: the checks of one package on Node 20, 22 and 24. Each step (lint, generate:check, typecheck, test, test:install, build, check:cjs, contract:check, docs:check, examples) runs when the package has that npm script; then the license (a valid SPDX expression, the expected one, a license file in the package) and `npm pack --dry-run` |
| [`pins.yml`](.github/workflows/pins.yml) | reusable: moves the internal pins (`github:se7enxweb/<repo>#<commit>`) of a package to the head of main, refreshes the lockfile and proposes it on a branch `deps/exponentialcms-pins-<hash>` (a pull request, or an issue with the compare link where Actions may not open pull requests), then starts the package's CI there |
| [`sync.yml`](.github/workflows/sync.yml) | daily: packs every package others depend on from main, installs each dependent package from its own lockfile with those packs in place of its pins and type-checks it, regenerates `@exponentialcms/api` with the generator from main, and type-checks generated content types against `@exponentialcms/datatypes` from main. A failure opens (or updates) an issue labelled `sync-drift` here; it is closed when everything fits again |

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
```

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

Available under the GNU General Public License v2.0 or later, the GNU Lesser General Public License v2.1
or later, or the MIT License, at your choice: `(GPL-2.0-or-later OR LGPL-2.1-or-later OR MIT)`.
Copyright (c) 2026 7x (se7enx.com); Copyright (C) Exponential Foundation and 7x. See [LICENSE](LICENSE), [LICENSE-GPL-2.0-or-later](LICENSE-GPL-2.0-or-later),
[LICENSE-LGPL-2.1-or-later](LICENSE-LGPL-2.1-or-later) and [LICENSE-MIT](LICENSE-MIT).
