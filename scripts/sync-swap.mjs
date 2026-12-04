#!/usr/bin/env node
// Replaces every installed copy of the package's internal dependencies (@exponentialcms/*) in its node_modules with
// the package packed from that dependency's main branch, without resolving anything again: the rest of the tree stays
// exactly what the package's own lockfile installed.
//
//   node sync-swap.mjs <package-dir> <dir-with-the-packed-tarballs>
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [dir, packs] = process.argv.slice(2).map((p) => resolve(p));
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const names = new Set();
for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
  for (const name of Object.keys(pkg[section] ?? {})) if (name.startsWith('@exponentialcms/')) names.add(name);
}
const tarballs = readdirSync(packs).filter((f) => f.endsWith('.tgz'));

function copies(name) {
  const found = [];
  const walk = (modules) => {
    if (!existsSync(modules)) return;
    const target = join(modules, name);
    if (existsSync(target)) found.push(target);
    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.bin') continue;
      const scoped = entry.name.startsWith('@')
        ? readdirSync(join(modules, entry.name), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(modules, entry.name, e.name))
        : [join(modules, entry.name)];
      for (const p of scoped) walk(join(p, 'node_modules'));
    }
  };
  walk(join(dir, 'node_modules'));
  return found.length > 0 ? found : [join(dir, 'node_modules', name)];
}

let failed = false;
for (const name of [...names].sort()) {
  const short = name.slice('@exponentialcms/'.length);
  const tarball = tarballs.find((f) => new RegExp(`^exponentialcms-${short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d`).test(f));
  if (!tarball) {
    console.error(`::error::no pack of ${name} from main`);
    failed = true;
    continue;
  }
  for (const target of copies(name)) {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    execFileSync('tar', ['xzf', join(packs, tarball), '--strip-components=1', '-C', target]);
    console.log(`${name}: ${target.slice(dir.length + 1)} <- ${tarball} (main)`);
  }
}
process.exit(failed ? 1 : 0);
