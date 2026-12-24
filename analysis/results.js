import { join } from 'node:path';
import { options, DATA_OPTIONS, loadAll, feasibility, writeCsv, median, minOf, maxOf } from './lib.js';

const o = options({
  ...DATA_OPTIONS,
  out: { type: 'string', default: 'analysis/output' },
});
const { runs, incomplete } = await loadAll(o);

const runRows = runs.map((r) => {
  const m = r.result.metrics ?? {};
  const g = r.result.generator ?? r.meta.generator_evaluation ?? {};
  const k = r.check ?? {};
  const port = k.port_error ?? null;
  const failed = Number.isFinite(m.requests) && Number.isFinite(m.error_rate) ? Math.round(m.requests * m.error_rate) : null;
  const corrected = port > 0 && failed !== null;
  return {
    run_id: r.run_id,
    phase: r.phase,
    phase_asal: r.source_phase,
    arsip: r.arsip,
    block: r.block,
    deployment: r.deployment,
    workload: r.workload,
    pattern: r.pattern,
    rps: r.rps,
    status: r.result.status,
    verdict: r.result.verdict ?? null,
    invalid_reasons: (r.result.invalid_reasons ?? []).join('; '),
    requests: m.requests,
    achieved_rps: m.achieved_rps,
    error_rate: m.error_rate,
    p50_ms: r.summary?.latency_ms?.med ?? null,
    p95_ms: m.p95_ms,
    p99_ms: m.p99_ms,
    str: m.str,
    checkout_attempts: m.checkout_attempts,
    valid_transactions: m.valid_transactions,
    dropped_iterations: m.dropped_iterations,
    vus_max: m.vus_max,
    generator_cpu_max_pct: g.cpu_max_pct ?? null,
    generator_memory_max_pct: g.memory_max_pct ?? null,
    port_error: port,
    error_rate_tanpa_port: corrected ? (failed - port) / (m.requests - port) : null,
    str_tertinggi_tanpa_port: corrected ? Math.min(1, (m.valid_transactions + port) / m.checkout_attempts) : null,
    db_cpu_max_pct: k.db_cpu_max ?? null,
    db_koneksi_max: k.db_koneksi ?? null,
    vm_cpu_max_pct: k.vm_cpu_max ?? null,
    window_start: r.meta.window_start ?? null,
    window_end: r.meta.window_end ?? null,
    git_commit: r.meta.git_commit ?? null,
  };
});

const feas = feasibility(runs);
const feasRows = feas.map((f) => {
  const ms = f.valid_runs.map((r) => r.result.metrics ?? {});
  return {
    phase: f.phase,
    deployment: f.deployment,
    workload: f.workload,
    pattern: f.pattern,
    valid: f.valid,
    invalid: f.invalid,
    pass: f.pass,
    pass_per_valid: `${f.pass}/${f.valid}`,
    status: f.status,
    p95_median_ms: median(ms.map((m) => m.p95_ms)),
    p95_min_ms: minOf(ms.map((m) => m.p95_ms)),
    p95_max_ms: maxOf(ms.map((m) => m.p95_ms)),
    error_rate_median: median(ms.map((m) => m.error_rate)),
    str_median: median(ms.map((m) => m.str)),
    achieved_rps_median: median(ms.map((m) => m.achieved_rps)),
  };
});

await writeCsv(join(o.out, 'runs.csv'), runRows);
await writeCsv(join(o.out, 'kelayakan.csv'), feasRows);
await writeCsv(join(o.out, 'run-tanpa-hasil.csv'), incomplete, ['run_id', 'phase', 'block', 'arsip']);

const fmt = (x, d = 1) => (x === null || x === undefined ? '-' : Number(x).toFixed(d));
console.log(`Run dibaca: ${runs.length}. Kondisi penelitian: ${feasRows.length}.`);
console.table(
  feasRows.map((f) => ({
    fase: f.phase,
    kondisi: `${f.deployment}|${f.workload}|${f.pattern}`,
    'pass/valid': f.pass_per_valid,
    status: f.status,
    'p95 median (ms)': fmt(f.p95_median_ms),
    'error median (%)': fmt(f.error_rate_median * 100, 3),
  })),
);
if (incomplete.length) console.log(`Run tanpa hasil (terputus atau dihentikan): ${incomplete.map((r) => r.run_id).join(', ')}`);
console.log(`Tersimpan: ${join(o.out, 'runs.csv')}, ${join(o.out, 'kelayakan.csv')}, ${join(o.out, 'run-tanpa-hasil.csv')}`);
