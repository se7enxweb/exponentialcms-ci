// What every @exponentialcms/* package shares: the license expression, the release train and the rules of the
// metadata. package-gates.mjs, release-verify.mjs and release-publish.mjs all read it from here, so a rule lives once.
import { readFileSync } from 'node:fs';

export const LICENSE = 'MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later';
export const LICENSE_IDS = ['MIT', 'LGPL-2.1-or-later', 'GPL-2.0-or-later'];
export const OWNER = 'se7enxweb';
export const SCOPE = '@exponentialcms/';
export const DEP_SECTIONS = ['dependencies', 'peerDependencies', 'optionalDependencies'];
export const ALL_SECTIONS = [...DEP_SECTIONS, 'devDependencies'];

/** The release train: the version every package is published at, and the repositories in it. */
export function train() {
  const release = JSON.parse(readFileSync(new URL('../../release.json', import.meta.url), 'utf8'));
  const { repos } = JSON.parse(readFileSync(new URL('../../repos.json', import.meta.url), 'utf8'));
  return { ...release, repos };
}

/** The version a repository is released at in this train: release.json "versions", else the train version. */
export function versionOf(t, repo) {
  return t.versions?.[repo] ?? t.version;
}

/** Compares two x.y.z versions numerically (never as strings: 1.0.10 comes after 1.0.9). */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/**
 * Whether an internal range fits the train in a release: ^x.y.z from the registry, at least release.json "rangeFloor"
 * (the first version on npm; the train version when there is none) and at most the version the dependency is released
 * at, so the range already resolves to a published version when the dependent is built.
 */
export function releaseRangeOk(t, spec, depRepo) {
  const m = /^\^(\d+\.\d+\.\d+)$/.exec(String(spec));
  if (!m) return false;
  const floor = t.rangeFloor ?? t.version;
  return compareVersions(m[1], floor) >= 0 && compareVersions(m[1], versionOf(t, depRepo)) <= 0;
}

/** The repository of a package name: @exponentialcms/client -> exponentialcms-client. */
export function repoOf(name) {
  if (name === 'create-exponentialcms') return name;
  return name.startsWith(SCOPE) ? `exponentialcms-${name.slice(SCOPE.length)}` : null;
}

/** A specifier that does not come from the registry (a git, GitHub, file, link or URL source). */
export function isNonRegistrySpec(spec) {
  return /^(github:|git\+|git:|git@|https?:|file:|link:|workspace:|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(#.*)?$)/.test(String(spec));
}

/** The internal dependencies of a package (runtime sections, and devDependencies when asked). */
export function internalDeps(pkg, { dev = true } = {}) {
  const out = [];
  for (const section of dev ? ALL_SECTIONS : DEP_SECTIONS) {
    for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
      if (name.startsWith(SCOPE)) out.push({ section, name, spec, repo: repoOf(name) });
    }
  }
  return out;
}

/**
 * The publish order: every package after the packages it depends on (runtime and development dependencies both,
 * because a package is built and tested against them), create-exponentialcms last. Throws on a cycle.
 */
export function publishOrder(packagesByRepo) {
  const order = [];
  const state = new Map();
  const visit = (repo, path) => {
    if (state.get(repo) === 'done') return;
    if (state.get(repo) === 'busy') throw new Error(`dependency cycle: ${[...path, repo].join(' -> ')}`);
    state.set(repo, 'busy');
    const pkg = packagesByRepo[repo];
    const deps = [...new Set(internalDeps(pkg).map((d) => d.repo).filter((r) => r && r !== repo && packagesByRepo[r]))].sort();
    for (const dep of deps) visit(dep, [...path, repo]);
    state.set(repo, 'done');
    order.push(repo);
  };
  for (const repo of Object.keys(packagesByRepo).sort()) visit(repo, []);
  // the scaffolder installs the other packages into the apps it writes: it goes out after all of them
  return [...order.filter((r) => r !== 'create-exponentialcms'), ...order.filter((r) => r === 'create-exponentialcms')];
}

/** Text that must never be published: private hosts and paths, secrets, references to unmerged kernel work. */
export const HYGIENE_RULES = [
  { id: 'internal-host', re: /\balpha\.se7enx\.com\b|\b[a-z0-9-]+\.alpha\.se7enx\.com\b|\b(?:cluster|cloud|web|db|nas)\.my\.se7enx\.com\b/i },
  { id: 'private-path', re: /\/var\/www\/vhosts\/|\/web\/vh\/|\/opt\/sevenx\b|\/root\/\.|\bai\/bin\// },
  { id: 'secret', re: /\bexpk_[A-Za-z0-9_]{24,}|\bnpm_[A-Za-z0-9]{36}\b|\bgh[pousr]_[A-Za-z0-9]{36,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b/, allow: /expk_[A-Za-z_]*(0123456789|test|example|fixture|fake|dummy|unknown|schema)|BEGIN [A-Z ]*PRIVATE KEY-----\\n\.\.\./i },
  { id: 'stale-kernel-pr', re: /se7enxweb\/exponential#\d+|\bkernel PRs?\b[^.\n]{0,40}#\d+|\bKernel-PRs?\b|\bPR #\d+\b|\bPENDING #\d+|\bunmerged\b|\brequires? (?:an? )?unmerged\b/i, skip: /(^|\/)CHANGELOG\.md$/ },
  { id: 'old-product-name', re: /\beZ ?Publish\b/i, allow: /(started as|formerly|previously|originally|history|historic|heritage|successor|was called|known as|the line that)/i },
];

/** Files the hygiene scan leaves out: license texts, lockfiles and binary files. */
export const HYGIENE_SKIP = /(^|\/)(LICENSE-[^/]*|LICENSES\/.*|package-lock\.json|.*\.(png|jpe?g|gif|webp|ico|woff2?|tgz))$/;
