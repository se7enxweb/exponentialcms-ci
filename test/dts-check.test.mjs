// node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDeclarations, declarationFiles, dtsTsconfig, splitDtsErrors } from '../scripts/lib/dts-check.mjs';

test('declarationFiles: .d.ts, .d.mts and .d.cts of the package, never a node_modules file', () => {
  assert.deepEqual(
    declarationFiles(['dist/esm/index.d.ts', 'dist/esm/index.js', 'dist/cjs/index.d.cts', 'dist/x.d.mts', 'README.md', 'node_modules/a/b.d.ts', 'src/a.ts']),
    ['dist/esm/index.d.ts', 'dist/cjs/index.d.cts', 'dist/x.d.mts'],
  );
});

test('dtsTsconfig: skipLibCheck false, no emit, the files of the package as absolute paths', () => {
  const c = dtsTsconfig('/p', ['dist/a.d.ts', 'dist/a.js'], { withNodeTypes: true });
  assert.equal(c.compilerOptions.skipLibCheck, false);
  assert.equal(c.compilerOptions.noEmit, true);
  assert.deepEqual(c.compilerOptions.types, ['node']);
  assert.deepEqual(c.files, ['/p/dist/a.d.ts']);
  assert.deepEqual(dtsTsconfig('/p', ['dist/a.d.ts'], { withNodeTypes: false }).compilerOptions.types, []);
});

test('splitDtsErrors: the package\'s own errors apart from third-party typings', () => {
  const out = [
    '../p/dist/esm/server.d.ts(385,12): error TS2526: A \'this\' type is available only in a non-static member of a class or interface.',
    '../p/node_modules/foo/index.d.ts(1,1): error TS2304: Cannot find name \'X\'.',
    '/elsewhere/lib.d.ts(2,2): error TS2304: Cannot find name \'Y\'.',
    'some other line',
  ].join('\n');
  const { own, other } = splitDtsErrors(out, '/w/p', '/w/work');
  assert.equal(own.length, 1);
  assert.match(own[0], /^dist\/esm\/server\.d\.ts\(385,12\): error TS2526/);
  assert.equal(other.length, 2);
});

// the real check, when a TypeScript is at hand (EXP_DTS_TSC_DIR: a directory with node_modules/typescript)
const tsDir = process.env.EXP_DTS_TSC_DIR;
const hasTs = tsDir !== undefined && spawnSync(process.execPath, [join(tsDir, 'node_modules', 'typescript', 'bin', 'tsc'), '-v']).status === 0;

test('checkDeclarations: a `this` type in an object type literal fails (TS2526), the interface form passes', { skip: hasTs ? false : 'EXP_DTS_TSC_DIR not set' }, () => {
  const make = (body) => {
    const dir = mkdtempSync(join(tmpdir(), 'exp-dts-test-'));
    mkdirSync(join(dir, 'dist'));
    mkdirSync(join(dir, 'node_modules'));
    spawnSync('ln', ['-s', join(tsDir, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript')]);
    writeFileSync(join(dir, 'package.json'), '{ "name": "p", "type": "module" }');
    writeFileSync(join(dir, 'dist', 'index.d.ts'), body);
    return dir;
  };
  const bad = make('export declare class M {\n  readonly faults: {\n    fail: () => this;\n  };\n}\n');
  const r1 = checkDeclarations(bad, ['dist/index.d.ts']);
  assert.equal(r1.ok, false);
  assert.match(r1.own.join('\n'), /TS2526/);
  const good = make('export interface Faults<Self> {\n  fail(): Self;\n}\nexport declare class M {\n  readonly faults: Faults<this>;\n}\n');
  const r2 = checkDeclarations(good, ['dist/index.d.ts']);
  assert.deepEqual(r2.own, []);
  assert.equal(r2.ok, true);
  assert.equal(r2.checked, 1);
});
