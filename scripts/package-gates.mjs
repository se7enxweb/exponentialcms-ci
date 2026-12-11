#!/usr/bin/env node
// The release gates of one @exponentialcms/* package, run in its directory. Every package passes the same gates:
//
//   metadata   package.json: name, version, the license expression, engines, exports, sideEffects, repository,
//              homepage, bugs, keywords, files, publishConfig (public, provenance); no git or GitHub sources in
//              dependencies, peerDependencies or optionalDependencies (devDependencies too with --release)
//   license    LICENSE-MIT, LICENSE-LGPL-2.1-or-later and LICENSE-GPL-2.0-or-later in the root, the same texts in
//              LICENSES/ (REUSE), REUSE.toml, LICENSING.md, and the README naming the one expression
//   docs       README sections (purpose, install with npm, quick start, API reference, configuration, errors,
//              compatibility, security, license, related packages), CONTRIBUTING.md, CHANGELOG.md with this version
//   hygiene    no internal host names, private paths, secrets, stale kernel pull requests, or the old product name
//   pack       (--pack) npm pack: only the intended files, every exports/bin/types target inside the tarball
//   lint       (--pack) publint --strict and @arethetypeswrong/cli on the packed tarball
//   dts        (--pack) every .d.ts of the tarball type-checked with skipLibCheck: false (scripts/lib/dts-check.mjs):
//              a declaration TypeScript emits but cannot read back fails in a consumer's strict project
//
//   node package-gates.mjs [dir] [--pack] [--release] [--json]
//
// Exit 0 when every gate passes, 1 otherwise. --pack needs the package built (npm run build) first.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkDeclarations } from './lib/dts-check.mjs';
import { DEP_SECTIONS, HYGIENE_RULES, HYGIENE_SKIP, LICENSE, LICENSE_IDS, OWNER, SCOPE, isNonRegistrySpec, releaseRangeOk, repoOf, train, versionOf } from './lib/train.mjs';

const args = process.argv.slice(2);
const dir = resolve(args.find((a) => !a.startsWith('--')) ?? '.');
const withPack = args.includes('--pack');
const release = args.includes('--release');
const asJson = args.includes('--json');
const PUBLINT = 'publint@0.3.25';
const ATTW = '@arethetypeswrong/cli@0.18.5';

const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const repo = pkg.name === 'create-exponentialcms' ? pkg.name : `exponentialcms-${String(pkg.name).slice(SCOPE.length)}`;
const results = [];
const fail = (gate, message) => results.push({ gate, ok: false, message });
const pass = (gate, message) => results.push({ gate, ok: true, message });
const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
const isLibrary = pkg.exports !== undefined || pkg.main !== undefined;

// ---------------------------------------------------------------- metadata
{
  const g = 'metadata';
  const before = results.length;
  if (!(pkg.name === 'create-exponentialcms' || String(pkg.name).startsWith(SCOPE))) fail(g, `name "${pkg.name}" is not in ${SCOPE}`);
  if (!/^\d+\.\d+\.\d+$/.test(String(pkg.version))) fail(g, `version "${pkg.version}" is not x.y.z`);
  if (pkg.license !== LICENSE) fail(g, `license is "${pkg.license}", expected "${LICENSE}"`);
  if (!pkg.description || pkg.description.length < 20) fail(g, 'description is missing or too short');
  if (!pkg.engines?.node) fail(g, 'engines.node is missing');
  if (!isLibrary && !pkg.bin) fail(g, 'neither exports nor bin');
  if (isLibrary && pkg.exports === undefined) fail(g, 'exports is missing');
  if (isLibrary && pkg.sideEffects === undefined) fail(g, 'sideEffects is missing');
  // module everywhere; commonjs only where a framework loads a CommonJS file by name (gatsby-node.js), with ESM in exports
  if (pkg.type !== 'module' && !(pkg.type === 'commonjs' && JSON.stringify(pkg.exports ?? {}).includes('"import"'))) fail(g, `type is "${pkg.type}", expected "module"`);
  const repoUrl = `git+https://github.com/${OWNER}/${repo}.git`;
  if (pkg.repository?.url !== repoUrl || pkg.repository?.type !== 'git') fail(g, `repository is not { type: git, url: ${repoUrl} }`);
  if (pkg.homepage !== `https://github.com/${OWNER}/${repo}#readme`) fail(g, `homepage is not https://github.com/${OWNER}/${repo}#readme`);
  const bugs = typeof pkg.bugs === 'string' ? pkg.bugs : pkg.bugs?.url;
  if (bugs !== `https://github.com/${OWNER}/${repo}/issues`) fail(g, 'bugs is not the repository issues');
  if (!Array.isArray(pkg.keywords) || pkg.keywords.length < 3 || !pkg.keywords.includes('exponential')) fail(g, 'keywords: at least 3, with "exponential"');
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) fail(g, 'files is missing (an allow list keeps the tarball to what is intended)');
  if (pkg.publishConfig?.access !== 'public') fail(g, 'publishConfig.access is not "public"');
  if (pkg.publishConfig?.provenance !== true) fail(g, 'publishConfig.provenance is not true');
  if (pkg.private) fail(g, 'private is set');
  for (const section of release ? [...DEP_SECTIONS, 'devDependencies'] : DEP_SECTIONS) {
    for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
      if (isNonRegistrySpec(spec)) fail(g, `${section}: ${name} comes from "${spec}", not from the registry`);
    }
  }
  const t = train();
  for (const section of DEP_SECTIONS) {
    for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
      if (!name.startsWith(SCOPE) || isNonRegistrySpec(spec)) continue;
      const ok = release ? releaseRangeOk(t, spec, repoOf(name)) : /^\^1\.\d+\.\d+$/.test(spec);
      if (!ok) fail(g, `${section}: ${name}@${spec} is not the train's range (${release ? `^${t.rangeFloor ?? t.version} up to ^${versionOf(t, repoOf(name))}` : '^1.x.y'})`);
    }
  }
  if (release && pkg.version !== versionOf(t, repo)) fail(g, `version ${pkg.version} is not the train's ${versionOf(t, repo)}`);
  if (results.length === before) pass(g, `${pkg.name}@${pkg.version}`);
}

