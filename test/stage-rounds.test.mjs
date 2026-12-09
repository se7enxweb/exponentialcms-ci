// node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  changelogSection, dependencyLayers, isPendingStage, parseStageId, planRound, releaseNotes, requiredRepos, roundReport, STAGED_NOTE,
} from '../scripts/lib/stage-rounds.mjs';

// a small train with the shapes of the real one: runtime ranges, GitHub dev pins, a dev-only dependency, the scaffolder
const gh = (repo) => `github:se7enxweb/${repo}#0123456789abcdef`;
const packages = {
  'exponentialcms-client': { name: '@exponentialcms/client' },
  'exponentialcms-codegen': { name: '@exponentialcms/codegen' },
  'exponentialcms-richtext': { name: '@exponentialcms/richtext' },
  'exponentialcms-query': { name: '@exponentialcms/query', devDependencies: { '@exponentialcms/client': gh('exponentialcms-client') } },
  'exponentialcms-api': { name: '@exponentialcms/api', devDependencies: { '@exponentialcms/codegen': gh('exponentialcms-codegen') } },
  'exponentialcms-react': {
    name: '@exponentialcms/react',
    peerDependencies: { '@exponentialcms/client': '^1.0.0', '@exponentialcms/richtext': '^1.0.0' },
    devDependencies: { '@exponentialcms/client': gh('exponentialcms-client'), '@exponentialcms/richtext': gh('exponentialcms-richtext') },
  },
  'exponentialcms-mock': {
    name: '@exponentialcms/mock',
    peerDependencies: { '@exponentialcms/client': '^1.0.0' },
    devDependencies: { '@exponentialcms/query': gh('exponentialcms-query'), '@exponentialcms/codegen': gh('exponentialcms-codegen') },
  },
  'exponentialcms-commerce': {
    name: '@exponentialcms/commerce',
    dependencies: { '@exponentialcms/api': '^1.0.0', 'left-pad': '^1.0.0' },
    devDependencies: { '@exponentialcms/mock': gh('exponentialcms-mock') },
  },
  'create-exponentialcms': { name: 'create-exponentialcms' },
};

test('requiredRepos: every internal section counts, once, outside packages and itself do not', () => {
  assert.deepEqual(requiredRepos('exponentialcms-react', packages), ['exponentialcms-client', 'exponentialcms-richtext']);
  assert.deepEqual(requiredRepos('exponentialcms-commerce', packages), ['exponentialcms-api', 'exponentialcms-mock']);
  assert.deepEqual(requiredRepos('exponentialcms-client', packages), []);
  const self = { ...packages, 'exponentialcms-client': { name: '@exponentialcms/client', devDependencies: { '@exponentialcms/client': '^1.0.0' } } };
  assert.deepEqual(requiredRepos('exponentialcms-client', self), []);
});

test('requiredRepos: the scaffolder waits for every other package', () => {
  assert.equal(requiredRepos('create-exponentialcms', packages).length, Object.keys(packages).length - 1);
  assert.ok(!requiredRepos('create-exponentialcms', packages).includes('create-exponentialcms'));
});

test('dependencyLayers: each layer needs only the layers before it; the scaffolder is alone at the end', () => {
  const layers = dependencyLayers(packages);
  assert.deepEqual(layers, [
    ['exponentialcms-client', 'exponentialcms-codegen', 'exponentialcms-richtext'],
    ['exponentialcms-api', 'exponentialcms-query', 'exponentialcms-react'],
    ['exponentialcms-mock'],
    ['exponentialcms-commerce'],
    ['create-exponentialcms'],
  ]);
  const seen = new Set();
  for (const layer of layers) {
    for (const repo of layer) assert.ok(requiredRepos(repo, packages).every((r) => seen.has(r)), repo);
    layer.forEach((r) => seen.add(r));
  }
});

test('dependencyLayers: a cycle is refused', () => {
  const cyclic = {
    'exponentialcms-a': { name: '@exponentialcms/a', dependencies: { '@exponentialcms/b': '^1.0.0' } },
    'exponentialcms-b': { name: '@exponentialcms/b', dependencies: { '@exponentialcms/a': '^1.0.0' } },
  };
  assert.throws(() => dependencyLayers(cyclic), /dependency cycle/);
});

test('planRound: nothing live yet -> round 1 is layer 0, everything else is deferred with what it waits for', () => {
  const plan = planRound(packages);
  assert.deepEqual(plan.ready, dependencyLayers(packages)[0]);
  assert.deepEqual(plan.live, []);
  assert.deepEqual(plan.staged, []);
  assert.deepEqual(plan.deferred.find((d) => d.repo === 'exponentialcms-mock').waitingFor, ['exponentialcms-client', 'exponentialcms-codegen', 'exponentialcms-query']);
});

