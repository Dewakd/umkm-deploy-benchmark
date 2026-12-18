import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { options, fail, loadRuns, writeCsv, median, accessToken, timeSeries, shiftIso, sortConditions, VMS, D_RUN_S } from './lib.js';

const o = options({
  data: { type: 'string' },
  out: { type: 'string', default: 'analysis/output' },
  project: { type: 'string', default: process.env.GOOGLE_CLOUD_PROJECT || 'thesis-517217' },
  dataset: { type: 'string', default: 'research_logs' },
  phases: { type: 'string', default: 'dynamic-medium,dynamic' },
  workloads: { type: 'string', default: '' },
  name: { type: 'string', default: 'timeline' },
  'sql-instance': { type: 'string', default: 'umkm-db-202612160835' },
  service: { type: 'string', default: 'backend' },
  region: { type: 'string', default: 'asia-southeast1' },
});
if (!o.data) fail('--data wajib diisi: folder data hasil ekstrak arsip (berisi runs/)');

const phases = o.phases.split(',').map((s) => s.trim()).filter(Boolean);
const workloads = o.workloads.split(',').map((s) => s.trim()).filter(Boolean);
const runs = (await loadRuns(o.data)).filter((r) => phases.includes(r.phase) && r.result.status === 'VALID' && (!workloads.length || workloads.includes(r.workload)));
if (!runs.length) fail(`Tidak ada run VALID untuk fase: ${phases.join(', ')}${workloads.length ? ` dan workload: ${workloads.join(', ')}` : ''}`);
const MINUTES = D_RUN_S / 60;
const token = accessToken();

function targetRps(pattern, rps, m) {
  if (pattern === 'rampup') return rps * (0.5 + (60 * m + 30) / D_RUN_S);
  if (pattern === 'spike') return m >= 4 && m < 6 ? rps * 2 : rps * 0.75;
  return rps;
}

