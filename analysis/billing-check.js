import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { options, fail, loadRuns, writeCsv, accessToken, timeSeries, SPECS, PHASES } from './lib.js';

const o = options({
  data: { type: 'string' },
  out: { type: 'string', default: 'analysis/output' },
  project: { type: 'string', default: process.env.GOOGLE_CLOUD_PROJECT || 'thesis-517217' },
  'billing-table': { type: 'string', default: 'billing_export.gcp_billing_export_v1_0123BA_48730E_744C5A' },
  service: { type: 'string', default: 'backend' },
  region: { type: 'string', default: 'asia-southeast1' },
  start: { type: 'string' },
  end: { type: 'string' },
});
if (!o.data) fail('--data wajib diisi: folder data hasil ekstrak arsip (berisi runs/)');

const runs = (await loadRuns(o.data)).filter((r) => PHASES.includes(r.phase) && r.result.status === 'VALID' && r.deployment === 'cloudrun');
if (!runs.length) fail('Tidak ada run Cloud Run VALID di data');
const hourFloor = (ms) => Math.floor(ms / 3600000) * 3600000;
const startMs = o.start ? Date.parse(o.start) : hourFloor(Math.min(...runs.map((r) => Date.parse(r.meta.window_start)))) - 3600000;
const endMs = o.end ? Date.parse(o.end) : hourFloor(Math.max(...runs.map((r) => Date.parse(r.meta.window_end)))) + 2 * 3600000;
const iso = (ms) => new Date(ms).toISOString();
const hourKey = (ms) => iso(hourFloor(ms)).slice(0, 13);

function bq(sql) {
  const bin = process.env.BQ_BIN || 'bq';
  const text = execFileSync(bin, ['query', '--use_legacy_sql=false', '--format=json', '--max_rows=100000', `--project_id=${o.project}`, sql], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });
  const i = text.indexOf('[');
  return i >= 0 ? JSON.parse(text.slice(i)) : [];
}

const billingRows = bq(`SELECT FORMAT_TIMESTAMP('%Y-%m-%dT%H', usage_start_time) AS jam, sku.id AS sku_id, sku.description AS sku, usage.unit AS unit, SUM(usage.amount) AS amount, SUM(cost) AS cost
FROM \`${o.project}.${o['billing-table']}\`
WHERE service.description = 'Cloud Run' AND project.id = '${o.project}'
AND usage_start_time >= TIMESTAMP '${iso(startMs).replace('T', ' ').replace('Z', '+00')}' AND usage_start_time < TIMESTAMP '${iso(endMs).replace('T', ' ').replace('Z', '+00')}'
GROUP BY 1, 2, 3, 4 ORDER BY 1, 2`);
if (!billingRows.length) fail('Billing export belum berisi data Cloud Run untuk periode penelitian. Coba lagi nanti.');

function kind(sku) {
  const s = sku.toLowerCase();
  if (s.includes('min instance')) return null;
  if (s.includes('request-based') && s.includes('cpu')) return 'cpu';
  if (s.includes('request-based') && s.includes('memory')) return 'mem';
  if (s === 'requests') return 'req';
  return null;
}
function toBase(unit, amount, k) {
  const u = String(unit).toLowerCase();
  if (k === 'mem' && u.includes('byte')) return amount / 2 ** 30;
  return amount;
}

const hours = new Map();
const unknown = new Set();
const ensure = (h) => {
  if (!hours.has(h)) hours.set(h, { jam_utc: h, billing_vcpu_s: 0, billing_gib_s: 0, billing_requests: 0, billing_cost_idr: 0, monitoring_vcpu_s: 0, monitoring_gib_s: 0, monitoring_requests: 0, run_cloudrun: 0 });
  return hours.get(h);
};
for (const r of billingRows) {
  const k = kind(r.sku);
  const h = ensure(r.jam);
  h.billing_cost_idr += Number(r.cost);
  if (!k) {
    if (Number(r.amount) > 0) unknown.add(`${r.sku} (${r.unit})`);
    continue;
  }
  const v = toBase(r.unit, Number(r.amount), k);
  if (k === 'cpu') h.billing_vcpu_s += v;
  if (k === 'mem') h.billing_gib_s += v;
  if (k === 'req') h.billing_requests += v;
}

