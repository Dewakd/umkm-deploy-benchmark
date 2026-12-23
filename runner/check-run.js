import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { ROOT, fail, readJson, writeJson, runDir } from './lib.js';
import { MONITORING, metadata, token } from './telemetry.js';

const DB_CPU_LIMIT = 95;
const prefixes = process.argv.slice(2);
if (prefixes.length === 0) fail('Pemakaian: node runner/check-run.js <run-id atau awalan run-id> [...]');

const project = process.env.GOOGLE_CLOUD_PROJECT ?? (await metadata('project/project-id'));
const auth = await token();
const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);
const max = (xs) => (xs.length ? Math.max(...xs) : null);

async function points(filter, meta, aligner) {
  const q = new URLSearchParams({
    filter,
    'interval.startTime': meta.window_start,
    'interval.endTime': meta.window_end,
    'aggregation.alignmentPeriod': '60s',
    'aggregation.perSeriesAligner': aligner,
    'aggregation.crossSeriesReducer': 'REDUCE_SUM',
  });
  const r = await fetch(`${MONITORING}/v3/projects/${project}/timeSeries?${q}`, { headers: { Authorization: `Bearer ${auth}` }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) fail(`monitoring: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const body = await r.json();
  return (body.timeSeries?.[0]?.points ?? []).map((p) => p.value.doubleValue ?? Number(p.value.int64Value));
}

async function countPortErrors(file) {
  if (!existsSync(file)) return null;
  let n = 0;
  for await (const line of createInterface({ input: createReadStream(file) })) if (line.includes('cannot assign requested address')) n += 1;
  return n;
}

const names = readdirSync(join(ROOT, 'data', 'runs')).filter((n) => prefixes.some((p) => n.startsWith(p))).sort();
if (names.length === 0) fail('Tidak ada run yang cocok.');
const rows = [];
for (const name of names) {
  const dir = runDir(name);
  if (!existsSync(join(dir, 'result.json')) || !existsSync(join(dir, 'meta.json'))) continue;
  const meta = await readJson(join(dir, 'meta.json'));
  const result = await readJson(join(dir, 'result.json'));
  if (!meta.window_start || !meta.window_end) continue;
  const need = Math.max(1, Math.floor((Date.parse(meta.window_end) - Date.parse(meta.window_start)) / 60000));
  const dbCpu = (await points('metric.type="cloudsql.googleapis.com/database/cpu/utilization" AND resource.type="cloudsql_database"', meta, 'ALIGN_MEAN')).map((v) => v * 100);
  const dbConn = await points('metric.type="cloudsql.googleapis.com/database/postgresql/num_backends" AND resource.type="cloudsql_database"', meta, 'ALIGN_MAX');
  const vm = meta.config.deployment;
  const vmCpu = vm.startsWith('vm-') ? (await points(`metric.type="compute.googleapis.com/instance/cpu/utilization" AND resource.type="gce_instance" AND metric.labels.instance_name="${vm}"`, meta, 'ALIGN_MEAN')).map((v) => v * 100) : [];
  const row = {
    run_id: name,
    verdict: result.verdict ?? result.status,
    db_cpu_max: r2(max(dbCpu)),
    db_koneksi: max(dbConn),
    vm_cpu_max: r2(max(vmCpu)),
    port_error: await countPortErrors(join(dir, 'k6.log')),
    database: dbCpu.length < need ? `BELUM LENGKAP ${dbCpu.length}/${need}` : max(dbCpu) >= DB_CPU_LIMIT ? 'JENUH' : 'CUKUP',
  };
  await writeJson(join(dir, 'resource-check.json'), { ...row, db_cpu_limit: DB_CPU_LIMIT, db_cpu_per_menit: dbCpu.map(r2), vm_cpu_per_menit: vmCpu.map(r2) });
  rows.push(row);
}
console.table(rows);