function bq(sql) {
  const bin = process.env.BQ_BIN || 'bq';
  const outText = execFileSync(bin, ['query', '--use_legacy_sql=false', '--format=json', '--max_rows=1000000', `--project_id=${o.project}`, sql], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
  const start = outText.indexOf('[');
  return start >= 0 ? JSON.parse(outText.slice(start)) : [];
}

const lo = shiftIso(runs.map((r) => r.meta.window_start).sort()[0], -3600);
const hi = shiftIso(runs.map((r) => r.meta.window_end).sort().at(-1), 3600);
const bqTs = (iso) => iso.replace('T', ' ').replace('Z', '+00');
const runList = (rs) => rs.map((r) => `STRUCT('${r.run_id}' AS run_id, TIMESTAMP '${bqTs(r.meta.window_start)}' AS ws, TIMESTAMP '${bqTs(r.meta.window_end)}' AS we)`).join(',\n');
const table = (t) => `\`${o.project}.${o.dataset}.${t}\``;

function appLogSql(rs, source) {
  const fields = source === 'vm'
    ? `JSON_VALUE(jsonPayload.log, '$.run_id') AS run_id, SAFE_CAST(JSON_VALUE(jsonPayload.log, '$.status') AS FLOAT64) AS status, SAFE_CAST(JSON_VALUE(jsonPayload.log, '$.dur_ms') AS FLOAT64) AS dur, JSON_VALUE(jsonPayload.log, '$.type') AS type`
    : `jsonPayload.run_id AS run_id, SAFE_CAST(jsonPayload.status AS FLOAT64) AS status, SAFE_CAST(jsonPayload.dur_ms AS FLOAT64) AS dur, jsonPayload.type AS type`;
  const tbl = source === 'vm' ? table('backend_container') : table('run_googleapis_com_stdout');
  return `WITH runs AS (SELECT * FROM UNNEST([${runList(rs)}])),
l AS (SELECT timestamp AS t, ${fields} FROM ${tbl} WHERE timestamp BETWEEN TIMESTAMP '${bqTs(lo)}' AND TIMESTAMP '${bqTs(hi)}')
SELECT run_id, DIV(TIMESTAMP_DIFF(l.t, runs.ws, SECOND), 60) AS menit, COUNT(*) AS n, COUNTIF(l.status >= 500) AS e5xx, COUNTIF(l.status >= 400 AND l.status < 500) AS e4xx,
APPROX_QUANTILES(l.dur, 100)[OFFSET(50)] AS p50, APPROX_QUANTILES(l.dur, 100)[OFFSET(95)] AS p95
FROM l JOIN runs USING (run_id)
WHERE l.type = 'req' AND l.t >= runs.ws AND l.t < runs.we
GROUP BY 1, 2`;
}

function frontendSql(rs) {
  return `WITH runs AS (SELECT * FROM UNNEST([${runList(rs)}]))
SELECT runs.run_id, DIV(TIMESTAMP_DIFF(q.timestamp, runs.ws, SECOND), 60) AS menit, COUNT(*) AS n,
COUNTIF(q.httpRequest.status >= 500) AS e5xx, COUNTIF(q.httpRequest.status >= 400 AND q.httpRequest.status < 500) AS e4xx,
APPROX_QUANTILES(q.httpRequest.latency * 1000, 100)[OFFSET(95)] AS p95
FROM ${table('run_googleapis_com_requests')} q JOIN runs ON q.timestamp >= runs.ws AND q.timestamp < runs.we
WHERE q.timestamp BETWEEN TIMESTAMP '${bqTs(lo)}' AND TIMESTAMP '${bqTs(hi)}'
GROUP BY 1, 2`;
}

const byKey = new Map();
const keyOf = (runId, m) => `${runId}|${m}`;
function put(rows, prefix) {
  for (const x of rows) {
    const m = Number(x.menit);
    if (!(m >= 0 && m < MINUTES)) continue;
    const k = keyOf(x.run_id, m);
    if (!byKey.has(k)) byKey.set(k, {});
    const t = byKey.get(k);
    t[`${prefix}_req`] = Number(x.n);
    t[`${prefix}_err5xx`] = Number(x.e5xx);
    t[`${prefix}_err4xx`] = Number(x.e4xx);
    if (x.p50 !== undefined) t[`${prefix}_p50_ms`] = Number(x.p50);
    t[`${prefix}_p95_ms`] = Number(x.p95);
  }
}

const vmRuns = runs.filter((r) => VMS.includes(r.deployment));
const crRuns = runs.filter((r) => r.deployment === 'cloudrun');
process.stderr.write('Mengambil log aplikasi dan log request dari BigQuery...\n');
if (vmRuns.length) put(bq(appLogSql(vmRuns, 'vm')), 'app');
if (crRuns.length) {
  put(bq(appLogSql(crRuns, 'cloudrun')), 'app');
  put(bq(frontendSql(crRuns)), 'frontend');
}

const sqlFilter = `resource.type="cloudsql_database" AND resource.labels.database_id="${o.project}:${o['sql-instance']}"`;
const runFilter = `resource.type="cloud_run_revision" AND resource.labels.service_name="${o.service}" AND resource.labels.location="${o.region}"`;
function perMinute(points, ws) {
  const out = new Map();
  for (const p of points) {
    const m = Math.round((Date.parse(p.end) - Date.parse(ws)) / 60000) - 1;
    if (m >= 0 && m < MINUTES) out.set(m, p.value);
  }
  return out;
}

const rows = [];
let i = 0;
for (const r of runs) {
  i += 1;
  process.stderr.write(`\r${i}/${runs.length} ${r.run_id}`.padEnd(80));
  const ws = r.meta.window_start;
  const q = (filter, aligner, reducer) => timeSeries({ project: o.project, token, filter, start: ws, end: r.meta.window_end, aligner, reducer });
  const sqlCpu = perMinute(await q(`metric.type="cloudsql.googleapis.com/database/cpu/utilization" AND ${sqlFilter}`, 'ALIGN_MEAN', null), ws);
  const sqlConn = perMinute(await q(`metric.type="cloudsql.googleapis.com/database/postgresql/num_backends" AND ${sqlFilter}`, 'ALIGN_MAX', 'REDUCE_SUM'), ws);
  const vmCpu = VMS.includes(r.deployment) ? perMinute(await q(`metric.type="compute.googleapis.com/instance/cpu/utilization" AND resource.type="gce_instance" AND metric.labels.instance_name="${r.deployment}"`, 'ALIGN_MEAN', null), ws) : new Map();
  const inst = r.deployment === 'cloudrun' ? perMinute(await q(`metric.type="run.googleapis.com/container/instance_count" AND ${runFilter}`, 'ALIGN_MAX', 'REDUCE_SUM'), ws) : new Map();
  for (let m = 0; m < MINUTES; m += 1) {
    const t = byKey.get(keyOf(r.run_id, m)) ?? {};
    rows.push({
      run_id: r.run_id,
      phase: r.phase,
      block: r.block,
      deployment: r.deployment,
      workload: r.workload,
      pattern: r.pattern,
      menit: m + 1,
      target_rps_jadwal: targetRps(r.pattern, r.rps, m),
      app_rps: t.app_req !== undefined ? t.app_req / 60 : null,
      app_err5xx: t.app_err5xx ?? null,
      app_err4xx: t.app_err4xx ?? null,
      app_p50_ms: t.app_p50_ms ?? null,
      app_p95_ms: t.app_p95_ms ?? null,
      frontend_rps: t.frontend_req !== undefined ? t.frontend_req / 60 : null,
      frontend_err5xx: t.frontend_err5xx ?? null,
      frontend_err4xx: t.frontend_err4xx ?? null,
      frontend_p95_ms: t.frontend_p95_ms ?? null,
      sql_cpu_pct: sqlCpu.has(m) ? sqlCpu.get(m) * 100 : null,
      sql_koneksi: sqlConn.get(m) ?? null,
      vm_cpu_pct: vmCpu.has(m) ? vmCpu.get(m) * 100 : null,
      cloudrun_instance: inst.get(m) ?? null,
    });
  }
}
process.stderr.write('\n');

const groups = new Map();
for (const row of rows) {
  const key = `${row.phase}|${row.deployment}|${row.workload}|${row.pattern}|${row.menit}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}
const metricCols = ['target_rps_jadwal', 'app_rps', 'app_err5xx', 'app_err4xx', 'app_p50_ms', 'app_p95_ms', 'frontend_rps', 'frontend_err5xx', 'frontend_err4xx', 'frontend_p95_ms', 'sql_cpu_pct', 'sql_koneksi', 'vm_cpu_pct', 'cloudrun_instance'];
const cond = sortConditions([...groups.entries()].map(([key, rs]) => {
  const [phase, deployment, workload, pattern, menit] = key.split('|');
  const row = { phase, deployment, workload, pattern, menit: Number(menit), n_run: rs.length };
  for (const c of metricCols) row[c] = median(rs.map((x) => x[c]));
  return row;
}).sort((a, b) => a.menit - b.menit));

await writeCsv(join(o.out, `${o.name}-per-menit.csv`), rows);
await writeCsv(join(o.out, `${o.name}-per-kondisi.csv`), cond);

const f = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : Number(x).toFixed(d));
for (const key of [...new Set(cond.map((c) => `${c.phase}|${c.deployment}|${c.workload}|${c.pattern}`))]) {
  console.log(`\n${key} (median antar-run per menit)`);
  console.table(cond.filter((c) => `${c.phase}|${c.deployment}|${c.workload}|${c.pattern}` === key).map((c) => ({
    menit: c.menit,
    'target rps': f(c.target_rps_jadwal, 0),
    'rps app': f(c.app_rps, 0),
    'p95 app (ms)': f(c.app_p95_ms),
    '5xx app': f(c.app_err5xx, 0),
    '4xx frontend': f(c.frontend_err4xx, 0),
    'SQL CPU (%)': f(c.sql_cpu_pct),
    koneksi: f(c.sql_koneksi, 0),
    'VM CPU (%)': f(c.vm_cpu_pct),
    instance: f(c.cloudrun_instance, 0),
  })));
}
console.log(`\nTersimpan di ${o.out}: ${o.name}-per-menit.csv, ${o.name}-per-kondisi.csv`);
