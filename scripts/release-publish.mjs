#!/usr/bin/env node
// The coordinated first (and every later) npm release of the @exponentialcms/* packages, in dependency order. It
// stops at the first failure: nothing after a failed package is touched.
//
// DRY RUN (the default) changes nothing anywhere. For each package, in order, in a fresh clone of main under --work:
//   1. npm ci (the lockfile as committed), then the internal packages are swapped for the packs this run already made
//      of the packages before it, so every package is built and checked against the train it will be released with;
//   2. the release edits (lib/release-edits.mjs): version = the train's (release.json), every internal range =
//      ^<train>, devDependencies from GitHub -> ^<train>, CHANGELOG "## Unreleased" -> "## <train> (<date>)" with the
//      note of release.json "unpublishedTags" for each such tag the repository has, the README's "Not on npm yet"
//      note removed; then docs/api-reference.md regenerated (npm run docs:api), because it names the version;
//   3. npm run build, npm run docs:check (what CI checks on the release commit), the release gates
//      (package-gates.mjs --pack --release: metadata, license, docs, hygiene, pack, publint, attw), npm pack into the
//      packs directory, npm publish --dry-run.
//
// RELEASE (--release, and EXP_RELEASE_CONFIRM=<train version> in the environment; the owner's step) does, per package:
//   1. + 2. as above on the clone, then npm install --package-lock-only (the internal packages now resolve from the
//      registry, where this run published them a moment ago), npm ci, docs:api, build and the release gates;
//   3. commit "Updated: Version <train>, the first npm release" (package.json, package-lock.json, CHANGELOG.md,
//      README.md, docs/api-reference.md), push to main (https, with the credentials of gh), wait until CI on that
//      commit is green;
//   4. tag v<train> on that commit, push the tag, wait until the Release workflow (release.yml) is green: it runs
//      the gates again and npm publish --provenance;
//   5. verify from the registry: the version is there with an integrity hash and a provenance attestation, and a
//      clean install imports it.
//   A tag is permanent and a published version can never be replaced: a failure stops the run, and the fix is the
//   next version, never a moved tag.
//
// STAGED (--stage, with EXP_RELEASE_CONFIRM as above and EXP_NPM_TOKEN_FILE = a file holding an npm token that may
// stage) releases in rounds through npm staged publishing (npm 11.15 or later, Node.js 22.14 or later). A staged
// version is installable only after a maintainer approves it with 2FA on npmjs.com, so a package is built against the
// registry only once every internal package it needs is live (lib/stage-rounds.mjs). Each run is one round:
//   1. the check of --check-approved below (live packages are skipped, staged ones are never staged again);
//   2. every package whose internal dependencies are all live: release edits, lockfile, build, gates, commit and push
//      as --release does (a package whose tag v<train> exists already is checked out at that tag, and its commit must
//      hold the release edits as they are), then CI on every commit of the round, waited for together;
//   3. tag v<train> (an existing tag is used as it is, never moved), then npm stage publish --access public from that
//      very checkout, with the token in a temporary npmrc (0600, removed at the end); the stage id goes to
//      <work>/stage-state.json, the round's report to <work>/stage-round-<n>.txt (and .json);
//   4. it stops: the owner approves the round on npmjs.com -> Staged Packages; the next run is the next round.
// Packages staged this way carry no provenance attestation (they are staged from a checkout, not from CI).
// CHECK (--check-approved, the same environment) changes nothing on npm: it confirms which staged versions are live
// (npm view name@version), verifies each from the registry (integrity, a clean install imports it), creates the
// package's GitHub release v<train> when it is missing, and prints what the next round would stage.
//
//   node scripts/release-publish.mjs [--work work-release] [--only repo,repo] [--from repo]
//   EXP_RELEASE_CONFIRM=<train version> node scripts/release-publish.mjs --release [--work <dir>]
//   EXP_RELEASE_CONFIRM=<train version> EXP_NPM_TOKEN_FILE=<file> node scripts/release-publish.mjs --stage [--work <dir>] [--only repo,repo]
//   EXP_RELEASE_CONFIRM=<train version> EXP_NPM_TOKEN_FILE=<file> node scripts/release-publish.mjs --check-approved [--work <dir>]
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OWNER, publishOrder, train, versionOf } from './lib/train.mjs';
import { applyReleaseEdits, releaseCommitBody, remoteTags } from './lib/release-edits.mjs';
import { isPendingStage, parseStageId, planRound, releaseNotes, roundReport } from './lib/stage-rounds.mjs';

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const release = args.includes('--release');
const stage = args.includes('--stage');
const checkApproved = args.includes('--check-approved');
const changes = release || stage || checkApproved;
const t = train();
const work = resolve(opt('--work') ?? (changes ? 'work-release' : 'work-dry-run'));
const packs = join(work, '.packs');
const here = new URL('.', import.meta.url).pathname;

