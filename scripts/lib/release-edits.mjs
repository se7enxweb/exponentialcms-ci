// The release edits of one package checkout: what release-publish.mjs commits as "Updated: Version <train>", and what
// release-verify.mjs --release checks before that commit exists. One implementation, so the check and the release
// can never edit differently.
//
//   package.json   version = the train's; every internal range = ^<train> (devDependencies from GitHub too)
//   README.md      the pre-release note ("Not on npm yet ...", one paragraph) removed
//   CHANGELOG.md   "## Unreleased" -> "## <train> (<date>)", followed by the note of release.json "unpublishedTags"
//                  for every such tag this repository has (a tag that exists on GitHub but never reached npm)
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_SECTIONS, DEP_SECTIONS, SCOPE, isNonRegistrySpec } from './train.mjs';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The v* tags of the repository a checkout comes from (from the remote, so a shallow clone answers too). */
export function remoteTags(dir) {
  const out = execFileSync('git', ['ls-remote', '--tags', '--refs', 'origin', 'v*'], { cwd: dir, encoding: 'utf8' });
  return out.split('\n').map((l) => l.split('\trefs/tags/')[1]).filter(Boolean);
}

/** The notes of release.json "unpublishedTags" that concern a repository with these tags, in tag order. */
export function unpublishedNotes(train, tags) {
  const notes = train.unpublishedTags ?? {};
  return Object.keys(notes).filter((tag) => tags.includes(tag)).sort().map((tag) => notes[tag].trim());
}

/** The body of the release commit: the internal ranges, and the tags that stay on GitHub only. */
export function releaseCommitBody(train, tags) {
  const older = tags.filter((tag) => tag !== `v${train.version}`).sort();
  const stay = older.length ? ` ${older.join(', ')} ${older.length === 1 ? 'stays a GitHub tag' : 'stay GitHub tags'} only.` : '';
  return `Every internal dependency is ^${train.version} from the npm registry.${stay}`;
}

/**
 * Applies the release edits to a checkout. `tags` are the repository's v* tags (remoteTags), `date` the release date
 * (YYYY-MM-DD). Idempotent: a CHANGELOG that has the train's section already is left as it is.
 */
export function applyReleaseEdits(dir, train, { tags = [], date = new Date().toISOString().slice(0, 10) } = {}) {
  const path = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(path, 'utf8'));
  pkg.version = train.version;
  for (const section of ALL_SECTIONS) {
    for (const name of Object.keys(pkg[section] ?? {})) {
      if (!name.startsWith(SCOPE)) continue;
      if (DEP_SECTIONS.includes(section) || isNonRegistrySpec(pkg[section][name])) pkg[section][name] = `^${train.version}`;
    }
  }
  writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
  // the README's pre-release note ("Not on npm yet ...", one paragraph under ## Install) is true no more
  const readme = join(dir, 'README.md');
  if (existsSync(readme)) {
    const text = readFileSync(readme, 'utf8');
    const next = text.replace(/^(?:> )?Not on npm yet\b[^\n]*(?:\n(?!\n)[^\n]*)*\n\n?/m, '');
    if (next !== text) writeFileSync(readme, next);
  }
  const changelog = join(dir, 'CHANGELOG.md');
  if (existsSync(changelog)) {
    const text = readFileSync(changelog, 'utf8');
    if (!new RegExp(`^## \\[?${escape(train.version)}\\]?`, 'm').test(text)) {
      const notes = unpublishedNotes(train, tags);
      const heading = `## ${train.version} (${date})`;
      // a function replacement, so a "$" in a note is never read as a replacement pattern
      writeFileSync(changelog, text.replace(/^## \[?Unreleased\]?.*$/m, () => [heading, ...notes].join('\n\n')));
    }
  }
  return pkg;
}
