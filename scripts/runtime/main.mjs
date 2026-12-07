#!/usr/bin/env node
// Runs a package's runtime cases in the runtime that runs this file: Node.js, Bun or Deno.
//
//   node     scripts/runtime/main.mjs test/runtime/cases.mjs
//   bun      scripts/runtime/main.mjs test/runtime/cases.mjs
//   deno run -A --node-modules-dir=manual scripts/runtime/main.mjs test/runtime/cases.mjs
//
// Environment: EXP_RUNTIME_BASE (the echo server, required); EXP_LIVE_URL, EXP_LIVE_KEY, EXP_LIVE_SITEACCESS (a live
// Exponential site: the live cases run too). workerd has its own driver (workerd.mjs) around the same harness.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { report, runAll } from './harness.mjs';

const runtime = typeof globalThis.Bun !== 'undefined' ? 'bun' : typeof globalThis.Deno !== 'undefined' ? 'deno' : 'node';
const env = (key) => (globalThis.Deno ? globalThis.Deno.env.get(key) : process.env[key]) ?? '';
const argv = globalThis.Deno ? globalThis.Deno.args : process.argv.slice(2);
const exit = (code) => (globalThis.Deno ? globalThis.Deno.exit(code) : process.exit(code));

const file = argv[0] ?? 'test/runtime/cases.mjs';
const base = env('EXP_RUNTIME_BASE');
if (!base) {
  console.error('FAIL: EXP_RUNTIME_BASE is not set (start scripts/runtime/echo-server.mjs first)');
  exit(2);
}
const live = env('EXP_LIVE_URL') ? { url: env('EXP_LIVE_URL'), key: env('EXP_LIVE_KEY') || undefined, siteaccess: env('EXP_LIVE_SITEACCESS') || 'site' } : null;
const { default: cases } = await import(pathToFileURL(resolve(file)).href);
const version = runtime === 'bun' ? globalThis.Bun.version : runtime === 'deno' ? globalThis.Deno.version.deno : process.versions.node;
const results = await runAll(cases, { base, live, runtime });
exit(report(results, `${runtime} ${version}`));
