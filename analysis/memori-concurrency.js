import { join } from 'node:path';
import { options, fail, loadRuns, writeCsv, median, maxOf, accessToken, timeSeries, sortConditions, VMS } from './lib.js';

const o = options({
  data: { type: 'string' },
  out: { type: 'string', default: 'analysis/output' },
  project: { type: 'string', default: process.env.GOOGLE_CLOUD_PROJECT || 'thesis-517217' },
  'sql-instance': { type: 'string', default: 'umkm-db-202612160835' },
  service: { type: 'string', default: 'backend' },
  region: { type: 'string', default: 'asia-southeast1' },
  limit: { type: 'string', default: '0' },
});
if (!o.data) fail('--data wajib diisi: folder data hasil ekstrak arsip (berisi runs/)');

let runs = (await loadRuns(o.data)).filter((r) => ['steady', 'dynamic-medium'].includes(r.phase) && r.result.status === 'VALID');
const limit = Number(o.limit);
if (limit > 0) {
  const pick = [];
  for (const d of [...VMS, 'cloudrun']) pick.push(...runs.filter((r) => r.deployment === d).slice(0, limit));
  runs = pick;
}
const token = accessToken();
const sqlFilter = `resource.type="cloudsql_database" AND resource.labels.database_id="${o.project}:${o['sql-instance']}"`;
const runFilter = `resource.type="cloud_run_revision" AND resource.labels.service_name="${o.service}" AND resource.labels.location="${o.region}"`;
const vals = (pts) => pts.map((p) => p.value).filter((v) => Number.isFinite(v));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (x) => (x === null ? null : x * 100);

async function q(r, filter, aligner, reducer) {
  try {
    return vals(await timeSeries({ project: o.project, token, filter, start: r.meta.window_start, end: r.meta.window_end, aligner, reducer }));
  } catch (e) {
    process.stderr.write(`\n${r.run_id}: ${e.message}\n`);
    return [];
  }
}

const rows = [];
let i = 0;
for (const r of runs) {
  i += 1;
  process.stderr.write(`\r${i}/${runs.length} ${r.run_id}`.padEnd(80));
  const sqlMem = await q(r, `metric.type="cloudsql.googleapis.com/database/memory/utilization" AND ${sqlFilter}`, 'ALIGN_MEAN', null);
  const row = {
    run_id: r.run_id,
    phase: r.phase,
    deployment: r.deployment,
    workload: r.workload,
    pattern: r.pattern,
    sql_mem_mean_pct: pct(mean(sqlMem)),
    sql_mem_max_pct: sqlMem.length ? pct(Math.max(...sqlMem)) : null,
    vm_mem_mean_pct: null,
    vm_mem_max_pct: null,
    cloudrun_concurrency_p99_max: null,
    cloudrun_concurrency_p50_mean: null,
    cloudrun_mem_p99_max_pct: null,
  };
  if (VMS.includes(r.deployment)) {
    const vmMem = await q(r, `metric.type="agent.googleapis.com/memory/percent_used" AND metric.labels.state="used" AND resource.type="gce_instance" AND metadata.system_labels.name="${r.deployment}"`, 'ALIGN_MEAN', null);
    row.vm_mem_mean_pct = mean(vmMem);
    row.vm_mem_max_pct = vmMem.length ? Math.max(...vmMem) : null;
  } else if (r.deployment === 'cloudrun') {
    const c99 = await q(r, `metric.type="run.googleapis.com/container/max_request_concurrencies" AND ${runFilter}`, 'ALIGN_PERCENTILE_99', 'REDUCE_MAX');
    const c50 = await q(r, `metric.type="run.googleapis.com/container/max_request_concurrencies" AND ${runFilter}`, 'ALIGN_PERCENTILE_50', 'REDUCE_MEAN');
    const m99 = await q(r, `metric.type="run.googleapis.com/container/memory/utilizations" AND ${runFilter}`, 'ALIGN_PERCENTILE_99', 'REDUCE_MAX');
    row.cloudrun_concurrency_p99_max = maxOf(c99);
    row.cloudrun_concurrency_p50_mean = mean(c50);
    row.cloudrun_mem_p99_max_pct = m99.length ? pct(Math.max(...m99)) : null;
  }
  rows.push(row);
}
process.stderr.write('\n');

const groups = new Map();
for (const row of rows) {
  const key = `${row.phase}|${row.deployment}|${row.workload}|${row.pattern}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}
const cond = sortConditions([...groups.entries()].map(([key, rs]) => {
  const [phase, deployment, workload, pattern] = key.split('|');
  const pick = (k) => rs.map((x) => x[k]).filter((v) => v !== null);
  return {
    phase,
    deployment,
    workload,
    pattern,
    n: rs.length,
    sql_mem_mean_median_pct: median(pick('sql_mem_mean_pct')),
    sql_mem_max_median_pct: median(pick('sql_mem_max_pct')),
    vm_mem_mean_median_pct: median(pick('vm_mem_mean_pct')),
    vm_mem_max_median_pct: median(pick('vm_mem_max_pct')),
    cloudrun_concurrency_p99_max_median: median(pick('cloudrun_concurrency_p99_max')),
    cloudrun_concurrency_p50_mean_median: median(pick('cloudrun_concurrency_p50_mean')),
    cloudrun_mem_p99_max_median_pct: median(pick('cloudrun_mem_p99_max_pct')),
  };
}));

const suffix = limit > 0 ? '-cek' : '';
await writeCsv(join(o.out, `memori-concurrency-per-run${suffix}.csv`), rows);
await writeCsv(join(o.out, `memori-concurrency-per-kondisi${suffix}.csv`), cond);

const f = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : Number(x).toFixed(d));
console.table(cond.map((c) => ({
  fase: c.phase,
  kondisi: `${c.deployment}|${c.workload}|${c.pattern}`,
  'memori SQL rata2 (%)': f(c.sql_mem_mean_median_pct),
  'memori VM rata2 (%)': f(c.vm_mem_mean_median_pct),
  'concurrency CR p99': f(c.cloudrun_concurrency_p99_max_median),
  'concurrency CR p50': f(c.cloudrun_concurrency_p50_mean_median),
  'memori CR p99 (%)': f(c.cloudrun_mem_p99_max_median_pct),
})));
console.log(`Tersimpan di ${o.out}: memori-concurrency-per-run${suffix}.csv, memori-concurrency-per-kondisi${suffix}.csv`);
