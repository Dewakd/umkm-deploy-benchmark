import { join } from 'node:path';
import {
  options, DATA_OPTIONS, loadRuns, feasibility, writeCsv, median, minOf, maxOf, loadPricing, accessToken, timeSeries, shiftIso, sortConditions,
  SPECS, DATABASES, VMS, WORKLOADS, PHASES, D_RUN_S, HOURS_720, HOURS_PER_MONTH,
} from './lib.js';

const o = options({
  ...DATA_OPTIONS,
  pricing: { type: 'string', default: 'docs/pricing-snapshot-2026-12-17.json' },
  out: { type: 'string', default: 'analysis/output' },
  project: { type: 'string', default: process.env.GOOGLE_CLOUD_PROJECT || 'thesis-517217' },
  service: { type: 'string', default: 'backend' },
  region: { type: 'string', default: 'asia-southeast1' },
  before: { type: 'string', default: '120' },
  after: { type: 'string', default: '180' },
});

const price = await loadPricing(o.pricing);
const all = await loadRuns(o);
const runs = all.filter((r) => PHASES.includes(r.phase) && r.result.status === 'VALID');
const dRunH = D_RUN_S / 3600;
const token = runs.some((r) => r.deployment === 'cloudrun') ? accessToken() : null;
const base = `resource.type="cloud_run_revision" AND resource.labels.service_name="${o.service}" AND resource.labels.location="${o.region}"`;
const total = (pts) => pts.reduce((a, p) => a + p.value, 0);

async function cloudRunUsage(r) {
  const start = shiftIso(r.meta.window_start, -Number(o.before));
  const end = shiftIso(r.meta.window_end, Number(o.after));
  const common = { project: o.project, token, start, end, aligner: 'ALIGN_SUM', reducer: 'REDUCE_SUM' };
  const billable = total(await timeSeries({ ...common, filter: `metric.type="run.googleapis.com/container/billable_instance_time" AND ${base}` }));
  const requests = total(await timeSeries({ ...common, filter: `metric.type="run.googleapis.com/request_count" AND ${base}` }));
  return { start, end, billable, requests };
}

const rows = [];
for (const r of runs) {
  const m = r.result.metrics ?? {};
  const success = Number.isFinite(m.requests) && Number.isFinite(m.error_rate) ? Math.round(m.requests * (1 - m.error_rate)) : null;
  const row = {
    run_id: r.run_id,
    phase: r.phase,
    phase_asal: r.source_phase,
    block: r.block,
    deployment: r.deployment,
    workload: r.workload,
    pattern: r.pattern,
    rps: r.rps,
    verdict: r.result.verdict,
    window_start: r.meta.window_start,
    window_end: r.meta.window_end,
    requests_k6: m.requests,
    success_requests_k6: success,
    valid_transactions: m.valid_transactions,
  };
  if (VMS.includes(r.deployment)) {
    const s = SPECS[r.deployment];
    row.tarif_per_jam_usd = s.vcpu * price.vmCore.usd + s.memory_gib * price.vmRam.usd;
    row.biaya_cpu_usd = s.vcpu * price.vmCore.usd * dRunH;
    row.biaya_memori_usd = s.memory_gib * price.vmRam.usd * dRunH;
    row.biaya_request_usd = 0;
  } else if (r.deployment === 'cloudrun') {
    const u = await cloudRunUsage(r);
    const s = SPECS.cloudrun;
    row.metric_start = u.start;
    row.metric_end = u.end;
    row.billable_instance_s = u.billable;
    row.vcpu_s = u.billable * s.vcpu;
    row.gib_s = u.billable * s.memory_gib;
    row.request_count_monitoring = u.requests;
    row.selisih_request_pct = m.requests ? ((u.requests - m.requests) / m.requests) * 100 : null;
    row.biaya_cpu_usd = row.vcpu_s * price.runCpu.usd;
    row.biaya_memori_usd = row.gib_s * price.runMem.usd;
    row.biaya_request_usd = u.requests * price.runReq.usd;
  } else {
    continue;
  }
  row.biaya_usd = row.biaya_cpu_usd + row.biaya_memori_usd + row.biaya_request_usd;
  row.biaya_idr = row.biaya_usd * price.kurs;
  row.laju_per_jam_usd = row.biaya_usd / dRunH;
  row.biaya_per_1000_sukses_usd = success > 0 ? (row.biaya_usd / success) * 1000 : null;
  row.biaya_per_transaksi_usd = m.valid_transactions > 0 ? row.biaya_usd / m.valid_transactions : null;
  rows.push(row);
}

const feas = feasibility(all);
const statusOf = (phase, deployment, workload, pattern) => feas.find((f) => f.phase === phase && f.deployment === deployment && f.workload === workload && f.pattern === pattern)?.status ?? 'TIDAK ADA DATA';

