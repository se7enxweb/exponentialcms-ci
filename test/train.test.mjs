import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, releaseRangeOk, versionOf } from '../scripts/lib/train.mjs';

const t = { version: '1.0.3', rangeFloor: '1.0.2', versions: { 'exponentialcms-api': '1.0.4' } };

test('versionOf: release.json "versions" first, else the train version', () => {
  assert.equal(versionOf(t, 'exponentialcms-api'), '1.0.4');
  assert.equal(versionOf(t, 'exponentialcms-client'), '1.0.3');
  assert.equal(versionOf({ version: '1.0.2' }, 'exponentialcms-api'), '1.0.2');
});

test('compareVersions compares numerically', () => {
  assert.ok(compareVersions('1.0.10', '1.0.9') > 0);
  assert.ok(compareVersions('1.0.2', '1.0.3') < 0);
  assert.equal(compareVersions('1.0.3', '1.0.3'), 0);
});

test('releaseRangeOk: ^floor up to the dependency\'s release version, registry ranges only', () => {
  assert.ok(releaseRangeOk(t, '^1.0.2', 'exponentialcms-client'));
  assert.ok(releaseRangeOk(t, '^1.0.3', 'exponentialcms-client'));
  assert.ok(!releaseRangeOk(t, '^1.0.4', 'exponentialcms-client'));
  assert.ok(releaseRangeOk(t, '^1.0.4', 'exponentialcms-api'));
  assert.ok(!releaseRangeOk(t, '^1.0.1', 'exponentialcms-client'));
  assert.ok(!releaseRangeOk(t, '~1.0.2', 'exponentialcms-client'));
  assert.ok(!releaseRangeOk(t, 'github:se7enxweb/exponentialcms-client', 'exponentialcms-client'));
  assert.ok(releaseRangeOk({ version: '1.0.2' }, '^1.0.2', 'exponentialcms-client'));
});