// ---------------------------------------------------------------- license
{
  const g = 'license';
  const before = results.length;
  for (const id of LICENSE_IDS) {
    const root = read(`LICENSE-${id}`);
    const reuse = read(`LICENSES/${id}.txt`);
    if (root === null) fail(g, `LICENSE-${id} is missing`);
    if (reuse === null) fail(g, `LICENSES/${id}.txt is missing (REUSE)`);
    if (root !== null && reuse !== null && root.trim() !== reuse.trim()) fail(g, `LICENSE-${id} and LICENSES/${id}.txt differ`);
  }
  if (read('LICENSE') !== null) fail(g, 'a plain LICENSE file stops GitHub from detecting the three licenses: the explanation belongs in LICENSING.md');
  // files only: LICENSES/ is the REUSE directory, LICENSING.md the explanation
  for (const stray of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /^licen[cs]e/i.test(e.name) && !LICENSE_IDS.some((id) => e.name === `LICENSE-${id}`)).map((e) => e.name)) {
    fail(g, `${stray}: an unexpected license file in the root`);
  }
  const licensing = read('LICENSING.md');
  if (licensing === null || !licensing.includes(LICENSE)) fail(g, `LICENSING.md is missing or does not name "${LICENSE}"`);
  const reuseToml = read('REUSE.toml');
  if (reuseToml === null || !reuseToml.includes(`SPDX-License-Identifier = "${LICENSE}"`)) fail(g, `REUSE.toml is missing or does not annotate "${LICENSE}"`);
  const readme = read('README.md') ?? '';
  if (!readme.includes(LICENSE)) fail(g, `README.md does not name "${LICENSE}"`);
  const otherOrder = /\(?GPL-2\.0-or-later OR LGPL-2\.1-or-later OR MIT\)?/;
  for (const f of ['README.md', 'LICENSING.md', 'package.json', 'REUSE.toml']) {
    if (otherOrder.test(read(f) ?? '')) fail(g, `${f} still has the old order of the expression`);
  }
  if (!(pkg.files ?? []).some((f) => /^LICEN[CS]E-\*?/.test(f))) fail(g, 'files does not ship the LICENSE-* texts');
  if (results.length === before) pass(g, LICENSE);
}

