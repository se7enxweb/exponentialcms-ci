#!/usr/bin/env node
// Checks every @exponentialcms/* repository of repos.json in one run and exits 1 on any failure. The gate in front of
// release-publish.mjs.
//
// Per package (scripts/package-gates.mjs): metadata, the license expression and files, docs (README sections,
// CONTRIBUTING, CHANGELOG, API reference), hygiene (no internal hosts, private paths, secrets or stale kernel pull
// requests), and with --full also npm pack contents, publint and @arethetypeswrong/cli.
// Across packages: one SPDX expression everywhere, one version everywhere, internal ranges that match the release
// train, no git or GitHub sources, the publish order (no cycle).
//
//   node scripts/release-verify.mjs                       clone main of every repo into ./work (shallow), static gates
//   node scripts/release-verify.mjs --repos-dir ../       use existing clones instead (exponentialcms-*, create-...)
//   node scripts/release-verify.mjs --full                also npm ci, build, pack, publint, attw (slow: one at a time)
//   node scripts/release-verify.mjs --release             as for the release itself: the release edits of
//                                                         release-publish.mjs (lib/release-edits.mjs) are applied to
//                                                         each checkout first (with --full after npm ci, then
//                                                         docs:api), and then every version must be the train's,
//                                                         every internal range ^<train>, no git source even in
//                                                         devDependencies, a CHANGELOG section for the version.
//                                                         With --repos-dir the edits land in those clones: use a copy
//   --json <file>                                         also write the results as JSON
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LICENSE, OWNER, SCOPE, internalDeps, isNonRegistrySpec, publishOrder, releaseRangeOk, train, versionOf } from './lib/train.mjs';
import { applyReleaseEdits, remoteTags } from './lib/release-edits.mjs';

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const full = args.includes('--full');
const release = args.includes('--release');
const reposDir = opt('--repos-dir') ? resolve(opt('--repos-dir')) : null;
const work = resolve(opt('--work') ?? 'work');
const jsonOut = opt('--json');
const gates = new URL('./package-gates.mjs', import.meta.url).pathname;
const t = train();

const rows = [];
const cross = [];
const packages = {};
const dirs = {};

for (const repo of t.repos) {
  let dir = reposDir ? join(reposDir, repo) : join(work, repo);
  if (!reposDir) {
    mkdirSync(work, { recursive: true });
    if (!existsSync(dir)) execFileSync('git', ['clone', '--quiet', '--depth', '1', `https://github.com/${OWNER}/${repo}.git`, dir], { stdio: 'inherit' });
    else {
      // the release edits of an earlier --release run: start from main as it is
      execFileSync('git', ['-C', dir, 'checkout', '--quiet', '--', '.'], { stdio: 'inherit' });
      execFileSync('git', ['-C', dir, 'pull', '--quiet', '--ff-only'], { stdio: 'inherit' });
    }
  }
  if (!existsSync(join(dir, 'package.json'))) {
    rows.push({ repo, ok: false, problems: ['no checkout (package.json missing)'] });
    continue;
  }
  dirs[repo] = dir;
  // npm ci needs package.json as the lockfile has it: with --full the edits come after it
  const edit = () => applyReleaseEdits(dir, t, { tags: remoteTags(dir) });
  if (release && !full) edit();
  packages[repo] = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (full) {
    const steps = [['ci', '--no-audit', '--no-fund'], ...(release ? ['edit'] : []), ['run', 'build', '--if-present']];
    for (const step of steps) {
      if (step === 'edit') {
        packages[repo] = edit();
        if (packages[repo].scripts?.['docs:api']) steps.splice(steps.indexOf(step) + 1, 0, ['run', 'docs:api']);
        continue;
      }
      const r = spawnSync('npm', step, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) {
        rows.push({ repo, ok: false, problems: [`npm ${step.join(' ')} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`] });
        dir = null;
        break;
      }
    }
    if (!dir) continue;
  }
  const r = spawnSync(process.execPath, [gates, dir, '--json', ...(full ? ['--pack'] : []), ...(release ? ['--release'] : [])], { encoding: 'utf8' });
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    rows.push({ repo, ok: false, problems: [`package-gates did not answer: ${r.stderr.trim().slice(0, 300)}`] });
    continue;
  }
  const problems = report.results.filter((x) => !x.ok).map((x) => `${x.gate}: ${x.message}`);
  rows.push({ repo, name: report.name, version: report.version, ok: problems.length === 0, problems, gates: report.results.map((x) => `${x.ok ? '+' : '-'}${x.gate}`) });
}

