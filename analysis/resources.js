import { join } from 'node:path';
import { options, fail, loadRuns, writeCsv, median, minOf, maxOf, accessToken, timeSeries, sortConditions, PHASES, VMS } from './lib.js';

const o = options({
  data: { type: 'string' },
  out: { type: 'string', default: 'analysis/output' },
  project: { type: 'string', default: process.env.GOOGLE_CLOUD_PROJECT || 'thesis-517217' },
  'sql-instance': { type: 'string', default: 'umkm-db-202612160835' },
  service: { type: 'string', default: 'backend' },
  region: { type: 'string', default: 'asia-southeast1' },
});
if (!o.data) fail('--data wajib diisi: folder data hasil ekstrak arsip (berisi runs/)');

const runs = (await loadRuns(o.data)).filter((r) => PHASES.includes(r.phase) && r.result.status === 'VALID');
const token = accessToken();
const sqlFilter = `resource.type="cloudsql_database" AND resource.labels.database_id="${o.project}:${o['sql-instance']}"`;
const runFilter = `resource.type="cloud_run_revision" AND resource.labels.service_name="${o.service}" AND resource.labels.location="${o.region}"`;
const values = (pts) => pts.map((p) => p.value);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

async function query(r, filter, aligner, reducer) {
  return values(await timeSeries({ project: o.project, token, filter, start: r.meta.window_start, end: r.meta.window_end, aligner, reducer }));
}

const rows = [];
let i = 0;
for (const r of runs) {
  i += 1;
  process.stderr.write(`\r${i}/${runs.length} ${r.run_id}`.padEnd(80));
  const sqlCpu = await query(r, `metric.type="cloudsql.googleapis.com/database/cpu/utilization" AND ${sqlFilter}`, 'ALIGN_MEAN', null);
  const sqlConn = await query(r, `metric.type="cloudsql.googleapis.com/database/postgresql/num_backends" AND ${sqlFilter}`, 'ALIGN_MAX', 'REDUCE_SUM');
  const row = {
    run_id: r.run_id,
    phase: r.phase,
    block: r.block,
    deployment: r.deployment,
    workload: r.workload,
    pattern: r.pattern,
    rps: r.rps,
    verdict: r.result.verdict,
    window_start: r.meta.window_start,
    window_end: r.meta.window_end,
    sql_cpu_mean_pct: sqlCpu.length ? mean(sqlCpu) * 100 : null,
    sql_cpu_max_pct: sqlCpu.length ? Math.max(...sqlCpu) * 100 : null,
    sql_koneksi_max: maxOf(sqlConn),
    sql_koneksi_median: median(sqlConn),
  };
  if (VMS.includes(r.deployment)) {
    const vmCpu = await query(r, `metric.type="compute.googleapis.com/instance/cpu/utilization" AND resource.type="gce_instance" AND metric.labels.instance_name="${r.deployment}"`, 'ALIGN_MEAN', null);
    row.vm_cpu_mean_pct = vmCpu.length ? mean(vmCpu) * 100 : null;
    row.vm_cpu_max_pct = vmCpu.length ? Math.max(...vmCpu) * 100 : null;
  } else if (r.deployment === 'cloudrun') {
    const inst = await query(r, `metric.type="run.googleapis.com/container/instance_count" AND ${runFilter}`, 'ALIGN_MAX', 'REDUCE_SUM');
    row.cloudrun_instance_max = maxOf(inst);
    row.cloudrun_instance_median = median(inst);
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
  const pick = (k) => rs.map((x) => x[k]);
  return {
    phase,
    deployment,
    workload,
    pattern,
    n: rs.length,
    sql_cpu_mean_median_pct: median(pick('sql_cpu_mean_pct')),
    sql_cpu_max_median_pct: median(pick('sql_cpu_max_pct')),
    sql_cpu_max_tertinggi_pct: maxOf(pick('sql_cpu_max_pct')),
    sql_koneksi_max_median: median(pick('sql_koneksi_max')),
    sql_koneksi_max_tertinggi: maxOf(pick('sql_koneksi_max')),
    vm_cpu_mean_median_pct: median(pick('vm_cpu_mean_pct')),
    vm_cpu_max_median_pct: median(pick('vm_cpu_max_pct')),
    cloudrun_instance_max_median: median(pick('cloudrun_instance_max')),
    cloudrun_instance_max_tertinggi: maxOf(pick('cloudrun_instance_max')),
    cloudrun_instance_max_terendah: minOf(pick('cloudrun_instance_max')),
  };
}));

await writeCsv(join(o.out, 'sumber-daya-per-run.csv'), rows);
await writeCsv(join(o.out, 'sumber-daya-per-kondisi.csv'), cond);

const f = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : Number(x).toFixed(d));
console.table(cond.map((c) => ({
  fase: c.phase,
  kondisi: `${c.deployment}|${c.workload}|${c.pattern}`,
  'SQL CPU rata2 (%)': f(c.sql_cpu_mean_median_pct),
  'SQL CPU maks (%)': f(c.sql_cpu_max_median_pct),
  'koneksi maks': f(c.sql_koneksi_max_median, 0),
  'VM CPU rata2 (%)': f(c.vm_cpu_mean_median_pct),
  'instance CR maks': f(c.cloudrun_instance_max_median, 0),
})));
console.log(`Tersimpan di ${o.out}: sumber-daya-per-run.csv, sumber-daya-per-kondisi.csv (nilai kondisi = median antar-run)`);
