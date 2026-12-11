// The dts gate: the type declarations a package publishes, type-checked with skipLibCheck: false, the way a consumer
// with a strict tsconfig sees them. skipLibCheck: true (the default of most starters, and of the packages' own
// builds) hides errors inside .d.ts files, so a declaration TypeScript emits but cannot read back (a `this` type in an
// object type literal, TS2526) only shows up in a consumer's project that checks its libraries.
//
// Every .d.ts / .d.mts / .d.cts file of the tarball is put into one program, resolved against the package's own
// node_modules (its dependencies and devDependencies, as after npm ci). Only errors in the package's own files count:
// third-party typings are checked too (skipLibCheck: false), but their errors are reported apart and do not fail.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** The TypeScript the gate falls back to when the package has none in its node_modules. */
export const DTS_TYPESCRIPT = 'typescript@5.9.3';

/** The declaration files among the packed files (paths relative to the package). */
export function declarationFiles(files) {
  return files.filter((f) => /\.d\.(ts|mts|cts)$/.test(f) && !/(^|\/)node_modules\//.test(f));
}

/** The tsconfig of the check: the declaration files of the package in `dir`, skipLibCheck false, no emit. */
export function dtsTsconfig(dir, files, { withNodeTypes = existsSync(join(dir, 'node_modules', '@types', 'node')) } = {}) {
  return {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2023', 'DOM', 'DOM.Iterable'],
      strict: true,
      skipLibCheck: false,
      noEmit: true,
      jsx: 'preserve',
      typeRoots: [join(dir, 'node_modules', '@types')],
      types: withNodeTypes ? ['node'] : [],
    },
    files: declarationFiles(files).map((f) => join(dir, f)),
  };
}

/**
 * Splits tsc output (--pretty false) into the errors of the package's own files and the rest. A line is the package's
 * own when its file is inside `dir` but not in a node_modules folder. tsc prints paths relative to its working
 * directory `cwd`.
 */
export function splitDtsErrors(output, dir, cwd = process.cwd()) {
  const own = [];
  const other = [];
  const root = resolve(dir);
  for (const line of output.split('\n')) {
    const m = /^(.+?)\(\d+,\d+\): error TS\d+/.exec(line);
    if (!m) continue;
    const file = isAbsolute(m[1]) ? m[1] : resolve(cwd, m[1]);
    const rel = relative(root, file);
    const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    if (inside && !rel.split(sep).includes('node_modules')) own.push(`${rel}${line.slice(m[1].length)}`);
    else other.push(line);
  }
  return { own, other };
}

/**
 * Runs the check for the package in `dir` with the packed `files`. Returns { ok, checked, own, other, error }.
 * The TypeScript of the package's node_modules is used, else DTS_TYPESCRIPT through npx.
 */
export function checkDeclarations(dir, files) {
  const decl = declarationFiles(files);
  if (decl.length === 0) return { ok: true, checked: 0, own: [], other: [] };
  const work = mkdtempSync(join(tmpdir(), 'exp-dts-'));
  const config = join(work, 'tsconfig.json');
  writeFileSync(config, JSON.stringify(dtsTsconfig(dir, files), null, 2));
  const local = join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
  const run = existsSync(local)
    ? spawnSync(process.execPath, [local, '-p', config, '--pretty', 'false'], { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    : spawnSync('npx', ['-y', '-p', DTS_TYPESCRIPT, 'tsc', '-p', config, '--pretty', 'false'], { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const { own, other } = splitDtsErrors(output, dir, work);
  if (run.status !== 0 && own.length === 0 && other.length === 0) {
    return { ok: false, checked: decl.length, own, other, error: output.trim().split('\n').slice(-5).join(' | ') || `tsc exit ${run.status}` };
  }
  return { ok: own.length === 0, checked: decl.length, own, other };
}
