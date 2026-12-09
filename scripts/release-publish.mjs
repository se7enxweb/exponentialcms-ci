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
//   node scripts/release-publish.mjs [--work work-release] [--only repo,repo] [--from repo]
//   EXP_RELEASE_CONFIRM=<train version> node scripts/release-publish.mjs --release [--work <dir>]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OWNER, publishOrder, train } from './lib/train.mjs';
import { applyReleaseEdits, releaseCommitBody, remoteTags } from './lib/release-edits.mjs';

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const release = args.includes('--release');
const t = train();
const work = resolve(opt('--work') ?? (release ? 'work-release' : 'work-dry-run'));
const packs = join(work, '.packs');
const here = new URL('.', import.meta.url).pathname;

if (release && process.env.EXP_RELEASE_CONFIRM !== t.version) {
  console.error(`FAIL: a release needs EXP_RELEASE_CONFIRM=${t.version} in the environment (the train version of release.json)`);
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

// ---- the order, from main of every repository
mkdirSync(packs, { recursive: true });
const packages = {};
for (const repo of t.repos) {
  const res = await fetch(`https://raw.githubusercontent.com/${OWNER}/${repo}/main/package.json`);
  if (!res.ok) throw new Error(`${repo}: package.json answered ${res.status}`);
  packages[repo] = await res.json();
}
let order = publishOrder(packages);
if (opt('--only')) order = order.filter((r) => opt('--only').split(',').includes(r));
if (opt('--from')) order = order.slice(order.indexOf(opt('--from')));
console.log(`${release ? 'RELEASE' : 'DRY RUN'} of train ${t.version}: ${order.length} packages\n${order.join(' -> ')}\n`);

const done = [];
for (const repo of order) {
  console.log(`\n== ${repo}`);
  const dir = join(work, repo);
  try {
    if (!existsSync(dir)) sh('git', ['clone', '--quiet', `https://github.com/${OWNER}/${repo}.git`, dir], work);
    else {
      // a dry run that stopped half-way leaves its edits behind: start from main as it is
      sh('git', ['-C', dir, 'checkout', '--quiet', '--', '.'], work);
      sh('git', ['-C', dir, 'pull', '--quiet', '--ff-only'], work);
    }
    const tags = remoteTags(dir);
    const name = packages[repo].name;
    if (release) {
      const published = spawnSync('npm', ['view', `${name}@${t.version}`, 'version'], { encoding: 'utf8' });
      if (published.status === 0 && published.stdout.trim() === t.version) {
        step(repo, `${name}@${t.version} is on npm already: skipped`);
        done.push(repo);
        continue;
      }
      step(repo, 'release edits, lockfile against the registry');
      applyReleaseEdits(dir, t, { tags });
      sh('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
      sh('npm', ['ci', '--no-audit', '--no-fund'], dir, { quiet: true });
      runIf(dir, 'docs:api');
      sh('npm', ['run', 'build', '--if-present'], dir, { quiet: true });
      sh(process.execPath, [join(here, 'package-gates.mjs'), dir, '--pack', '--release'], dir);
      const files = ['package.json', 'package-lock.json', 'CHANGELOG.md', 'README.md', 'docs/api-reference.md'].filter((f) => existsSync(join(dir, f)));
      if (sh('git', ['status', '--porcelain', '--', ...files], dir, { quiet: true }).trim()) {
        sh('git', ['add', '--', ...files], dir);
        sh('git', ['commit', '--quiet', '-m', `Updated: Version ${t.version}, the first npm release`, '-m', releaseCommitBody(t, tags)], dir);
        push(dir, 'HEAD:main');
      }
      const sha = sh('git', ['rev-parse', 'HEAD'], dir, { quiet: true }).trim();
      step(repo, `main at ${sha.slice(0, 10)}, waiting for CI`);
      await waitForRun(repo, 'ci.yml', sha);
      // a tag is permanent: one that exists already is used as it is, never moved
      const remoteTag = sh('git', ['ls-remote', '--tags', 'origin', `refs/tags/v${t.version}^{}`], dir, { quiet: true }).trim().split(/\s+/)[0];
      if (remoteTag && remoteTag !== sha) throw new Error(`v${t.version} exists already on ${remoteTag.slice(0, 10)}, not on ${sha.slice(0, 10)}: the release goes on with the next version`);
      if (!remoteTag) {
        sh('git', ['tag', '-a', `v${t.version}`, '-m', `${name} ${t.version}`, sha], dir);
        push(dir, `v${t.version}`);
      }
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
