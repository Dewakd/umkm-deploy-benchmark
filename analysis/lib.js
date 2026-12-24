import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

export const SPECS = {
  'vm-s': { vcpu: 1, memory_gib: 2 },
  'vm-m': { vcpu: 2, memory_gib: 4 },
  'vm-l': { vcpu: 4, memory_gib: 8 },
  cloudrun: { vcpu: 1, memory_gib: 2 },
};
export const DATABASES = {
  awal: { instance: 'umkm-db-202612160835', tier: 'db-custom-2-8192', vcpu: 2, memory_gib: 8, storage_gib: 50 },
  ulang: { instance: 'umkm-db-202612231239', tier: 'db-custom-8-32768', vcpu: 8, memory_gib: 32, storage_gib: 50 },
};
export const VMS = ['vm-s', 'vm-m', 'vm-l'];
export const DEPLOYMENTS = [...VMS, 'cloudrun'];
export const WORKLOADS = ['light', 'medium', 'heavy'];
export const PATTERNS = ['steady', 'rampup', 'spike'];
export const PHASES = ['steady', 'steady-ulang', 'dynamic', 'dynamic-medium', 'dynamic-ulang'];
export const D_RUN_S = 600;
export const HOURS_720 = 720;
export const HOURS_PER_MONTH = 730;
export const REPETITIONS = 5;
export const LAYAK_MIN_PASS = 4;
export const SKU = {
  vmCore: '0A28-6329-2B56',
  vmRam: '7A71-9CF7-E88F',
  runCpu: '085C-A237-027A',
  runMem: '600C-3782-6708',
  runReq: '2DA5-55D3-E679',
  sqlCpu: 'DE86-B401-E60F',
  sqlRam: 'EF83-F6A8-8EA7',
  sqlStorage: '45B3-606F-EE91',
};

const MONITORING = (process.env.MONITORING_API_URL || 'https://monitoring.googleapis.com').replace(/\/$/, '');

export function fail(msg) {
  console.error(msg);
  process.exit(1);
}

export function options(spec) {
  return parseArgs({ options: spec, strict: true }).values;
}

export function phaseOf(runId) {
  const m = runId.match(/^(steady-ulang|steady|dynamic-ulang|dynamic-medium|dynamic)-b(\d+)-/);
  if (m) return { phase: m[1], block: Number(m[2]) };
  const p = runId.match(/^([a-z]+)/);
  return { phase: p ? p[1] : 'lainnya', block: null };
}

async function readJsonIf(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, 'utf8'));
}

export const DATA_OPTIONS = {
  data: { type: 'string', multiple: true },
  final: { type: 'boolean', default: false },
};

async function readDir(dataDir) {
  const runsDir = join(resolve(dataDir), 'runs');
  if (!existsSync(runsDir)) fail(`Folder runs tidak ditemukan: ${runsDir}`);
  const arsip = basename(dirname(resolve(dataDir)));
  const runs = [];
  const incomplete = [];
  for (const name of (await readdir(runsDir)).sort()) {
    const dir = join(runsDir, name);
    if (!(await stat(dir)).isDirectory()) continue;
    const meta = await readJsonIf(join(dir, 'meta.json'));
    const result = await readJsonIf(join(dir, 'result.json'));
    const p = phaseOf(name);
    if (!meta || !result) {
      incomplete.push({ run_id: name, ...p, source_phase: p.phase, arsip });
      continue;
    }
    const summary = await readJsonIf(join(dir, 'k6-summary.json'));
    const check = await readJsonIf(join(dir, 'resource-check.json'));
    const c = meta.config ?? {};
    runs.push({ run_id: name, ...p, source_phase: p.phase, arsip, deployment: c.deployment, workload: c.workload, pattern: c.pattern, rps: c.rps, meta, result, summary, check });
  }
  return { runs, incomplete };
}

export function finalRuns(runs) {
  const repeated = new Set(runs.filter((r) => r.source_phase === 'steady-ulang').map((r) => r.workload));
  if (!repeated.size) fail('--final membutuhkan arsip yang berisi fase steady-ulang');
  if (!runs.some((r) => r.source_phase === 'dynamic-ulang')) fail('--final membutuhkan arsip yang berisi fase dynamic-ulang');
  const keep = [];
  for (const r of runs) {
    if (r.source_phase === 'steady-ulang') keep.push({ ...r, phase: 'steady' });
    else if (r.source_phase === 'steady' && !repeated.has(r.workload)) keep.push(r);
    else if (r.source_phase === 'dynamic-ulang') keep.push({ ...r, phase: 'dynamic' });
  }
  return keep;
}

export async function loadAll(o) {
  const dirs = [].concat(o.data ?? []);
  if (!dirs.length) fail('--data wajib diisi: folder data hasil ekstrak arsip (berisi runs/), boleh lebih dari satu');
  const parts = [];
  for (const d of dirs) parts.push(await readDir(d));
  const runs = parts.flatMap((p) => p.runs);
  const seen = new Set();
  for (const r of runs) {
    if (seen.has(r.run_id)) fail(`Run ID ganda di antara arsip: ${r.run_id}`);
    seen.add(r.run_id);
  }
  return { runs: o.final ? finalRuns(runs) : runs, incomplete: parts.flatMap((p) => p.incomplete) };
}

export async function loadRuns(o) {
  return (await loadAll(o)).runs;
}

export function databaseOf(r) {
  return /-ulang$/.test(r.source_phase) ? DATABASES.ulang : DATABASES.awal;
}

export function sqlFilterOf(r, project, override) {
  return `resource.type="cloudsql_database" AND resource.labels.database_id="${project}:${override || databaseOf(r).instance}"`;
}

