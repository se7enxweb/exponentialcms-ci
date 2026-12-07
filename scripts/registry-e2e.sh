#!/usr/bin/env bash
# The release packs, installed like a user installs them: starts a local Verdaccio, publishes every pack of
# scripts/release-publish.mjs (dry run) to it, checks each version is there, then runs create-exponentialcms's
# end-to-end test with --sdk-source npm against that registry and a live Exponential site: React and Vue
# (single-page apps), Next.js, Nuxt, SvelteKit and Astro are scaffolded, installed, type-checked, built and run.
# Nothing is published anywhere but the local Verdaccio.
#
#   scripts/registry-e2e.sh <packs-dir>
#
# Environment: EXPONENTIAL_LIVE_URL (the live site, reads only), EXPONENTIAL_LIVE_SITEACCESS (optional),
# E2E_APPS (default: react vue next nuxt sveltekit astro), VERDACCIO_PORT (default 4873).
set -euo pipefail
packs=$(cd "${1:?usage: registry-e2e.sh <packs-dir>}" && pwd)
[ -n "${EXPONENTIAL_LIVE_URL:-}" ] || { echo "FAIL: EXPONENTIAL_LIVE_URL is empty" >&2; exit 2; }
port="${VERDACCIO_PORT:-4873}"
tmp="${RUNNER_TEMP:-$PWD/var-registry-e2e}/registry-e2e"
mkdir -p "$tmp/storage"
registry="http://127.0.0.1:$port/"

cat > "$tmp/config.yaml" <<EOF
storage: $tmp/storage
uplinks:
  npmjs:
    url: https://registry.npmjs.org/
packages:
  '@exponentialcms/*':
    access: \$all
    publish: \$anonymous
  'create-exponentialcms':
    access: \$all
    publish: \$anonymous
  '**':
    access: \$all
    proxy: npmjs
log: { type: stdout, format: pretty, level: warn }
EOF
npx --yes verdaccio@6.2.1 --config "$tmp/config.yaml" --listen "127.0.0.1:$port" > "$tmp/verdaccio.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do curl -fsS "$registry-/ping" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "$registry-/ping" >/dev/null || { cat "$tmp/verdaccio.log" >&2; echo "FAIL: Verdaccio did not start" >&2; exit 1; }

# an npmrc of its own: the local registry and a dummy token (Verdaccio lets anonymous publish here)
export npm_config_userconfig="$tmp/npmrc"
printf 'registry=%s\n//127.0.0.1:%s/:_authToken=local-registry-e2e\n' "$registry" "$port" > "$npm_config_userconfig"

count=0
for tarball in "$packs"/*.tgz; do
  npm publish "$tarball" --registry "$registry" --provenance=false --ignore-scripts --access public >/dev/null
  name=$(tar -xOzf "$tarball" package/package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s);console.log(p.name+"@"+p.version)})')
  npm view "$name" version --registry "$registry" >/dev/null || { echo "FAIL: $name is not in the local registry" >&2; exit 1; }
  echo "PASS published to the local registry: $name"
  count=$((count + 1))
done
[ "$count" -gt 0 ] || { echo "FAIL: no packs in $packs" >&2; exit 1; }

work="$tmp/create"
git clone --quiet --depth 1 https://github.com/se7enxweb/create-exponentialcms.git "$work"
cd "$work"
npm ci --no-audit --no-fund
npm run build
export npm_config_registry="$registry"
E2E_SDK_SOURCE=npm E2E_APPS="${E2E_APPS:-react vue next nuxt sveltekit astro}" bash scripts/e2e.sh --live
echo "PASS: $count packs from the local registry; the starters build and run against $EXPONENTIAL_LIVE_URL"