if ([release, stage, checkApproved].filter(Boolean).length > 1) {
  console.error('FAIL: --release, --stage and --check-approved are separate runs');
  process.exit(2);
}
if (changes && process.env.EXP_RELEASE_CONFIRM !== t.version) {
  console.error(`FAIL: a release needs EXP_RELEASE_CONFIRM=${t.version} in the environment (the train version of release.json)`);
  process.exit(2);
}
if ((stage || checkApproved) && !(process.env.EXP_NPM_TOKEN_FILE && existsSync(process.env.EXP_NPM_TOKEN_FILE))) {
  console.error('FAIL: --stage and --check-approved need EXP_NPM_TOKEN_FILE, a file holding an npm token that may stage');
  process.exit(2);
}

const sh = (cmd, cmdArgs, cwd, { quiet = false } = {}) => {
  const r = spawnSync(cmd, cmdArgs, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (${r.status}):\n${(r.stderr || r.stdout).trim().split('\n').slice(-15).join('\n')}`);
  if (!quiet && r.stdout.trim()) console.log(r.stdout.trim().split('\n').slice(-3).map((l) => `    ${l}`).join('\n'));
  return r.stdout;
};
/** npm run <script> when the package has that script. */
const runIf = (dir, script) => {
  if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts?.[script]) sh('npm', ['run', script], dir, { quiet: true });
};
/** git push over https with the credentials of gh (the clones are https; no credential helper is assumed). */
const push = (dir, ref) => sh('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push', '--quiet', 'origin', ref], dir);
const step = (repo, what) => console.log(`  [${repo}] ${what}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until the workflow run of that file on that commit has completed; throws unless it succeeded. */
async function waitForRun(repo, workflow, sha, minutes = Number(process.env.EXP_RELEASE_CI_WAIT_MINUTES || 45)) {
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    const out = execFileSync('gh', ['run', 'list', '-R', `${OWNER}/${repo}`, '--workflow', workflow, '--commit', sha, '--json', 'databaseId,status,conclusion', '--limit', '5'], { encoding: 'utf8' });
    const runs = JSON.parse(out);
    if (runs.length && runs.every((r) => r.status === 'completed')) {
      const bad = runs.find((r) => r.conclusion !== 'success');
      if (bad) throw new Error(`${workflow} on ${sha.slice(0, 10)} ended "${bad.conclusion}" (gh run view ${bad.databaseId} -R ${OWNER}/${repo})`);
      return;
    }
    await sleep(20_000);
  }
  throw new Error(`${workflow} on ${sha.slice(0, 10)} did not finish in ${minutes} minutes`);
}

/** The commit the remote tag v<train> points at, or '' when there is no such tag. */
const remoteTagSha = (dir) => sh('git', ['ls-remote', '--tags', 'origin', `refs/tags/v${t.version}^{}`], dir, { quiet: true }).trim().split(/\s+/)[0] || '';
/**
 * The clone of a release run: at the tag v<train> when that tag exists (it is permanent, so the release is that
 * commit), otherwise at main as the remote has it. Returns the tag's commit, or ''.
 */
function checkoutForRelease(repo, dir) {
  if (!existsSync(dir)) sh('git', ['clone', '--quiet', `https://github.com/${OWNER}/${repo}.git`, dir], work);
  else sh('git', ['-C', dir, 'checkout', '--quiet', '--', '.'], work);
  sh('git', ['fetch', '--quiet', '--tags', 'origin'], dir);
  const tagSha = remoteTagSha(dir);
  if (tagSha) sh('git', ['checkout', '--quiet', '--detach', tagSha], dir);
  else {
    sh('git', ['checkout', '--quiet', 'main'], dir);
    sh('git', ['merge', '--quiet', '--ff-only', 'origin/main'], dir);
  }
  return tagSha;
}
/**
 * The release edits, lockfile against the registry, build and gates; a commit pushed to main when the edits change
 * anything. A checkout at an existing tag must hold the release edits already: a tag is never moved, so a tagged
 * commit without them can only go on with the next version. Returns the commit to release.
 */
function prepareRelease(repo, dir, tags, tagSha) {
  step(repo, `release edits, lockfile against the registry${tagSha ? ` (at the existing tag v${t.version}, ${tagSha.slice(0, 10)})` : ''}`);
  applyReleaseEdits(dir, t, { tags });
  sh('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
  sh('npm', ['ci', '--no-audit', '--no-fund'], dir, { quiet: true });
  runIf(dir, 'docs:api');
  sh('npm', ['run', 'build', '--if-present'], dir, { quiet: true });
  sh(process.execPath, [join(here, 'package-gates.mjs'), dir, '--pack', '--release'], dir);
  const files = ['package.json', 'package-lock.json', 'CHANGELOG.md', 'README.md', 'docs/api-reference.md'].filter((f) => existsSync(join(dir, f)));
  const changed = sh('git', ['status', '--porcelain', '--', ...files], dir, { quiet: true }).trim();
  if (changed && tagSha) throw new Error(`v${t.version} exists already on ${tagSha.slice(0, 10)}, and the release edits still change ${changed.split('\n').map((l) => l.slice(3)).join(', ')} there: the release goes on with the next version`);
  if (changed) {
    sh('git', ['add', '--', ...files], dir);
    sh('git', ['commit', '--quiet', '-m', `Updated: Version ${t.version}, the first npm release`, '-m', releaseCommitBody(t, tags)], dir);
    push(dir, 'HEAD:main');
  }
  return sh('git', ['rev-parse', 'HEAD'], dir, { quiet: true }).trim();
}
/** Tags that commit v<train> and pushes the tag; a tag that exists already is used as it is, never moved. */
function tagRelease(dir, name, sha) {
  const remoteTag = remoteTagSha(dir);
  if (remoteTag && remoteTag !== sha) throw new Error(`v${t.version} exists already on ${remoteTag.slice(0, 10)}, not on ${sha.slice(0, 10)}: the release goes on with the next version`);
  if (!remoteTag) {
    sh('git', ['tag', '-a', `v${t.version}`, '-m', `${name} ${t.version}`, sha], dir);
    push(dir, `v${t.version}`);
  }
}

// ---- --stage and --check-approved: npm staged publishing, in rounds the owner approves on npmjs.com
const stateFile = join(work, 'stage-state.json');
function loadState() {
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { version: t.version, packages: {}, rounds: [] };
  if (state.version !== t.version) throw new Error(`${stateFile} is of train ${state.version}, not ${t.version}`);
  return state;
}
const saveState = (state) => writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');
/**
 * A temporary npm user config holding the token (directory 0700, file 0600): npm reads it through
 * npm_config_userconfig, so the token is never on a command line or in an environment variable. Removed on exit.
 */
function npmAuthEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'exp-release-npmrc-'));
  chmodSync(dir, 0o700);
  const token = readFileSync(process.env.EXP_NPM_TOKEN_FILE, 'utf8').trim();
  if (!token) throw new Error('EXP_NPM_TOKEN_FILE is empty');
  const npmrc = join(dir, 'npmrc');
  writeFileSync(npmrc, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  process.on('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { cleanup(); process.exit(130); });
  return { ...process.env, npm_config_userconfig: npmrc, NPM_CONFIG_PROVENANCE: 'false' };
}
const npmOut = (npmArgs, env, cwd = work) => spawnSync('npm', npmArgs, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
/**
 * The version a repository is released at: release.json "versions", else the train version. A package released at
 * a version of its own (the generated clients start at 0.0.x) is live, staged or verified at that version.
 */
const vOf = (repo) => versionOf(t, repo);
/**
 * The version is live: npm view answers it (a staged version is not visible before its approval). The registry
 * decides, whatever stage-state.json says or does not say: a version staged by the package's own Release workflow
 * is never in that file, and it must never be staged a second time.
 */
const isLive = (repo) => {
  const r = npmOut(['view', `${packages[repo].name}@${vOf(repo)}`, 'version'], process.env);
  return r.status === 0 && r.stdout.trim() === vOf(repo);
};
/** The staged versions of the account that wait for approval (npm stage list). */
function pendingStages(env) {
  const r = npmOut(['stage', 'list', '--json'], env);
  if (r.status !== 0) throw new Error(`npm stage list failed:\n${(r.stderr || r.stdout).trim().split('\n').slice(-8).join('\n')}`);
  return JSON.parse(r.stdout || '[]');
}
/** Which packages are live and which are staged and wait for approval (the state file, then npm stage list). */
function registryStatus(state, env) {
  const live = new Set();
  const staged = new Set();
  const items = pendingStages(env);
  for (const repo of t.repos) {
    const name = packages[repo].name;
    if (isLive(repo)) live.add(repo);
    else if (state.packages[repo]?.stageId || items.some((i) => isPendingStage(i, name, vOf(repo)))) staged.add(repo);
  }
  return { live, staged, items };
}
/** A live package: verified from the registry (integrity, a clean install imports it), and its GitHub release. */
function afterLive(state, repo) {
  const name = packages[repo].name;
  const version = vOf(repo);
  const entry = (state.packages[repo] ??= { name });
  if (entry.githubRelease) return;
  const integrity = sh('npm', ['view', `${name}@${version}`, 'dist.integrity'], work, { quiet: true }).trim();
  if (!integrity) throw new Error(`${name}@${version}: no integrity on the registry`);
  const probe = mkdtempSync(join(tmpdir(), 'exp-release-probe-'));
  try {
    writeFileSync(join(probe, 'package.json'), '{ "private": true, "type": "module" }\n');
    sh('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', `${name}@${version}`], probe, { quiet: true });
    if (packages[repo].exports) sh(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(name)})`], probe, { quiet: true });
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
  entry.integrity = integrity;
  const tag = `v${version}`;
  const exists = spawnSync('gh', ['release', 'view', tag, '-R', `${OWNER}/${repo}`, '--json', 'url'], { encoding: 'utf8' });
  if (exists.status === 0) entry.githubRelease = JSON.parse(exists.stdout).url;
  else {
    const dir = join(work, repo);
    if (!existsSync(dir)) sh('git', ['clone', '--quiet', `https://github.com/${OWNER}/${repo}.git`, dir], work);
    sh('git', ['fetch', '--quiet', '--tags', 'origin'], dir);
    const changelog = spawnSync('git', ['show', `${tag}:CHANGELOG.md`], { cwd: dir, encoding: 'utf8' }).stdout ?? '';
    const notes = join(work, `.release-notes-${repo}.md`);
    writeFileSync(notes, releaseNotes(changelog, version, name));
    entry.githubRelease = sh('gh', ['release', 'create', tag, '-R', `${OWNER}/${repo}`, '--verify-tag', '--title', `${name} ${version}`, '--notes-file', notes], work, { quiet: true }).trim();
    rmSync(notes, { force: true });
  }
  saveState(state);
  step(repo, `live: ${name}@${version} ${integrity.slice(0, 20)}... GitHub release ${entry.githubRelease}`);
}
/** Stages the package from its checkout at the tagged commit; returns the stage id. */
function stagePublish(state, repo, dir, sha, round, env) {
  const name = packages[repo].name;
  const version = vOf(repo);
  if (sh('git', ['rev-parse', 'HEAD'], dir, { quiet: true }).trim() !== sha) throw new Error(`the checkout is not at ${sha.slice(0, 10)}`);
  const dirty = sh('git', ['status', '--porcelain', '--untracked-files=no'], dir, { quiet: true }).trim();
  if (dirty) throw new Error(`the checkout differs from ${sha.slice(0, 10)}:\n${dirty}`);
  // npm rate-limits staging (429) after a burst: wait and try again, up to 5 times (3, 6, 9, 12 minutes)
  let r;
  for (let attempt = 1; ; attempt++) {
    r = npmOut(['stage', 'publish', '--access', 'public', '--ignore-scripts', '--provenance=false'], env, dir);
    if (r.status === 0 || attempt > 4 || !/E429|Too Many Requests|rate limit/i.test(`${r.stderr}${r.stdout}`)) break;
    step(repo, `npm rate limit, waiting ${3 * attempt} minutes (try ${attempt + 1} of 5)`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3 * attempt * 60_000);
  }
  if (r.status !== 0) throw new Error(`npm stage publish failed (${r.status}):\n${(r.stderr || r.stdout).trim().split('\n').slice(-12).join('\n')}`);
  const stageId = parseStageId(r.stdout) ?? pendingStages(env).find((i) => isPendingStage(i, name, version))?.id;
  if (!stageId) throw new Error(`npm stage publish answered without a stage id:\n${r.stdout.trim()}`);
  state.packages[repo] = { name, sha, stageId, round, stagedAt: new Date().toISOString() };
  saveState(state);
  step(repo, `staged ${name}@${version}: stage ${stageId}`);
  return stageId;
}
/** One run of --check-approved or --stage. Returns the exit code. */
async function stagedRun() {
  mkdirSync(work, { recursive: true });
  const state = loadState();
  const env = npmAuthEnv();
  const { live, staged } = registryStatus(state, env);
  console.log(`${stage ? 'STAGE' : 'CHECK'} of train ${t.version}: ${live.size} of ${t.repos.length} live, ${staged.size} staged and waiting for approval\n`);
  const failed = [];
  for (const repo of publishOrder(packages).filter((r) => live.has(r))) {
    try {
      afterLive(state, repo);
    } catch (error) {
      failed.push(repo);
      console.error(`FAIL ${repo}: ${error.message}`);
    }
  }
  const plan = planRound(packages, { live, staged });
  if (plan.staged.length) console.log(`\nStaged, waiting for approval on npmjs.com: ${plan.staged.map((r) => `${packages[r].name} (stage ${state.packages[r]?.stageId ?? 'see npm stage list'})`).join(', ')}`);
  let ready = publishOrder(packages).filter((r) => plan.ready.includes(r));
  if (opt('--only')) ready = ready.filter((r) => opt('--only').split(',').includes(r));
  console.log(`Next round: ${ready.join(', ') || 'none'}`);
  for (const d of plan.deferred) console.log(`  later: ${d.repo} (waits for ${d.waitingFor.length > 8 ? `${d.waitingFor.length} packages` : d.waitingFor.join(', ')})`);
  if (live.size === t.repos.length) console.log(`\nPASS: all ${t.repos.length} packages of ${t.version} are live`);
  if (checkApproved || !ready.length) return failed.length ? 1 : 0;

  const round = state.rounds.length + 1;
  console.log(`\nROUND ${round}: ${ready.length} package(s)`);
  const prepared = [];
  for (const repo of ready) {
    console.log(`\n== ${repo}`);
    const dir = join(work, repo);
    try {
      const tagSha = checkoutForRelease(repo, dir);
      const sha = prepareRelease(repo, dir, remoteTags(dir), tagSha);
      step(repo, `${tagSha ? 'tag' : 'main'} at ${sha.slice(0, 10)}`);
      prepared.push({ repo, dir, sha });
    } catch (error) {
      failed.push(repo);
      console.error(`FAIL ${repo}: ${error.message}`);
    }
  }
  console.log(`\nwaiting for CI of ${prepared.map((p) => p.repo).join(', ') || 'none'}`);
  const ci = await Promise.allSettled(prepared.map((p) => waitForRun(p.repo, 'ci.yml', p.sha)));
  const done = [];
  prepared.forEach((p, i) => {
    try {
      if (ci[i].status === 'rejected') throw ci[i].reason;
      tagRelease(p.dir, packages[p.repo].name, p.sha);
      step(p.repo, `CI green, tag v${t.version} on ${p.sha.slice(0, 10)}, staging`);
      done.push({ repo: p.repo, name: packages[p.repo].name, version: vOf(p.repo), sha: p.sha, stageId: stagePublish(state, p.repo, p.dir, p.sha, round, env) });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000); // spread the stage calls out (npm rate limit)
    } catch (error) {
      failed.push(p.repo);
      console.error(`FAIL ${p.repo}: ${error.message}`);
    }
  });
  if (done.length) {
    state.rounds.push({ round, at: new Date().toISOString(), staged: done.map((d) => d.repo), failed });
    saveState(state);
    const report = roundReport(round, t.version, done, plan);
    writeFileSync(join(work, `stage-round-${round}.txt`), report);
    writeFileSync(join(work, `stage-round-${round}.json`), JSON.stringify({ round, version: t.version, staged: done, failed }, null, 2) + '\n');
    console.log(`\n${report}`);
  }
  if (failed.length) console.error(`FAIL in round ${round}: ${failed.join(', ')} (fix them and run --stage again: what is staged or live is skipped, a pushed tag stays as it is)`);
  return failed.length ? 1 : 0;
}