export function conditionKey(r) {
  return `${r.phase}|${r.deployment}|${r.workload}|${r.pattern}`;
}

export function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const k = Math.floor(a.length / 2);
  return a.length % 2 ? a[k] : (a[k - 1] + a[k]) / 2;
}

export function minOf(xs) {
  const a = xs.filter((x) => Number.isFinite(x));
  return a.length ? Math.min(...a) : null;
}

export function maxOf(xs) {
  const a = xs.filter((x) => Number.isFinite(x));
  return a.length ? Math.max(...a) : null;
}

export function feasibility(runs) {
  const groups = new Map();
  for (const r of runs) {
    if (!PHASES.includes(r.phase)) continue;
    const key = conditionKey(r);
    if (!groups.has(key)) groups.set(key, { phase: r.phase, deployment: r.deployment, workload: r.workload, pattern: r.pattern, runs: [] });
    groups.get(key).runs.push(r);
  }
  const order = (g) => [PHASES.indexOf(g.phase), WORKLOADS.indexOf(g.workload), PATTERNS.indexOf(g.pattern), DEPLOYMENTS.indexOf(g.deployment)];
  return [...groups.values()]
    .map((g) => {
      const valid = g.runs.filter((r) => r.result.status === 'VALID');
      const pass = valid.filter((r) => r.result.verdict === 'PASS').length;
      const status = valid.length >= REPETITIONS ? (pass >= LAYAK_MIN_PASS ? 'LAYAK' : 'TIDAK LAYAK') : 'TIDAK LENGKAP';
      return { ...g, valid_runs: valid, valid: valid.length, invalid: g.runs.length - valid.length, pass, status };
    })
    .sort((a, b) => {
      const x = order(a);
      const y = order(b);
      for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
      return 0;
    });
}

export function sortConditions(rows) {
  const k = (g) => [PHASES.indexOf(g.phase), WORKLOADS.indexOf(g.workload), PATTERNS.indexOf(g.pattern), DEPLOYMENTS.indexOf(g.deployment)];
  return [...rows].sort((a, b) => {
    const x = k(a);
    const y = k(b);
    for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  });
}

function cell(v) {
  if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return '';
  const s = typeof v === 'number' ? String(Number.isInteger(v) ? v : Number(v.toPrecision(10))) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function writeCsv(path, rows, columns) {
  const cols = columns ?? [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const lines = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))];
  await mkdir(dirname(resolve(path)), { recursive: true });
  await writeFile(path, `${lines.join('\n')}\n`);
}

export async function loadPricing(file) {
  const path = resolve(file);
  if (!existsSync(path)) fail(`Pricing snapshot tidak ditemukan: ${path}`);
  const rows = JSON.parse(await readFile(path, 'utf8'));
  const bySku = new Map(rows.map((r) => [r.sku_id, r]));
  const rate = (sku, paid) => {
    const r = bySku.get(sku);
    if (!r) fail(`SKU ${sku} tidak ada di pricing snapshot ${path}`);
    const tiers = r.list_price.tiered_rates
      .map((t) => ({ start: Number(t.start_usage_amount), usd: Number(t.usd_amount), acct: Number(t.account_currency_amount), qty: Number(t.pricing_unit_quantity ?? 1) || 1 }))
      .sort((a, b) => a.start - b.start);
    const t = paid ? tiers.find((x) => x.usd > 0) : tiers[0];
    if (!t) fail(`SKU ${sku} tidak memiliki tier berbayar`);
    return { sku, description: r.sku, unit: r.pricing_unit, usd: t.usd / t.qty, acct: t.acct / t.qty, export_time: r.export_time };
  };
  const p = {
    vmCore: rate(SKU.vmCore, false),
    vmRam: rate(SKU.vmRam, false),
    runCpu: rate(SKU.runCpu, false),
    runMem: rate(SKU.runMem, false),
    runReq: rate(SKU.runReq, true),
    sqlCpu: rate(SKU.sqlCpu, false),
    sqlRam: rate(SKU.sqlRam, false),
    sqlStorage: rate(SKU.sqlStorage, false),
  };
  p.kurs = p.vmCore.acct / p.vmCore.usd;
  p.snapshot = path;
  return p;
}

export function accessToken() {
  if (process.env.ACCESS_TOKEN) return process.env.ACCESS_TOKEN;
  return execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
}

export async function timeSeries({ project, token, filter, start, end, aligner, reducer, groupBy = [], period = 60 }) {
  const q = new URLSearchParams({
    filter,
    'interval.startTime': start,
    'interval.endTime': end,
    'aggregation.alignmentPeriod': `${period}s`,
    'aggregation.perSeriesAligner': aligner,
  });
  if (reducer) q.set('aggregation.crossSeriesReducer', reducer);
  for (const g of groupBy) q.append('aggregation.groupByFields', g);
  const points = [];
  let pageToken;
  do {
    if (pageToken) q.set('pageToken', pageToken);
    const r = await fetch(`${MONITORING}/v3/projects/${project}/timeSeries?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`monitoring HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const body = await r.json();
    for (const s of body.timeSeries ?? []) {
      const labels = { ...(s.resource?.labels ?? {}), ...(s.metric?.labels ?? {}) };
      for (const pt of s.points ?? []) points.push({ labels, start: pt.interval.startTime, end: pt.interval.endTime, value: Number(pt.value.doubleValue ?? pt.value.int64Value ?? 0) });
    }
    pageToken = body.nextPageToken;
  } while (pageToken);
  return points;
}

export function shiftIso(iso, seconds) {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}
