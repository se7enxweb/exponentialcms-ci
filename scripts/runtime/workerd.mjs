#!/usr/bin/env node
// Runs a package's runtime cases in workerd, the runtime of Cloudflare Workers, through Miniflare: the cases file and
// the built package are bundled into one Worker module (esbuild, the worker conditions), Miniflare starts workerd,
// and one request to the Worker runs every case there and answers the results.
//
//   node scripts/runtime/workerd.mjs test/runtime/cases.mjs
//
// Same environment as main.mjs. Miniflare and esbuild are installed at pinned versions into a directory of their own
// (EXP_RUNTIME_TOOLS, default $RUNNER_TEMP or the system temp directory), never into the package.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { report } from './harness.mjs';

const MINIFLARE = 'miniflare@4.20260730.0';
const ESBUILD = 'esbuild@0.28.2';
const COMPATIBILITY_DATE = '2026-07-01';

const file = resolve(process.argv[2] ?? 'test/runtime/cases.mjs');
const base = process.env.EXP_RUNTIME_BASE;
if (!base) {
  console.error('FAIL: EXP_RUNTIME_BASE is not set (start scripts/runtime/echo-server.mjs first)');
  process.exit(2);
}
const tools = process.env.EXP_RUNTIME_TOOLS ?? join(process.env.RUNNER_TEMP ?? tmpdir(), 'exp-runtime-tools');
mkdirSync(tools, { recursive: true });
if (!existsSync(join(tools, 'node_modules', 'miniflare')) || !existsSync(join(tools, 'node_modules', 'esbuild'))) {
  if (!existsSync(join(tools, 'package.json'))) writeFileSync(join(tools, 'package.json'), '{ "private": true }\n');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefix', tools, MINIFLARE, ESBUILD], { stdio: ['ignore', 'ignore', 'inherit'] });
}
const require = createRequire(join(tools, 'package.json'));
const esbuild = require('esbuild');
const { Miniflare } = require('miniflare');

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(dirname(file), '.workerd-entry.mjs');
writeFileSync(entry, `import cases from ${JSON.stringify(file)};
import { runAll } from ${JSON.stringify(join(here, 'harness.mjs'))};
export default {
  async fetch(request) {
    const input = await request.json();
    const results = await runAll(cases, { base: input.base, live: input.live, runtime: 'workerd' });
    return new Response(JSON.stringify(results), { headers: { 'content-type': 'application/json' } });
  },
};
`);
let script;
try {
  const built = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser', 'import', 'default'], mainFields: ['module', 'main'], external: ['node:*'], logLevel: 'error',
  });
  script = built.outputFiles[0].text;
} finally {
  unlinkSync(entry);
}

const mf = new Miniflare({ modules: true, script, compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ['nodejs_compat'] });
let code = 1;
try {
  const live = process.env.EXP_LIVE_URL ? { url: process.env.EXP_LIVE_URL, key: process.env.EXP_LIVE_KEY || undefined, siteaccess: process.env.EXP_LIVE_SITEACCESS || 'site' } : null;
  const res = await mf.dispatchFetch('http://worker.test/run', { method: 'POST', body: JSON.stringify({ base, live }) });
  const text = await res.text();
  let results;
  try { results = JSON.parse(text); } catch { throw new Error(`the Worker answered ${res.status}: ${text.slice(0, 500)}`); }
  code = report(results, `workerd (miniflare, compatibility date ${COMPATIBILITY_DATE})`);
} finally {
  await mf.dispose();
}
process.exit(code);
