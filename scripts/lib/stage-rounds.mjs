// The rounds of a staged release (release-publish.mjs --stage). With npm staged publishing a version is not
// installable until a maintainer approves it on npmjs.com, so a package can only be built against the registry once
// every internal package it depends on is live (approved): the train goes out in rounds, one dependency layer each,
// and the owner approves each round as one batch.
//
// Pure functions over package.json objects and the registry state; release-publish.mjs does the I/O.
import { internalDeps } from './train.mjs';

/** The scaffolder installs every other package into the apps it writes: it waits for all of them. */
export const LAST = 'create-exponentialcms';

/** The repositories a package needs live on npm before it can be built from the registry (every section). */
export function requiredRepos(repo, packagesByRepo) {
  if (repo === LAST) return Object.keys(packagesByRepo).filter((r) => r !== LAST).sort();
  const deps = internalDeps(packagesByRepo[repo]).map((d) => d.repo).filter((r) => r && r !== repo && packagesByRepo[r]);
  return [...new Set(deps)].sort();
}

/**
 * The dependency layers: layer 0 needs nothing, layer n needs only packages of the layers before it. With every
 * round approved in full, round n stages layer n-1. Throws on a cycle.
 */
export function dependencyLayers(packagesByRepo) {
  const depth = new Map();
  const visit = (repo, path) => {
    if (depth.has(repo)) return depth.get(repo);
    if (path.includes(repo)) throw new Error(`dependency cycle: ${[...path, repo].join(' -> ')}`);
    const reqs = requiredRepos(repo, packagesByRepo);
    const d = reqs.length ? 1 + Math.max(...reqs.map((r) => visit(r, [...path, repo]))) : 0;
    depth.set(repo, d);
    return d;
  };
  for (const repo of Object.keys(packagesByRepo).sort()) visit(repo, []);
  const layers = [];
  for (const [repo, d] of depth) (layers[d] ??= []).push(repo);
  return layers.map((l) => l.sort());
}

/**
 * What a round does with each package. `live` and `staged` are sets of repositories: live = the version is on npm
 * (approved), staged = the version is staged and waits for approval (never staged twice).
 *   live:     skipped
 *   staged:   waits for approval, not staged again
 *   ready:    every package it needs is live: built, tagged and staged in this round
 *   deferred: waits for the packages in waitingFor (not live yet) to be approved
 */
export function planRound(packagesByRepo, { live = new Set(), staged = new Set() } = {}) {
  const plan = { live: [], staged: [], ready: [], deferred: [] };
  for (const repo of Object.keys(packagesByRepo).sort()) {
    if (live.has(repo)) plan.live.push(repo);
    else if (staged.has(repo)) plan.staged.push(repo);
    else {
      const waitingFor = requiredRepos(repo, packagesByRepo).filter((r) => !live.has(r));
      if (waitingFor.length) plan.deferred.push({ repo, waitingFor });
      else plan.ready.push(repo);
    }
  }
  return plan;
}

/** The stage id from the output of npm stage publish ("+ name@1.0.2 (staged with id <id>)"), or null. */
export function parseStageId(stdout) {
  const text = String(stdout);
  const m = text.match(/\(staged with id ([^\s)]+)\)/);
  if (m) return m[1];
  const json = text.match(/"stageId"\s*:\s*"([^"]+)"/);
  return json ? json[1] : null;
}

/** An item of npm stage list --json that still waits for approval (not approved, published or rejected yet). */
export function isPendingStage(item, name, version) {
  if (item?.packageName !== name || item?.version !== version) return false;
  return !/approv|publish|reject|cancel|expire/i.test(String(item.status ?? ''));
}

/** The CHANGELOG section of a version ("## 1.0.2 (date)" up to the next "## "), without its heading. */
export function changelogSection(text, version) {
  const lines = String(text).split('\n');
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = lines.findIndex((l) => new RegExp(`^## \\[?${esc}\\]?(\\s|$)`).test(l));
  if (start < 0) return '';
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

/** The note every GitHub release of a staged first release carries. */
export const STAGED_NOTE = 'Published to npm through staged publishing: staged from the tagged commit and approved by a '
  + 'maintainer with two-factor authentication on npmjs.com. This first npm release carries no provenance attestation; '
  + 'later releases are staged by the Release workflow with provenance.';

/** The body of a package's GitHub release: the install line, its CHANGELOG section, then the staged-publishing note. */
export function releaseNotes(changelog, version, name) {
  const section = changelogSection(changelog, version);
  return `Install: \`npm install ${name}@${version}\`\n\n${section ? `${section}\n\n` : ''}---\n\n${STAGED_NOTE}\n`;
}

/** The round report as text: one line per package staged in the round, then what waits. */
export function roundReport(round, version, staged, plan) {
  const lines = [`Round ${round} of the staged release ${version}: ${staged.length} package(s) staged`];
  for (const s of staged) lines.push(`  ${s.name}@${version}  stage ${s.stageId}`);
  if (plan.staged.length) lines.push(`Staged earlier, still waiting for approval: ${plan.staged.join(', ')}`);
  if (plan.deferred.length) lines.push(`Next rounds: ${plan.deferred.map((d) => d.repo).join(', ')}`);
  lines.push('Approve on npmjs.com -> Staged Packages, then run --check-approved and --stage again.');
  return lines.join('\n') + '\n';
}