const token = accessToken();
const base = `resource.type="cloud_run_revision" AND resource.labels.service_name="${o.service}" AND resource.labels.location="${o.region}"`;
const common = { project: o.project, token, start: iso(startMs), end: iso(endMs), aligner: 'ALIGN_SUM', reducer: 'REDUCE_SUM', period: 3600 };
const billable = await timeSeries({ ...common, filter: `metric.type="run.googleapis.com/container/billable_instance_time" AND ${base}` });
const requests = await timeSeries({ ...common, filter: `metric.type="run.googleapis.com/request_count" AND ${base}` });
for (const p of billable) {
  const h = ensure(hourKey(Date.parse(p.end) - 1));
  h.monitoring_vcpu_s += p.value * SPECS.cloudrun.vcpu;
  h.monitoring_gib_s += p.value * SPECS.cloudrun.memory_gib;
}
for (const p of requests) ensure(hourKey(Date.parse(p.end) - 1)).monitoring_requests += p.value;
for (const r of runs) ensure(hourKey(Date.parse(r.meta.window_start))).run_cloudrun += 1;

const pct = (a, b) => (b > 0 ? ((a - b) / b) * 100 : null);
const rows = [...hours.values()]
  .filter((h) => h.billing_vcpu_s || h.monitoring_vcpu_s || h.billing_requests || h.monitoring_requests)
  .sort((a, b) => a.jam_utc.localeCompare(b.jam_utc))
  .map((h) => ({ ...h, selisih_vcpu_pct: pct(h.monitoring_vcpu_s, h.billing_vcpu_s), selisih_gib_pct: pct(h.monitoring_gib_s, h.billing_gib_s), selisih_request_pct: pct(h.monitoring_requests, h.billing_requests) }));

const sum = (k, rs = rows) => rs.reduce((a, x) => a + x[k], 0);
const withRuns = rows.filter((h) => h.run_cloudrun > 0);
const totals = [
  { cakupan: 'semua jam periode penelitian', jam: rows.length },
  { cakupan: 'jam yang memuat run Cloud Run', jam: withRuns.length },
].map((t, i) => {
  const rs = i === 0 ? rows : withRuns;
  return {
    ...t,
    billing_vcpu_s: sum('billing_vcpu_s', rs),
    monitoring_vcpu_s: sum('monitoring_vcpu_s', rs),
    selisih_vcpu_pct: pct(sum('monitoring_vcpu_s', rs), sum('billing_vcpu_s', rs)),
    billing_gib_s: sum('billing_gib_s', rs),
    monitoring_gib_s: sum('monitoring_gib_s', rs),
    selisih_gib_pct: pct(sum('monitoring_gib_s', rs), sum('billing_gib_s', rs)),
    billing_requests: sum('billing_requests', rs),
    monitoring_requests: sum('monitoring_requests', rs),
    selisih_request_pct: pct(sum('monitoring_requests', rs), sum('billing_requests', rs)),
    billing_cost_idr: sum('billing_cost_idr', rs),
  };
});

await writeCsv(join(o.out, 'validasi-billing-per-jam.csv'), rows);
await writeCsv(join(o.out, 'validasi-billing-total.csv'), totals);

const f = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : Number(x).toFixed(d));
console.log(`Periode: ${iso(startMs)} sampai ${iso(endMs)} (UTC). Run Cloud Run VALID: ${runs.length}.`);
if (unknown.size) console.log(`SKU Cloud Run lain di billing (tidak dibandingkan): ${[...unknown].join('; ')}`);
console.table(rows.map((h) => ({ 'jam UTC': h.jam_utc, run: h.run_cloudrun, 'vCPU-s billing': f(h.billing_vcpu_s, 0), 'vCPU-s monitoring': f(h.monitoring_vcpu_s, 0), 'selisih vCPU (%)': f(h.selisih_vcpu_pct, 2), 'request billing': f(h.billing_requests, 0), 'request monitoring': f(h.monitoring_requests, 0), 'selisih req (%)': f(h.selisih_request_pct, 2) })));
console.table(totals.map((t) => ({ cakupan: t.cakupan, jam: t.jam, 'selisih vCPU-s (%)': f(t.selisih_vcpu_pct, 2), 'selisih GiB-s (%)': f(t.selisih_gib_pct, 2), 'selisih request (%)': f(t.selisih_request_pct, 2), 'biaya billing (IDR, mata uang akun)': f(t.billing_cost_idr, 4) })));
console.log(`Tersimpan di ${o.out}: validasi-billing-per-jam.csv, validasi-billing-total.csv`);