// ---- the order, from main of every repository
mkdirSync(packs, { recursive: true });
const packages = {};
for (const repo of t.repos) {
  const res = await fetch(`https://raw.githubusercontent.com/${OWNER}/${repo}/main/package.json`);
  if (!res.ok) throw new Error(`${repo}: package.json answered ${res.status}`);
  packages[repo] = await res.json();
}
if (stage || checkApproved) process.exit(await stagedRun());
let order = publishOrder(packages);
if (opt('--only')) order = order.filter((r) => opt('--only').split(',').includes(r));
if (opt('--from')) order = order.slice(order.indexOf(opt('--from')));
console.log(`${release ? 'RELEASE' : 'DRY RUN'} of train ${t.version}: ${order.length} packages\n${order.join(' -> ')}\n`);

const done = [];
for (const repo of order) {
  console.log(`\n== ${repo}`);
  const dir = join(work, repo);
  try {
    // A package released at a version of its own (release.json "versions") that is live already is done: the train's
    // release edits would move it to the train version, which it is not released at.
    if (vOf(repo) !== t.version && isLive(repo)) {
      step(repo, `${packages[repo].name}@${vOf(repo)} (its own version) is on npm already: skipped`);
      done.push(repo);
      continue;
    }
    if (release) {
      const name = packages[repo].name;
      const published = spawnSync('npm', ['view', `${name}@${vOf(repo)}`, 'version'], { encoding: 'utf8' });
      if (published.status === 0 && published.stdout.trim() === vOf(repo)) {
        step(repo, `${name}@${vOf(repo)} is on npm already: skipped`);
        done.push(repo);
        continue;
      }
      const tagSha = checkoutForRelease(repo, dir);
      const sha = prepareRelease(repo, dir, remoteTags(dir), tagSha);
      step(repo, `${tagSha ? 'tag' : 'main'} at ${sha.slice(0, 10)}, waiting for CI`);
      await waitForRun(repo, 'ci.yml', sha);
      tagRelease(dir, name, sha);
      step(repo, `tag v${t.version} pushed, waiting for the Release workflow`);
      await waitForRun(repo, 'release.yml', sha, Number(process.env.EXP_RELEASE_WAIT_MINUTES || 60));
      step(repo, 'verifying from the registry');
      const integrity = sh('npm', ['view', `${name}@${t.version}`, 'dist.integrity'], dir, { quiet: true }).trim();
      const attestations = sh('npm', ['view', `${name}@${t.version}`, 'dist.attestations.url'], dir, { quiet: true }).trim();
      if (!integrity || !attestations) throw new Error(`${name}@${t.version}: no integrity or no provenance on the registry`);
      const probe = mkdtempSync(join(tmpdir(), 'exp-release-probe-'));
      writeFileSync(join(probe, 'package.json'), '{ "private": true, "type": "module" }\n');
      sh('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', `${name}@${t.version}`], probe, { quiet: true });
      if (packages[repo].exports) sh(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(name)}); console.log('imports')`], probe);
      step(repo, `PASS ${name}@${t.version} ${integrity.slice(0, 20)}... provenance ${attestations}`);
    } else {
      if (!existsSync(dir)) sh('git', ['clone', '--quiet', `https://github.com/${OWNER}/${repo}.git`, dir], work);
      else {
        // a dry run that stopped half-way leaves its edits behind: start from main as it is
        sh('git', ['-C', dir, 'checkout', '--quiet', '--', '.'], work);
        sh('git', ['-C', dir, 'pull', '--quiet', '--ff-only'], work);
      }
      const tags = remoteTags(dir);
      const name = packages[repo].name;
      step(repo, 'npm ci, the train so far in place of the internal pins');
      sh('npm', ['ci', '--no-audit', '--no-fund'], dir, { quiet: true });
      if (readdirSync(packs).some((f) => f.endsWith('.tgz'))) sh(process.execPath, [join(here, 'sync-swap.mjs'), dir, packs], dir, { quiet: true });
      step(repo, 'release edits, docs:api, build, docs:check, gates, pack, publish --dry-run');
      applyReleaseEdits(dir, t, { tags });
      runIf(dir, 'docs:api');
      sh('npm', ['run', 'build', '--if-present'], dir, { quiet: true });
      runIf(dir, 'docs:check');
      sh(process.execPath, [join(here, 'package-gates.mjs'), dir, '--pack', '--release'], dir);
      sh('npm', ['pack', '--ignore-scripts', '--pack-destination', packs], dir, { quiet: true });
      const env = { ...process.env, NPM_CONFIG_PROVENANCE: 'false' };
      const r = spawnSync('npm', ['publish', '--dry-run', '--ignore-scripts', '--access', 'public'], { cwd: dir, encoding: 'utf8', env });
      if (r.status !== 0) throw new Error(`npm publish --dry-run failed:\n${r.stderr.trim().split('\n').slice(-10).join('\n')}`);
      // leave the clone as main has it, so a later run starts from main again
      sh('git', ['checkout', '--quiet', '--', '.'], dir);
      step(repo, `PASS ${name}@${t.version} (dry run)`);
    }
    done.push(repo);
  } catch (error) {
    console.error(`\nFAIL ${repo}: ${error.message}`);
    console.error(`\nStopped. Done: ${done.join(', ') || 'none'}. Not started: ${order.slice(order.indexOf(repo) + 1).join(', ') || 'none'}.`);
    if (release) console.error(`Fix ${repo}, then go on with --from ${repo} (published versions are skipped, never replaced).`);
    process.exit(1);
  }
}
console.log(`\nPASS: ${done.length} packages ${release ? 'released' : 'ready (dry run)'}: ${done.join(', ')}`);