// ---------------------------------------------------------------- docs
{
  const g = 'docs';
  const before = results.length;
  const readme = read('README.md');
  if (readme === null) fail(g, 'README.md is missing');
  else {
    const headings = readme.split('\n').filter((l) => /^#{2,3} /.test(l)).map((l) => l.replace(/^#+ /, '').toLowerCase());
    const has = (re) => headings.some((h) => re.test(h));
    const sections = [
      ['install', /^install/],
      ['quick start', /quick ?start|getting started|usage|^use\b/],
      ['API reference', /api reference|^api\b|reference/],
      ['configuration', /configur|options/],
      ['errors', /error/],
      ['compatibility', /compatib|runtime/],
      ['security', /security/],
      ['license', /^licen[cs]e/],
      ['related packages', /related|see also|ecosystem|packages/],
    ];
    for (const [name, re] of sections) if (!has(re)) fail(g, `README.md has no "${name}" section (## heading)`);
    if (pkg.name !== 'create-exponentialcms' && !new RegExp(`npm (i|install) ${pkg.name.replace('/', '\\/')}`).test(readme)) fail(g, `README.md does not install with "npm i ${pkg.name}"`);
    if (pkg.name === 'create-exponentialcms' && !/npm (init|create) exponentialcms|npx create-exponentialcms/.test(readme)) fail(g, 'README.md does not show "npm create exponentialcms"');
    // true until release day; the release itself refuses it
    if (release && /not published (to npm )?yet|not on npm yet|not yet on npm/i.test(readme)) fail(g, 'README.md still says the package is not on npm');
    const paragraph = readme.split('\n## ')[0].split('\n').filter((l) => l && !l.startsWith('#') && !l.startsWith('[![') && !l.startsWith('>')).join(' ');
    if (paragraph.length < 120) fail(g, 'README.md has no purpose paragraph before its first section');
    if (!/docs\/api-reference\.md|se7enxweb\.github\.io\//.test(readme)) fail(g, 'README.md does not link the API reference (docs/api-reference.md or the GitHub Pages site)');
    if (!/github\.com\/se7enxweb\/exponential\b|exponential\.earth/.test(readme)) fail(g, 'README.md does not link the Exponential docs');
    // the compatibility table may only claim CI where CI runs it
    const ci = read('.github/workflows/ci.yml') ?? '';
    for (const [runtime, re] of [['Bun', /\|\s*Bun[^|]*\|[^\n]*\byes\b/i], ['Deno', /\|\s*Deno[^|]*\|[^\n]*\byes\b/i], ['workerd', /\|\s*(Cloudflare Workers|workerd)[^|]*\|[^\n]*\byes\b/i]]) {
      const line = readme.split('\n').find((l) => re.test(l) && /tested in ci|\bci\b/i.test(readme));
      if (line && /\byes\b/i.test(line) && !/runtimes\.yml/.test(ci)) fail(g, `README.md claims ${runtime} is tested in CI, but ci.yml does not run runtimes.yml`);
    }
  }
  if (read('CONTRIBUTING.md') === null) fail(g, 'CONTRIBUTING.md is missing');
  const changelog = read('CHANGELOG.md');
  if (changelog === null) fail(g, 'CHANGELOG.md is missing');
  else if (!new RegExp(`^## \\[?(${pkg.version.replace(/\./g, '\\.')}|Unreleased)\\]?`, 'm').test(changelog)) fail(g, `CHANGELOG.md has no section for ${pkg.version} (or Unreleased)`);
  if (release && changelog !== null && !new RegExp(`^## \\[?${pkg.version.replace(/\./g, '\\.')}\\]?`, 'm').test(changelog)) fail(g, `CHANGELOG.md has no section for the release ${pkg.version}`);
  if (isLibrary && read('docs/api-reference.md') === null) fail(g, 'docs/api-reference.md (generated from TSDoc) is missing');
  if (results.length === before) pass(g, 'README sections, CONTRIBUTING, CHANGELOG, API reference');
}

// ---------------------------------------------------------------- hygiene
{
  const g = 'hygiene';
  const before = results.length;
  let files = [];
  try {
    files = execFileSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8' }).split('\0').filter(Boolean);
  } catch {
    fail(g, 'not a git checkout');
  }
  for (const f of files) {
    if (HYGIENE_SKIP.test(f)) continue;
    const path = join(dir, f);
    if (!existsSync(path) || statSync(path).size > 2_000_000) continue;
    const text = readFileSync(path, 'utf8');
    if (text.includes('\0')) continue;
    const lines = text.split('\n');
    for (const rule of HYGIENE_RULES) {
      if (rule.skip?.test(f)) continue;
      lines.forEach((line, i) => {
        if (rule.re.test(line) && !(rule.allow && rule.allow.test(line))) fail(g, `${rule.id}: ${f}:${i + 1}: ${line.trim().slice(0, 140)}`);
      });
    }
  }
  if (results.length === before) pass(g, `${files.length} files scanned`);
}

// ---------------------------------------------------------------- pack, publint, attw
if (withPack) {
  const g = 'pack';
  const before = results.length;
  const out = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, encoding: 'utf8' });
  let files = [];
  try {
    files = JSON.parse(out.stdout.slice(out.stdout.indexOf('[')))[0].files.map((f) => f.path);
  } catch {
    fail(g, `npm pack --dry-run failed: ${out.stderr.trim().slice(0, 300)}`);
  }
  const FORBIDDEN = [
    /^test\//, /^build-[a-z]+\//, /^\.github\//, /^scripts\//, /(^|\/)node_modules\//, /(^|\/)\.env(\.|$)/, /\.tsbuildinfo$/,
    /^tsconfig[^/]*\.json$/, /^eslint\.config\./, /^\.git/, /(^|\/)\.DS_Store$/, /\.tgz$/, /^nice$/, /^coverage\//, /^examples\/.*node_modules/,
    /^contract\//, /^REUSE\.toml$/, /^LICENSES\//,
  ];
  const allowedScripts = new Set(Object.values(typeof pkg.bin === 'string' ? { x: pkg.bin } : pkg.bin ?? {}).map((p) => p.replace(/^\.\//, '')));
  for (const f of files) {
    if (allowedScripts.has(f)) continue;
    const bad = FORBIDDEN.find((re) => re.test(f));
    if (bad) fail(g, `${f} is in the tarball (${bad})`);
  }
  for (const need of ['package.json', 'README.md', 'LICENSING.md', 'CHANGELOG.md', ...LICENSE_IDS.map((id) => `LICENSE-${id}`)]) {
    if (files.length && !files.includes(need)) fail(g, `${need} is not in the tarball`);
  }
  const targets = new Set();
  const collect = (v) => {
    if (typeof v === 'string') { if (!v.includes('*')) targets.add(v.replace(/^\.\//, '')); }
    else if (v && typeof v === 'object') Object.values(v).forEach(collect);
  };
  collect(pkg.exports); collect(pkg.main); collect(pkg.module); collect(pkg.types); collect(pkg.bin);
  for (const t of targets) if (files.length && !files.includes(t)) fail(g, `${t} (exports/main/types/bin) is not in the tarball`);
  if (results.length === before) pass(g, `${files.length} files`);

  if (files.length) {
    const dts = checkDeclarations(dir, files);
    if (dts.error) fail('dts', `tsc failed: ${dts.error}`);
    else if (!dts.ok) fail('dts', `${dts.own.length} error(s) with skipLibCheck false: ${dts.own.slice(0, 5).join(' | ')}`);
    else pass('dts', dts.checked ? `${dts.checked} declaration files clean with skipLibCheck false${dts.other.length ? ` (${dts.other.length} in third-party typings, not counted)` : ''}` : 'no declaration files');
  }

  const work = mkdtempSync(join(tmpdir(), 'exp-gates-'));
  const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--pack-destination', work], { cwd: dir, encoding: 'utf8' });
  const tarball = join(work, packed.stdout.trim().split('\n').pop() ?? '');
  if (packed.status !== 0 || !existsSync(tarball)) fail('publint', 'npm pack failed');
  else {
    const pl = spawnSync('npx', ['-y', PUBLINT, 'run', tarball, '--strict', '--level', 'warning'], { encoding: 'utf8' });
    const plOut = `${pl.stdout}\n${pl.stderr}`;
    if (pl.status !== 0) fail('publint', plOut.trim().split('\n').slice(-12).join(' | '));
    else pass('publint', 'clean (strict)');
    const cjs = JSON.stringify(pkg.exports ?? {}).includes('"require"');
    const attwArgs = ['-y', ATTW, tarball, '--format', 'ascii'];
    // node10 resolution (TypeScript's moduleResolution "node", deprecated since TypeScript 6) cannot see subpath
    // exports at all, so it is not checked: CJS packages are checked for node16 (CJS and ESM) and bundler.
    attwArgs.push('--profile', cjs ? 'node16' : 'esm-only');
    if (!isLibrary) attwArgs.push('--entrypoints', '.');
    const at = spawnSync('npx', attwArgs, { encoding: 'utf8' });
    const atOut = `${at.stdout}\n${at.stderr}`;
    if (at.status !== 0) fail('attw', atOut.trim().split('\n').filter((l) => /❌|problem|error|Resolution|Masquerad|Missing|Unexpected/i.test(l)).slice(0, 10).join(' | ') || `exit ${at.status}`);
    else pass('attw', cjs ? 'clean (node16 CJS+ESM, bundler)' : 'clean (ESM only)');
  }
}

if (asJson) console.log(JSON.stringify({ repo, name: pkg.name, version: pkg.version, results }, null, 2));
else {
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.gate}: ${r.message}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `FAIL ${pkg.name}: ${failed} problem(s)` : `PASS ${pkg.name}: every gate`);
}
process.exit(results.some((r) => !r.ok) ? 1 : 0);
