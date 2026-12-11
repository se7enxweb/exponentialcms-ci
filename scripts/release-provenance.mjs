#!/usr/bin/env node
// A release published from CI with npm provenance: pushes the tag v<version> of every package, in dependency order,
// and lets each package's Release workflow (templates/release.yml, on a GitHub-hosted runner) publish it. Nothing is
// published from this machine, so every version carries a provenance attestation.
//
// The version of a package is release.json "versions"[repo], else the train version. Its release commit (version in
// package.json and package-lock.json, a CHANGELOG section) must already be on main, and so must a release.yml equal to
// templates/release.yml. For every package, in order:
//   1. live already (npm view name@version answers): reported with its attestation, skipped;
//   2. the clone (<repos-dir>/<repo>) is fetched and checked: on main, at origin/main, package.json at the version,
//      CHANGELOG with its section, release.yml as the template, and the package checks of CI ("check / ...") passed on
//      that commit (a tag is permanent: a release that cannot pass its gates is never tagged);
//   3. the tag: an existing v<version> is used only when it is on that commit (a tag is never moved);
//      otherwise, with --push, it is created (annotated) and pushed;
//   4. with --push, it waits for the Release workflow of the tag and reports what it did: published (the attestation
//      is checked on the registry) or staged with provenance (a maintainer approves it on npmjs.com).
// It stops at the first failure; run it again with --from <repo> once fixed. Without --push it only checks.
//
//   node scripts/release-provenance.mjs --repos-dir <dir> [--push] [--only repo,repo] [--from repo] [--no-ci-check]
//   node scripts/release-provenance.mjs --verify [--only repo,repo]     the attestations on npm, nothing else
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { OWNER, internalDeps, publishOrder, train, versionOf } from './lib/train.mjs';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const pushTags = args.includes('--push');
const verifyOnly = args.includes('--verify');
const ciCheck = !args.includes('--no-ci-check');
const only = opt('--only')?.split(',').filter(Boolean);
const from = opt('--from');
const reposDir = resolve(opt('--repos-dir') ?? join(import.meta.dirname, '..', '..'));
const t = train();
const template = readFileSync(new URL('../templates/release.yml', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const run = (cmd, cmdArgs, cwd) => {
  const r = spawnSync(cmd, cmdArgs, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || r.stdout || '').trim() };
};
const sh = (cmd, cmdArgs, cwd) => {
  const r = run(cmd, cmdArgs, cwd);
  if (!r.ok) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed:\n${r.err.split('\n').slice(-10).join('\n')}`);
  return r.out;
};
const git = (dir, ...a) => sh('git', ['-C', dir, ...a]);
const push = (dir, ref) => sh('git', ['-C', dir, '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push', '--quiet', 'origin', ref]);
const npmView = (spec, field) => run('npm', ['view', spec, field]).out;

/** The provenance attestation of a published version: its URL, or '' when the version has none or is not live. */
const attestation = (name, version) => npmView(`${name}@${version}`, 'dist.attestations.url');
const isLive = (name, version) => npmView(`${name}@${version}`, 'version') === version;

// ---- the packages, in publish order
const packages = {};
for (const repo of t.repos) {
  const file = join(reposDir, repo, 'package.json');
  if (!existsSync(file)) throw new Error(`no clone of ${repo} in ${reposDir}`);
  packages[repo] = JSON.parse(readFileSync(file, 'utf8'));
}
let order = publishOrder(packages);
if (only) order = order.filter((r) => only.includes(r));
if (from) {
  if (!order.includes(from)) throw new Error(`--from ${from} is not a package of this run`);
  order = order.slice(order.indexOf(from));
}

if (verifyOnly) {
  let missing = 0;
  console.log('package | version | live | provenance');
  for (const repo of order) {
    const name = packages[repo].name;
    const version = versionOf(t, repo);
    const live = isLive(name, version);
    const att = live ? attestation(name, version) : '';
    if (!att) missing++;
    console.log(`${name} | ${version} | ${live ? 'yes' : 'no'} | ${att ? 'yes' : 'no'}`);
  }
  console.log(missing ? `FAIL: ${missing} of ${order.length} have no provenance attestation yet` : `PASS: all ${order.length} carry provenance`);
  process.exit(missing ? 1 : 0);
}

/** The package checks of CI on that commit (the jobs of package-ci.yml, "check / ..."): 'success', or why not. */
function ciState(repo, sha) {
  const runs = JSON.parse(sh('gh', ['run', 'list', '-R', `${OWNER}/${repo}`, '--workflow', 'ci.yml', '--commit', sha, '--json', 'databaseId,status', '--limit', '3']));
  if (!runs.length) return 'no CI run on this commit';
  const id = runs[0].databaseId;
  const jobs = JSON.parse(sh('gh', ['api', `repos/${OWNER}/${repo}/actions/runs/${id}/jobs?per_page=100`])).jobs;
  const checks = jobs.filter((j) => j.name.startsWith('check / '));
  if (!checks.length) return runs[0].status === 'completed' ? `CI run ${id} has no package checks` : `CI run ${id} is ${runs[0].status}`;
  const pending = checks.filter((j) => j.status !== 'completed');
  if (pending.length) return `CI run ${id} is still running (${pending.length} checks)`;
  const bad = checks.filter((j) => j.conclusion !== 'success');
  return bad.length ? `CI run ${id}: ${bad.map((j) => `${j.name} ${j.conclusion}`).join(', ')}` : 'success';
}

/** Waits for the Release workflow of the tag; returns its run id and conclusion. */
async function waitForRelease(repo, tag, minutes = Number(process.env.EXP_RELEASE_WAIT_MINUTES || 60)) {
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    const runs = JSON.parse(sh('gh', ['run', 'list', '-R', `${OWNER}/${repo}`, '--workflow', 'release.yml', '--branch', tag, '--json', 'databaseId,status,conclusion', '--limit', '1']));
    if (runs[0]?.status === 'completed') return runs[0];
    await sleep(20_000);
  }
  throw new Error(`the Release workflow of ${tag} did not finish in ${minutes} minutes`);
}

const rows = [];
let failure = null;
console.log(`Provenance release, train ${t.version}${Object.keys(t.versions ?? {}).length ? ` (${Object.entries(t.versions).map(([r, v]) => `${r} ${v}`).join(', ')})` : ''}: ${order.length} packages${pushTags ? '' : ', check only (--push pushes the tags)'}\n`);
for (const repo of order) {
  const name = packages[repo].name;
  const version = versionOf(t, repo);
  const tag = `v${version}`;
  const row = { repo, name, version, result: '' };
  rows.push(row);
  try {
    if (isLive(name, version)) {
      row.result = attestation(name, version) ? 'live, provenance' : 'live, NO provenance';
      console.log(`  [${repo}] ${name}@${version} is live already: ${row.result}`);
      continue;
    }
    const dir = join(reposDir, repo);
    // a tag goes only to the package's own repository: never the kernel, never another checkout
    // exactly github.com/<owner>/<repo>, over https or ssh (git@github.com or a github-as-* ssh host alias)
    const origin = git(dir, 'remote', 'get-url', 'origin');
    const m = /^(?:https:\/\/github\.com\/|git@github(?:\.com|-as-[A-Za-z0-9]+):)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(origin);
    if (!m || m[1] !== OWNER || m[2] !== repo) throw new Error(`origin of ${dir} is ${origin}, not github.com/${OWNER}/${repo}: refused`);
    if (repo === 'exponential' || !(repo.startsWith('exponentialcms-') || repo === 'create-exponentialcms')) throw new Error(`${repo} is not an @exponentialcms package repository: refused`);
    git(dir, 'fetch', '--quiet', '--tags', 'origin');
    if (git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') !== 'main') throw new Error('the clone is not on main');
    const sha = git(dir, 'rev-parse', 'HEAD');
    if (sha !== git(dir, 'rev-parse', 'origin/main')) throw new Error('the clone is not at origin/main (pull or push first)');
    const pkg = JSON.parse(git(dir, 'show', 'HEAD:package.json'));
    if (pkg.version !== version) throw new Error(`package.json on main is ${pkg.version}, not ${version}`);
    const lock = JSON.parse(git(dir, 'show', 'HEAD:package-lock.json'));
    if (lock.version !== version || lock.packages?.['']?.version !== version) throw new Error(`package-lock.json on main is not at ${version}`);
    const changelog = run('git', ['-C', dir, 'show', 'HEAD:CHANGELOG.md']).out;
    if (!new RegExp(`^## \\[?${version.replace(/\./g, '\\.')}\\]?`, 'm').test(changelog)) throw new Error(`CHANGELOG.md on main has no ${version} section`);
    // the provenance workflow: hosted runner, id-token: write, npm publish --provenance with the staged fallback
    // (the template's later revisions, e.g. a longer registry wait, keep these)
    const wf = run('git', ['-C', dir, 'show', 'HEAD:.github/workflows/release.yml']).out;
    for (const must of ['runs-on: ubuntu-latest', 'id-token: write', 'npm publish --provenance --access public', 'npm stage publish --provenance --access public']) {
      if (!wf.includes(must)) throw new Error(`.github/workflows/release.yml on main lacks "${must}" (copy templates/release.yml)`);
    }
    if (wf !== template.trim()) console.log(`  [${repo}] note: release.yml differs from the current templates/release.yml`);
    for (const d of internalDeps(pkg, { dev: false })) {
      if (!run('npm', ['view', `${d.name}@${d.spec}`, 'version']).out) throw new Error(`${d.section} ${d.name}@${d.spec} resolves to nothing on npm`);
    }
    const remote = run('git', ['-C', dir, 'ls-remote', '--tags', 'origin', `refs/tags/${tag}^{}`]).out.split(/\s+/)[0] || '';
    if (remote && remote !== sha) throw new Error(`${tag} exists already on ${remote.slice(0, 10)}, not on main (${sha.slice(0, 10)}): this package goes on with the next version`);
    if (!remote && ciCheck) {
      const ci = ciState(repo, sha);
      if (ci !== 'success') throw new Error(`CI on ${sha.slice(0, 10)}: ${ci}`);
    }
    if (!pushTags) {
      row.result = `${remote ? `ready (${tag} exists on main)` : 'ready'}: would tag ${tag} on ${sha} in ${origin}`;
      console.log(`  [${repo}] ${name}@${version} ${row.result}`);
      continue;
    }
    if (!remote) {
      if (!run('git', ['-C', dir, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`]).ok) git(dir, 'tag', '-a', tag, '-m', `${name} ${version}`, sha);
      else if (git(dir, 'rev-parse', `${tag}^{}`) !== sha) throw new Error(`a local tag ${tag} is on another commit; it was never pushed, so remove it by hand and run again`);
      if (git(dir, 'rev-parse', `${tag}^{}`) !== sha) throw new Error(`the local ${tag} is not on ${sha}: refused`);
      push(dir, tag);
      console.log(`  [${repo}] pushed ${tag} (${sha.slice(0, 10)})`);
    }
    let rel = await waitForRelease(repo, tag);
    // Sigstore's transparency log answers 500 at times (TLOG_CREATE_ENTRY_ERROR): npm then publishes nothing, so the
    // failed job runs again on the same tag, up to six times, 5 minutes apart; the version on the registry is never touched
    for (let attempt = 1; attempt <= 6 && rel.conclusion !== 'success' && !isLive(name, version); attempt++) {
      const log = run('gh', ['run', 'view', String(rel.databaseId), '-R', `${OWNER}/${repo}`, '--log-failed']).out;
      if (!/TLOG_CREATE_ENTRY_ERROR|unexpected result from transparency log/.test(log)) break;
      console.log(`  [${repo}] the transparency log failed (Sigstore 500); the failed job runs again in 5 minutes (${attempt}/6)`);
      await sleep(300_000);
      sh('gh', ['run', 'rerun', String(rel.databaseId), '--failed', '-R', `${OWNER}/${repo}`]);
      await sleep(30_000);
      rel = await waitForRelease(repo, tag);
    }
    // the publish can succeed while the workflow's own registry check gives up too early ("being processed"):
    // a version that is live with its attestation is published, whatever the run's conclusion
    for (let i = 0; rel.conclusion !== 'success' && i < 30 && !(isLive(name, version) && attestation(name, version)); i++) await sleep(20_000);
    if (rel.conclusion !== 'success' && isLive(name, version) && attestation(name, version)) {
      console.log(`  [${repo}] the Release run ${rel.databaseId} ended "${rel.conclusion}", but ${name}@${version} is live with provenance`);
    } else if (rel.conclusion !== 'success') throw new Error(`the Release workflow of ${tag} ended "${rel.conclusion}" (gh run view ${rel.databaseId} -R ${OWNER}/${repo} --log-failed)`);
    if (isLive(name, version)) {
      const att = attestation(name, version);
      if (!att) throw new Error(`${name}@${version} is live without a provenance attestation`);
      row.result = 'published, provenance';
    } else {
      row.result = 'staged with provenance, waits for approval on npmjs.com';
    }
    console.log(`  [${repo}] ${name}@${version} ${row.result}`);
  } catch (e) {
    row.result = `FAIL: ${e.message.split('\n')[0]}`;
    failure = `${repo}: ${e.message}`;
    console.log(`  [${repo}] ${row.result}`);
    break;
  }
}

console.log('\npackage | version | result');
for (const r of rows) console.log(`${r.name} | ${r.version} | ${r.result}`);
if (failure) {
  console.log(`\nFAIL ${failure}\nOnce fixed: node scripts/release-provenance.mjs --repos-dir ${reposDir}${pushTags ? ' --push' : ''} --from ${failure.split(':')[0]}`);
  process.exit(1);
}
console.log(`\nPASS ${rows.length} packages`);
