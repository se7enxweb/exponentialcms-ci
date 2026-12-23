#!/usr/bin/env bash
# Starts an Exponential demo site on SQLite in a container for the contract tests (CI), switches the GraphQL API on
# and makes an API key for its administrator. Prints the lines EXPONENTIAL_CONTRACT_URL=... and
# EXPONENTIAL_CONTRACT_KEY=... (for $GITHUB_ENV). Never point the contract tests at a production site.
#
#   scripts/demo-site.sh [image]        (default ghcr.io/se7enxweb/exponential:edge)
set -euo pipefail
image="${1:-ghcr.io/se7enxweb/exponential:edge}"
name="exp-contract-demo"
port="${EXP_PORT:-8080}"
docker rm -f "$name" >/dev/null 2>&1 || true
# The GraphQL library is optional for the kernel (composer.json suggests it); an image without it gets it from here,
# mounted read-only and named by graphql.ini [GraphQLSettings] LibraryPath.
lib="${RUNNER_TEMP:-$PWD}/exp-graphql-lib"
if [ ! -f "$lib/vendor/autoload.php" ]; then
  mkdir -p "$lib"
  (cd "$lib" && composer require --quiet --no-interaction webonyx/graphql-php:^15.32.3) >&2
fi
chmod -R a+rX "$lib"
docker run -d --name "$name" -p "127.0.0.1:$port:8080" -v "$lib:/opt/exp-graphql-lib:ro" \
  -e GRAPHQL_LIBRARY_PATH=/opt/exp-graphql-lib \
  -e EXP_DB=sqlite -e EXP_ADMIN_EMAIL=admin@example.com -e EXP_SITE_URL="localhost:$port" "$image" >/dev/null
for _ in $(seq 1 120); do
  state=$(docker inspect -f '{{.State.Health.Status}}' "$name" 2>/dev/null || echo missing)
  [ "$state" = healthy ] && break
  [ "$state" = unhealthy ] && { docker logs --tail 80 "$name" >&2; echo "FAIL: the demo site is unhealthy" >&2; exit 1; }
  sleep 5
done
[ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ] || { docker logs --tail 80 "$name" >&2; echo "FAIL: the demo site did not start in 10 minutes" >&2; exit 1; }
docker exec "$name" php bin/php/console exp:ini set graphql.ini/GraphQLSettings/LibraryPath /opt/exp-graphql-lib global >&2 || true
# The OAuth and OpenID Connect discovery documents name rest.ini [OAuthSettings] Issuer, by default https:// with SiteURL;
# this site answers on plain http, so a client that checks the issuer against the site refused the document.
docker exec "$name" php bin/php/console exp:ini set rest.ini/OAuthSettings/Issuer "http://localhost:$port" global >&2 || true
docker exec "$name" php bin/php/ezcache.php --clear-tag=ini >&2 || true
# Images built before the kernel's container fix (CGIPassAuth) keep the Authorization header from PHP, so API keys
# would arrive as anonymous requests: switch it on here (a no-op for a newer image).
docker exec -u 0 "$name" sh -c 'f=$(readlink -f /etc/apache2/sites-enabled/exponential.conf 2>/dev/null) && [ -f "$f" ] && { grep -q CGIPassAuth "$f" || { sed -i "s|^\( *\)AllowOverride None|&\n\1CGIPassAuth On|" "$f" && apachectl -k graceful; }; }' >&2 || true
# Event streams (/api/graphql/subscribe): Apache's mod_proxy_fcgi buffers what PHP-FPM sends unless the worker has
# flushpackets=on, so a stream's first event never reached the client. Switch it on for the vhost's FastCGI worker and
# keep mod_deflate off the stream (a no-op for an image that does it already).
docker exec -u 0 "$name" sh -c 'f=$(readlink -f /etc/apache2/sites-enabled/exponential.conf 2>/dev/null) && [ -f "$f" ] && w=$(grep -o "fcgi://[^\" ]*" "$f" | head -1) && [ -n "$w" ] && [ ! -f /etc/apache2/conf-enabled/exp-stream-flush.conf ] && printf "<Proxy \"%s\">\n  ProxySet flushpackets=on\n</Proxy>\nSetEnvIf Request_URI \"/subscribe\$\" no-gzip=1\n" "$w" > /etc/apache2/conf-enabled/exp-stream-flush.conf && apachectl configtest && apachectl -k graceful' >&2 || echo "WARN: could not switch flushpackets on; event streams may be buffered" >&2
out=$(docker exec "$name" php bin/php/console exp:graphql:enable --key-for=admin --key-name=contract-tests --apply 2>&1) || { printf "%s\n" "$out" | sed -E "s/expk_[A-Za-z0-9_]+/expk_***/g" >&2; echo "FAIL: exp:graphql:enable" >&2; exit 1; }
# the key in full: the output also names it by its first characters (expk_ab12…), so the longest match is the key
key=$(printf '%s\n' "$out" | grep -o 'expk_[A-Za-z0-9_]*' | awk '{ print length($0), $0 }' | sort -rn | head -1 | cut -d' ' -f2 || true)
echo "EXPONENTIAL_CONTRACT_URL=http://localhost:$port"
if [ -n "$key" ]; then
  [ -n "${GITHUB_ACTIONS:-}" ] && echo "::add-mask::$key" >&2
  echo "EXPONENTIAL_CONTRACT_KEY=$key"
fi
echo "PASS: demo site on http://localhost:$port" >&2
