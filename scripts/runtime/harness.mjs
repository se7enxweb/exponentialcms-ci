// The runtime-neutral test harness: no Node.js API, so the same cases run in Node.js, Bun, Deno and workerd.
//
// A package's cases file (test/runtime/cases.mjs) imports the built package by a relative path and exports a list:
//
//   export default [
//     { name: 'multipart upload of a Blob', async run({ base, assert, runtime }) { ... } },
//     { name: 'reads the front page', live: true, async run({ live, assert }) { ... } },  // only with a live site
//   ];
//
// `base` is the echo server's URL (scripts/runtime/echo-server.mjs); `live` is { url, key, siteaccess } when the
// kernel smoke test runs the cases against a real Exponential site, else the live cases are skipped.

export class AssertionError extends Error {}

export const assert = {
  ok(value, message = 'expected a truthy value') {
    if (!value) throw new AssertionError(message);
  },
  equal(actual, expected, message) {
    if (!Object.is(actual, expected)) throw new AssertionError(message ?? `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  },
  deepEqual(actual, expected, message) {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new AssertionError(message ?? `expected ${b}, got ${a}`);
  },
  match(actual, re, message) {
    if (!re.test(String(actual))) throw new AssertionError(message ?? `expected ${JSON.stringify(actual)} to match ${re}`);
  },
  async rejects(fn, check, message) {
    try {
      await fn();
    } catch (error) {
      if (check && !check(error)) throw new AssertionError(message ?? `rejected with an unexpected error: ${error?.name}: ${error?.message}`);
      return error;
    }
    throw new AssertionError(message ?? 'expected a rejection');
  },
};

/** Runs every case, one after the other, each with a time limit; never throws. */
export async function runAll(cases, { base, live = null, runtime, timeoutMs = 20_000 }) {
  const results = [];
  for (const c of cases) {
    if (c.live && !live) {
      results.push({ name: c.name, status: 'skip', detail: 'no live site' });
      continue;
    }
    if (Array.isArray(c.runtimes) && !c.runtimes.includes(runtime)) {
      results.push({ name: c.name, status: 'skip', detail: `not for ${runtime}` });
      continue;
    }
    const started = Date.now();
    let timer;
    try {
      await Promise.race([
        c.run({ base, live, runtime, assert }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs); }),
      ]);
      results.push({ name: c.name, status: 'pass', ms: Date.now() - started });
    } catch (error) {
      results.push({ name: c.name, status: 'fail', ms: Date.now() - started, detail: `${error?.name ?? 'Error'}: ${error?.message ?? error}` });
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}

/** Prints the results (TAP-like) and answers the exit code: 1 when a case failed or no case ran. */
export function report(results, runtime, print = console.log) {
  print(`TAP version 13\n# runtime: ${runtime}`);
  results.forEach((r, i) => {
    const line = `${r.status === 'fail' ? 'not ok' : 'ok'} ${i + 1} - ${r.name}${r.status === 'skip' ? ` # SKIP ${r.detail}` : ''}${r.ms !== undefined ? ` (${r.ms} ms)` : ''}`;
    print(line);
    if (r.status === 'fail') print(`  # ${r.detail}`);
  });
  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  print(`# ${runtime}: ${passed} passed, ${failed} failed, ${results.length - passed - failed} skipped`);
  return failed > 0 || passed === 0 ? 1 : 0;
}
