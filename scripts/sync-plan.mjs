#!/usr/bin/env node
// Plans the cross-repo sync check from the main branch of every package in repos.json: which packages others depend
// on (they are packed from main), which packages depend on others (they are type-checked against those packs), and how
// far each internal pin lags behind main. Writes plan/plan.json and plan/pins.md; with GITHUB_OUTPUT set it also
// writes providers=<JSON array> and dependents=<JSON array> for the job matrices.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const { owner, repos } = JSON.parse(readFileSync(new URL('../repos.json', import.meta.url), 'utf8'));
const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const PIN = /^github:se7enxweb\/([A-Za-z0-9._-]+)#([0-9a-f]{7,40})$/;
// always packed: the code generator and the value types its output imports (the generated-schema check needs both)
const ALWAYS = ['exponentialcms-codegen', 'exponentialcms-datatypes'];

const repoOf = (name) => `exponentialcms-${name.slice('@exponentialcms/'.length)}`;

function head(repo) {
  const out = execFileSync('git', ['ls-remote', `https://github.com/${owner}/${repo}.git`, 'refs/heads/main'], { encoding: 'utf8' });
  return out.split(/\s+/)[0];
}

const packages = {};
for (const repo of repos) {
  const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/main/package.json`);
  if (!res.ok) throw new Error(`${repo}: package.json answered ${res.status}`);
  packages[repo] = await res.json();
}

const providers = new Set(ALWAYS);
const dependents = [];
const pins = [];
const heads = new Map();
for (const repo of repos) {
  const pkg = packages[repo];
  const deps = new Set();
  for (const section of SECTIONS) {
    for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
      if (!name.startsWith('@exponentialcms/')) continue;
      const dep = repoOf(name);
      if (!repos.includes(dep)) continue;
      deps.add(dep);
      providers.add(dep);
      const m = PIN.exec(spec);
      if (m) {
        if (!heads.has(m[1])) heads.set(m[1], head(m[1]));
        const main = heads.get(m[1]);
        pins.push({ repo, name, pinned: m[2], main, behind: !main.startsWith(m[2]) });
      }
    }
  }
  if (deps.size > 0) dependents.push({ repo, deps: [...deps].sort() });
}

mkdirSync('plan', { recursive: true });
writeFileSync('plan/plan.json', JSON.stringify({ providers: [...providers].sort(), dependents, pins }, null, 2) + '\n');
const behind = pins.filter((p) => p.behind);
const lines = behind.length === 0
  ? ['Every internal pin is at the head of main.']
  : ['| Package | Pins | Pinned | main |', '|---|---|---|---|',
    ...behind.map((p) => `| ${p.repo} | \`${p.name}\` | ${p.pinned.slice(0, 12)} | ${p.main.slice(0, 12)} |`)];
writeFileSync('plan/pins.md', lines.join('\n') + '\n');
console.log(`providers: ${[...providers].sort().join(', ')}`);
console.log(`dependents: ${dependents.map((d) => d.repo).join(', ')}`);
console.log(`pins behind main: ${behind.length} of ${pins.length}`);

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT,
    `providers=${JSON.stringify([...providers].sort())}\ndependents=${JSON.stringify(dependents.map((d) => d.repo))}\n`);
}
