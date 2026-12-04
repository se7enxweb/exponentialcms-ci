#!/usr/bin/env node
// Collects the results of the sync check (results/*.json: { kind, repo, ok, detail }) and the pin lag (plan/pins.md)
// into report.md. With GITHUB_OUTPUT set it writes drift=true|false: true when any check failed or did not report.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const plan = JSON.parse(readFileSync('plan/plan.json', 'utf8'));
const results = existsSync('results')
  ? readdirSync('results').filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(`results/${f}`, 'utf8')))
  : [];
const expected = [
  ...plan.providers.map((repo) => ({ kind: 'pack', repo })),
  ...plan.dependents.map((d) => ({ kind: 'typecheck', repo: d.repo })),
  { kind: 'schema', repo: 'exponentialcms-api' },
  { kind: 'schema', repo: 'exponentialcms-codegen' },
];
const rows = expected.map((e) => results.find((r) => r.kind === e.kind && r.repo === e.repo) ?? { ...e, ok: false, detail: 'no result (the job did not finish)' });
const failed = rows.filter((r) => !r.ok);
const what = {
  pack: 'packed from main',
  typecheck: 'type-checked against the other packages from main',
  schema: 'checked against the current generated schema',
};

const out = [];
out.push(failed.length === 0
  ? 'Every package installs from main together with the others, type-checks against them and matches the current generated schema.'
  : `${failed.length} of ${rows.length} checks failed: the packages on main drift from each other.`);
out.push('');
out.push('| Package | Check | Result |', '|---|---|---|');
for (const r of rows) out.push(`| ${r.repo} | ${what[r.kind]} | ${r.ok ? 'ok' : `**failed**: ${String(r.detail).replace(/\|/g, '\\|').replace(/\n/g, ' ')}`} |`);
out.push('', '### Internal pins', '', readFileSync('plan/pins.md', 'utf8').trim());
if (process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID) {
  out.push('', `Run: ${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`);
}
writeFileSync('report.md', out.join('\n') + '\n');
console.log(out.join('\n'));
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `drift=${failed.length > 0}\n`);