const groups = new Map();
for (const row of rows) {
  const key = `${row.phase}|${row.deployment}|${row.workload}|${row.pattern}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}
const condRows = sortConditions([...groups.entries()].map(([key, rs]) => {
  const [phase, deployment, workload, pattern] = key.split('|');
  const c = rs.map((x) => x.biaya_usd);
  return {
    phase,
    deployment,
    workload,
    pattern,
    n: rs.length,
    status_kelayakan: statusOf(phase, deployment, workload, pattern),
    biaya_median_usd: median(c),
    biaya_min_usd: minOf(c),
    biaya_max_usd: maxOf(c),
    biaya_median_idr: median(c) * price.kurs,
    laju_median_per_jam_usd: median(rs.map((x) => x.laju_per_jam_usd)),
    biaya_per_1000_sukses_median_usd: median(rs.map((x) => x.biaya_per_1000_sukses_usd)),
    biaya_per_transaksi_median_usd: median(rs.map((x) => x.biaya_per_transaksi_usd)),
    billable_instance_s_median: median(rs.map((x) => x.billable_instance_s)),
  };
}));

const beRows = WORKLOADS.map((w) => {
  const vm = VMS.find((v) => statusOf('steady', v, w, 'steady') === 'LAYAK') ?? null;
  const crStatus = statusOf('steady', 'cloudrun', w, 'steady');
  const crRates = rows.filter((x) => x.phase === 'steady' && x.deployment === 'cloudrun' && x.workload === w).map((x) => x.laju_per_jam_usd);
  const r = median(crRates);
  const rMin = minOf(crRates);
  const rMax = maxOf(crRates);
  const vmRef = vm ?? 'vm-l';
  const s = SPECS[vmRef];
  const pVm = s.vcpu * price.vmCore.usd + s.memory_gib * price.vmRam.usd;
  const eligible = vm !== null && crStatus === 'LAYAK' && r > 0;
  const hBe = r > 0 ? (HOURS_720 * pVm) / r : null;
  let hasil;
  if (!eligible) hasil = 'TIDAK DIHITUNG: salah satu deployment tidak layak (diagnostik)';
  else if (hBe <= HOURS_720) hasil = 'ADA TITIK IMPAS DALAM 0-720 JAM';
  else hasil = 'TIDAK ADA TITIK IMPAS DALAM 720 JAM';
  return {
    workload: w,
    vm_pembanding: vm ?? 'tidak ada VM layak (vm-l sebagai referensi diagnostik)',
    status_cloudrun: crStatus,
    tarif_vm_per_jam_usd: pVm,
    biaya_vm_720_jam_usd: HOURS_720 * pVm,
    biaya_vm_720_jam_idr: HOURS_720 * pVm * price.kurs,
    laju_cloudrun_median_per_jam_usd: r,
    laju_cloudrun_min_per_jam_usd: rMin,
    laju_cloudrun_max_per_jam_usd: rMax,
    titik_impas_jam: hBe,
    titik_impas_jam_laju_max: rMax > 0 ? (HOURS_720 * pVm) / rMax : null,
    titik_impas_jam_laju_min: rMin > 0 ? (HOURS_720 * pVm) / rMin : null,
    titik_impas_persen_720: hBe === null ? null : (hBe / HOURS_720) * 100,
    hasil,
  };
});

const sqlRows = Object.entries(DATABASES).map(([kunci, d]) => {
  const perHour = d.vcpu * price.sqlCpu.usd + d.memory_gib * price.sqlRam.usd + (d.storage_gib * price.sqlStorage.usd) / HOURS_PER_MONTH;
  return {
    konfigurasi: kunci,
    komponen: `Cloud SQL for PostgreSQL Enterprise ${d.tier}, ${d.storage_gib} GiB SSD, zonal`,
    vcpu: d.vcpu,
    memori_gib: d.memory_gib,
    tarif_vcpu_per_jam_usd: price.sqlCpu.usd,
    tarif_ram_per_gib_jam_usd: price.sqlRam.usd,
    tarif_storage_per_gib_bulan_usd: price.sqlStorage.usd,
    biaya_per_jam_usd: perHour,
    biaya_per_run_10_menit_usd: perHour * dRunH,
    biaya_720_jam_usd: perHour * HOURS_720,
    biaya_720_jam_idr: perHour * HOURS_720 * price.kurs,
  };
});

const rateRows = Object.entries(price)
  .filter(([, v]) => v && typeof v === 'object' && v.sku)
  .map(([k, v]) => ({ kunci: k, sku_id: v.sku, deskripsi: v.description, satuan: v.unit, usd_per_satuan: v.usd, mata_uang_akun_per_satuan: v.acct, export_time: v.export_time }));

await writeCsv(join(o.out, 'biaya-per-run.csv'), rows);
await writeCsv(join(o.out, 'biaya-per-kondisi.csv'), condRows);
await writeCsv(join(o.out, 'titik-impas.csv'), beRows);
await writeCsv(join(o.out, 'biaya-cloudsql.csv'), sqlRows);
await writeCsv(join(o.out, 'tarif.csv'), rateRows);

const f = (x, d = 5) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : Number(x).toFixed(d));
console.log(`Pricing snapshot: ${price.snapshot}. Kurs mata uang akun per USD: ${f(price.kurs, 2)}`);
console.table(condRows.map((c) => ({ fase: c.phase, kondisi: `${c.deployment}|${c.workload}|${c.pattern}`, n: c.n, kelayakan: c.status_kelayakan, 'biaya median (USD)': f(c.biaya_median_usd), 'per 1000 sukses (USD)': f(c.biaya_per_1000_sukses_median_usd) })));
console.table(beRows.map((b) => ({ workload: b.workload, vm: b.vm_pembanding, cloudrun: b.status_cloudrun, 'VM 720 jam (USD)': f(b.biaya_vm_720_jam_usd, 2), 'Cloud Run per jam (USD)': f(b.laju_cloudrun_median_per_jam_usd, 4), 'titik impas (jam)': f(b.titik_impas_jam, 1), hasil: b.hasil })));
const cr = rows.filter((x) => x.deployment === 'cloudrun');
if (cr.length) console.log(`Selisih request Monitoring vs k6 (Cloud Run): median ${f(median(cr.map((x) => x.selisih_request_pct)), 3)}%, min ${f(minOf(cr.map((x) => x.selisih_request_pct)), 3)}%, maks ${f(maxOf(cr.map((x) => x.selisih_request_pct)), 3)}%`);
console.log(`Tersimpan di ${o.out}: biaya-per-run.csv, biaya-per-kondisi.csv, titik-impas.csv, biaya-cloudsql.csv, tarif.csv`);