test('planRound: live packages are skipped, staged ones are never staged again', () => {
  const live = new Set(['exponentialcms-client', 'exponentialcms-codegen', 'exponentialcms-richtext']);
  const staged = new Set(['exponentialcms-query']);
  const plan = planRound(packages, { live, staged });
  assert.deepEqual(plan.live, [...live].sort());
  assert.deepEqual(plan.staged, ['exponentialcms-query']);
  assert.deepEqual(plan.ready, ['exponentialcms-api', 'exponentialcms-react']);
  assert.ok(!plan.ready.includes('exponentialcms-query'), 'staged, not approved: not staged again');
  assert.deepEqual(plan.deferred.find((d) => d.repo === 'exponentialcms-mock').waitingFor, ['exponentialcms-query']);
});

test('planRound: a staged dependency that is not approved yet defers its dependents', () => {
  const live = new Set(['exponentialcms-codegen', 'exponentialcms-richtext']);
  const plan = planRound(packages, { live, staged: new Set(['exponentialcms-client']) });
  assert.deepEqual(plan.ready, ['exponentialcms-api']);
  assert.deepEqual(plan.deferred.find((d) => d.repo === 'exponentialcms-react').waitingFor, ['exponentialcms-client']);
});

test('planRound: rounds approved in full walk the layers, and the train ends with everything live', () => {
  const live = new Set();
  const rounds = [];
  for (let i = 0; i < 10; i++) {
    const plan = planRound(packages, { live });
    if (!plan.ready.length) break;
    rounds.push(plan.ready);
    plan.ready.forEach((r) => live.add(r));
  }
  assert.deepEqual(rounds, dependencyLayers(packages));
  assert.equal(live.size, Object.keys(packages).length);
  const done = planRound(packages, { live });
  assert.deepEqual([done.ready, done.staged, done.deferred], [[], [], []]);
});

test('parseStageId: the plain output, the JSON output, nothing', () => {
  assert.equal(parseStageId('npm notice ...\n+ @exponentialcms/client@1.0.2 (staged with id 9f1c-42ab)\n'), '9f1c-42ab');
  assert.equal(parseStageId('{\n  "id": "@exponentialcms/client@1.0.2",\n  "stageId": "abc123"\n}'), 'abc123');
  assert.equal(parseStageId('+ @exponentialcms/client@1.0.2 (staged)'), null);
});

test('isPendingStage: same package and version, not decided yet', () => {
  const item = { packageName: '@exponentialcms/client', version: '1.0.2', status: 'pending' };
  assert.equal(isPendingStage(item, '@exponentialcms/client', '1.0.2'), true);
  assert.equal(isPendingStage({ ...item, status: undefined }, '@exponentialcms/client', '1.0.2'), true);
  assert.equal(isPendingStage(item, '@exponentialcms/client', '1.0.3'), false);
  assert.equal(isPendingStage(item, '@exponentialcms/query', '1.0.2'), false);
  for (const status of ['approved', 'published', 'rejected']) assert.equal(isPendingStage({ ...item, status }, '@exponentialcms/client', '1.0.2'), false, status);
});

test('changelogSection and releaseNotes: the version section, then the staged-publishing note', () => {
  const changelog = '# Changelog\n\n## 1.0.2 (2026-12-09)\n\nThe first release on npm.\n\n- Added: things.\n\n## [1.0.1]\n\n- Older.\n';
  assert.equal(changelogSection(changelog, '1.0.2'), 'The first release on npm.\n\n- Added: things.');
  assert.equal(changelogSection(changelog, '1.0.1'), '- Older.');
  assert.equal(changelogSection(changelog, '1.0.20'), '');
  const notes = releaseNotes(changelog, '1.0.2', '@exponentialcms/client');
  assert.ok(notes.startsWith('Install: `npm install @exponentialcms/client@1.0.2`\n\nThe first release on npm.'));
  assert.ok(notes.includes(STAGED_NOTE));
  assert.match(STAGED_NOTE, /no provenance/);
  assert.equal(releaseNotes('# Changelog\n', '1.0.2', 'x'), `Install: \`npm install x@1.0.2\`\n\n---\n\n${STAGED_NOTE}\n`);
});

test('roundReport: package, version and stage id per line, and the approval step', () => {
  const text = roundReport(1, '1.0.2', [{ name: '@exponentialcms/client', stageId: 's1' }], { staged: [], deferred: [{ repo: 'exponentialcms-query' }] });
  assert.match(text, /^Round 1 of the staged release 1\.0\.2: 1 package\(s\) staged\n {2}@exponentialcms\/client@1\.0\.2 {2}stage s1\n/);
  assert.match(text, /Next rounds: exponentialcms-query/);
  assert.match(text, /npmjs\.com -> Staged Packages/);
});
