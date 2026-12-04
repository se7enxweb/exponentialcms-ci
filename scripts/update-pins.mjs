#!/usr/bin/env node
// Moves every internal pin of a package (an @exponentialcms/* dependency given as github:se7enxweb/<repo>#<commit>)
// to the current head of that repository's main branch. Rewrites package.json in place, keeping its formatting, and
// prints a Markdown table of what moved. With GITHUB_OUTPUT set it writes changed=true|false and branch=<name>, the
// branch name carrying a hash of the new pins (the same pins always give the same branch).
//
//   node scripts/update-pins.mjs [package-dir]            rewrite package.json
//   node scripts/update-pins.mjs [package-dir] --check    only report, exit 1 when a pin is behind main
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const check = args.includes('--check');
const dir = args.find((a) => !a.startsWith('--')) ?? '.';
const file = join(dir, 'package.json');
let text = readFileSync(file, 'utf8');
const pkg = JSON.parse(text);

const PIN = /^github:se7enxweb\/([A-Za-z0-9._-]+)#([0-9a-f]{7,40})$/;
const heads = new Map();
function mainHead(repo) {
  if (!heads.has(repo)) {
    const out = execFileSync('git', ['ls-remote', `https://github.com/se7enxweb/${repo}.git`, 'refs/heads/main'], { encoding: 'utf8' });
    const sha = out.split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`no main branch found for se7enxweb/${repo}`);
    heads.set(repo, sha);
  }
  return heads.get(repo);
}

const moved = [];
for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
  for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
    if (!name.startsWith('@exponentialcms/')) continue;
    const m = PIN.exec(spec);
    if (!m) continue;
    const head = mainHead(m[1]);
    if (head.startsWith(m[2])) continue;
    const next = `github:se7enxweb/${m[1]}#${head}`;
    moved.push({ name, section, from: m[2], to: head });
    text = text.split(JSON.stringify(spec)).join(JSON.stringify(next));
  }
}

if (moved.length === 0) {
  console.log(`${pkg.name}: every internal pin is at main`);
} else {
  console.log('| Package | Section | Pinned | main |\n|---|---|---|---|');
  for (const m of moved) console.log(`| \`${m.name}\` | ${m.section} | ${m.from.slice(0, 12)} | ${m.to.slice(0, 12)} |`);
}

if (check) process.exit(moved.length === 0 ? 0 : 1);
if (moved.length > 0) writeFileSync(file, text);

if (process.env.GITHUB_OUTPUT) {
  const hash = createHash('sha256').update(moved.map((m) => `${m.name}#${m.to}`).sort().join('\n')).digest('hex').slice(0, 10);
  appendFileSync(process.env.GITHUB_OUTPUT, `changed=${moved.length > 0}\nbranch=deps/exponentialcms-pins-${hash}\n`);
}
