// node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyReleaseEdits, releaseCommitBody, unpublishedNotes } from '../scripts/lib/release-edits.mjs';
import { train } from '../scripts/lib/train.mjs';

const t = { version: '1.0.2', unpublishedTags: { 'v1.0.1': 'Tag v1.0.1 never reached npm ($1 stays literal).' } };

function checkout() {
  const dir = mkdtempSync(join(tmpdir(), 'release-edits-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: '@exponentialcms/query',
    version: '1.0.1',
    dependencies: { '@exponentialcms/client': '^1.0.0', other: '^2.0.0' },
    peerDependencies: { '@exponentialcms/datatypes': '^1.0.0' },
    devDependencies: { '@exponentialcms/mock': 'github:se7enxweb/exponentialcms-mock#abc', '@exponentialcms/api': '^1.0.0', typescript: '^5.0.0' },
  }, null, 2));
  writeFileSync(join(dir, 'README.md'), '# Query\n\n## Install\n\n> Not on npm yet: until the first release, install from GitHub with\n> `npm install github:se7enxweb/exponentialcms-query`.\n\n```sh\nnpm install @exponentialcms/query\n```\n');
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\nThe first release on npm.\n\n- Added: things.\n\n## 0.9.0\n\n- Older.\n');
  return dir;
}
const read = (dir, f) => readFileSync(join(dir, f), 'utf8');

test('package.json: the train version, internal runtime ranges and GitHub dev pins at ^<train>', () => {
  const dir = checkout();
  const pkg = applyReleaseEdits(dir, t, { tags: [], date: '2026-12-09' });
  assert.equal(pkg.version, '1.0.2');
  assert.equal(pkg.dependencies['@exponentialcms/client'], '^1.0.2');
  assert.equal(pkg.dependencies.other, '^2.0.0');
  assert.equal(pkg.peerDependencies['@exponentialcms/datatypes'], '^1.0.2');
  assert.equal(pkg.devDependencies['@exponentialcms/mock'], '^1.0.2');
  assert.equal(pkg.devDependencies['@exponentialcms/api'], '^1.0.0', 'a registry dev range is left alone');
  assert.deepEqual(JSON.parse(read(dir, 'package.json')), pkg);
});

test('README: the "Not on npm yet" paragraph goes, the rest stays', () => {
  const dir = checkout();
  applyReleaseEdits(dir, t, { tags: [], date: '2026-12-09' });
  assert.equal(read(dir, 'README.md'), '# Query\n\n## Install\n\n```sh\nnpm install @exponentialcms/query\n```\n');
});

test('CHANGELOG: Unreleased becomes the train section; no note without the tag', () => {
  const dir = checkout();
  applyReleaseEdits(dir, t, { tags: ['v1.0.0'], date: '2026-12-09' });
  assert.match(read(dir, 'CHANGELOG.md'), /^# Changelog\n\n## 1\.0\.2 \(2026-12-09\)\n\nThe first release on npm\.\n/);
  assert.doesNotMatch(read(dir, 'CHANGELOG.md'), /never reached npm/);
});

test('CHANGELOG: the note of an unpublished tag the repository has follows the heading, "$" literal', () => {
  const dir = checkout();
  applyReleaseEdits(dir, t, { tags: ['v1.0.0', 'v1.0.1'], date: '2026-12-09' });
  assert.match(read(dir, 'CHANGELOG.md'), /^# Changelog\n\n## 1\.0\.2 \(2026-12-09\)\n\nTag v1\.0\.1 never reached npm \(\$1 stays literal\)\.\n\nThe first release on npm\.\n/);
});

test('idempotent: a second run changes nothing', () => {
  const dir = checkout();
  applyReleaseEdits(dir, t, { tags: ['v1.0.1'], date: '2026-12-09' });
  const before = ['package.json', 'README.md', 'CHANGELOG.md'].map((f) => read(dir, f));
  applyReleaseEdits(dir, t, { tags: ['v1.0.1'], date: '2026-12-10' });
  assert.deepEqual(['package.json', 'README.md', 'CHANGELOG.md'].map((f) => read(dir, f)), before);
});

test('commit body names the tags that stay on GitHub only', () => {
  assert.equal(releaseCommitBody(t, []), 'Every internal dependency is ^1.0.2 from the npm registry.');
  assert.equal(releaseCommitBody(t, ['v1.0.0']), 'Every internal dependency is ^1.0.2 from the npm registry. v1.0.0 stays a GitHub tag only.');
  assert.equal(releaseCommitBody(t, ['v1.0.1', 'v1.0.0', 'v1.0.2']), 'Every internal dependency is ^1.0.2 from the npm registry. v1.0.0, v1.0.1 stay GitHub tags only.');
});

test('release.json: the train and its notes are well formed', () => {
  const real = train();
  assert.match(real.version, /^\d+\.\d+\.\d+$/);
  for (const [tag, note] of Object.entries(real.unpublishedTags ?? {})) {
    assert.match(tag, /^v\d+\.\d+\.\d+$/);
    assert.ok(note.trim().length > 0);
  }
  assert.deepEqual(unpublishedNotes(real, ['v0.0.0']), []);
});