// ---- across packages
const fail = (check, message) => cross.push({ check, ok: false, message });
const licenses = new Set(Object.values(packages).map((p) => p.license));
if (licenses.size !== 1 || !licenses.has(LICENSE)) fail('spdx', `package.json license differs: ${[...licenses].join(' | ')}`);
// every package at its own release version (release.json "versions", else the train's), in release mode; outside it,
// every package of the same 1.x line
const offTrain = Object.entries(packages).filter(([r, p]) => p.version !== versionOf(t, r));
if (release && offTrain.length) fail('versions', `not at the train version: ${offTrain.map(([r, p]) => `${r}@${p.version} (${versionOf(t, r)})`).join(', ')}`);
const majors = new Set(Object.values(packages).map((p) => String(p.version).split('.')[0]));
if (majors.size !== 1) fail('versions', `major versions differ: ${Object.entries(packages).map(([r, p]) => `${r}@${p.version}`).join(', ')}`);
const known = new Set(Object.values(packages).map((p) => p.name));
for (const [repo, pkg] of Object.entries(packages)) {
  for (const d of internalDeps(pkg)) {
    if (!known.has(d.name)) fail('ranges', `${repo}: ${d.section} ${d.name} is not a package of the train`);
    if (d.section === 'devDependencies') {
      if (release && isNonRegistrySpec(d.spec)) fail('sources', `${repo}: devDependencies ${d.name} is "${d.spec}" (the release switches it to ^${t.version})`);
      continue;
    }
    if (isNonRegistrySpec(d.spec)) fail('sources', `${repo}: ${d.section} ${d.name} is "${d.spec}"`);
    else if (release ? !releaseRangeOk(t, d.spec, d.repo) : !/^\^1\.\d+\.\d+$/.test(d.spec)) fail('ranges', `${repo}: ${d.section} ${d.name}@${d.spec} does not match the train (${release ? `^${t.rangeFloor ?? t.version} up to ^${versionOf(t, d.repo)}` : '^1.x.y'})`);
  }
}
let order = [];
try {
  order = publishOrder(packages);
} catch (error) {
  fail('order', error.message);
}
const devPins = Object.entries(packages).flatMap(([repo, pkg]) => internalDeps(pkg).filter((d) => d.section === 'devDependencies' && isNonRegistrySpec(d.spec)).map((d) => `${repo}:${d.name.slice(SCOPE.length)}`));

// ---- report
const pad = (s, n) => String(s).padEnd(n);
console.log(`Release train ${t.version}: ${t.repos.length} repositories${full ? ' (full: pack, publint, attw)' : ' (static gates)'}${release ? ', release mode' : ''}\n`);
for (const r of rows) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${pad(r.repo, 32)} ${pad(r.version ?? '-', 8)} ${(r.gates ?? []).join(' ')}`);
  for (const p of r.problems) console.log(`       ${p}`);
}
console.log('');
for (const c of cross) console.log(`FAIL ${c.check}: ${c.message}`);
if (cross.length === 0) console.log('PASS across packages: one SPDX expression, one version, internal ranges, no git sources at runtime, no cycle');
if (!release && devPins.length) console.log(`NOTE ${devPins.length} devDependencies still come from GitHub (release-publish.mjs switches them to ^${t.version}): ${devPins.join(', ')}`);
console.log(`\nPublish order: ${order.join(' -> ')}`);
const failed = rows.filter((r) => !r.ok).length + cross.length;
console.log(failed ? `\nFAIL: ${failed} problem group(s)` : '\nPASS: every repository is ready');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ train: t.version, full, release, rows, cross, order, devPins }, null, 2) + '\n');
process.exit(failed ? 1 : 0);
