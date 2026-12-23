import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../database/lib/common.js';
import { PEAK_FACTOR, vuFormula, checkoutCartsNeeded } from './lib.js';
import { detectGenerator, collectGeneratorTelemetry, evaluateGenerator, decide } from './telemetry.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs();
const opt = (k, env, def) => args[k] ?? process.env[env] ?? def;

const TX_SHARE = { light: 0.1, medium: 0.2, heavy: 0.5 };
const CRITERIA = { p95_ms: 800, error_rate: 0.001, str: 0.999 };

const cfg = {
  deployment: String(opt('deployment', 'DEPLOYMENT', 'local')),
  workload: String(opt('workload', 'WORKLOAD', 'heavy')).toLowerCase(),
  pattern: String(opt('pattern', 'PATTERN', 'steady')).toLowerCase(),
  rps: Number(opt('rps', 'RPS', 10)),
  duration: String(opt('duration', 'DURATION', '10m')),
  baseUrl: String(opt('base-url', 'BASE_URL', 'http://localhost:8080')).replace(/\/$/, ''),
  seed: Number(opt('seed', 'SEED', 20261123)),
  checkoutCarts: opt('checkout-carts', 'CHECKOUT_CARTS', null),
  datasetRps: opt('dataset-rps', 'DATASET_RPS', null),
  preVus: opt('pre-vus', 'PRE_VUS', null),
  maxVus: opt('max-vus', 'MAX_VUS', null),
  k6: String(opt('k6', 'K6_BIN', 'k6')),
  instanceCountCmd: opt('instance-count-cmd', 'INSTANCE_COUNT_CMD', ''),
  zeroWaitTimeoutS: Number(opt('zero-wait-timeout', 'ZERO_WAIT_TIMEOUT_S', 1800)),
  instanceMetricDelayS: Number(opt('instance-metric-delay', 'INSTANCE_METRIC_DELAY_S', 180)),
  rawMetrics: String(opt('raw-metrics', 'RAW_METRICS', '1')) !== '0',
  generatorMonitoring: String(opt('generator-monitoring', 'GENERATOR_MONITORING', 'auto')),
  telemetryWaitS: Number(opt('telemetry-wait', 'TELEMETRY_WAIT_S', 300)),
};

cfg.preVus = cfg.preVus === null ? vuFormula(cfg.rps * (PEAK_FACTOR[cfg.pattern] ?? 1)) : Number(cfg.preVus);
cfg.maxVus = cfg.maxVus === null ? cfg.preVus : Number(cfg.maxVus);
cfg.datasetRps = cfg.datasetRps === null ? cfg.rps * (PEAK_FACTOR[cfg.pattern] ?? 1) : Number(cfg.datasetRps);

if (!TX_SHARE[cfg.workload]) throw new Error(`WORKLOAD tidak dikenal: ${cfg.workload}`);
if (!['steady', 'rampup', 'spike'].includes(cfg.pattern)) throw new Error(`PATTERN tidak dikenal: ${cfg.pattern}`);

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const runId = String(opt('run-id', 'RUN_ID', `${cfg.deployment}-${cfg.workload}-${cfg.pattern}-${stamp}`));
const runDir = join(ROOT, 'data', 'runs', runId);
const manifestPath = join(ROOT, 'data', 'manifest', 'baseline.json');

function toSeconds(d) {
  const m = String(d).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) throw new Error(`DURATION tidak valid: ${d}`);
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

function log(step, detail = {}) {
  process.stdout.write(`[${new Date().toISOString()}] ${runId} ${step} ${Object.keys(detail).length ? JSON.stringify(detail) : ''}\n`);
}

function run(cmd, cmdArgs, { env = {}, logFile } = {}) {
  return new Promise((res) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, env: { ...process.env, ...env } });
    const out = logFile ? createWriteStream(logFile) : null;
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      out?.write(d);
    });
    child.stderr.on('data', (d) => out?.write(d));
    child.on('error', (err) => res({ code: -1, stdout, error: err.message }));
    child.on('close', (code) => {
      out?.end();
      res({ code, stdout });
    });
  });
}

function version(cmd, a) {
  const r = spawnSync(cmd, a, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().split('\n')[0] : null;
}

async function healthCheck() {
  for (let i = 0; i < 10; i += 1) {
    try {
      const r = await fetch(`${cfg.baseUrl}/health/db`, { signal: AbortSignal.timeout(10000) });
      if (r.status === 200) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}

async function waitZeroInstances() {
  const deadline = Date.now() + cfg.zeroWaitTimeoutS * 1000;
  log('menunggu_metrik_instance', { delay_s: cfg.instanceMetricDelayS });
  await new Promise((res) => setTimeout(res, cfg.instanceMetricDelayS * 1000));
  while (Date.now() < deadline) {
    const r = spawnSync('sh', ['-c', cfg.instanceCountCmd], { cwd: ROOT, encoding: 'utf8' });
    const n = Number(String(r.stdout).trim());
    log('instance_count', { value: Number.isFinite(n) ? n : r.stdout.trim() });
    if (r.status === 0 && n === 0) return true;
    await new Promise((res) => setTimeout(res, 30000));
  }
  return false;
}

async function main() {
  await mkdir(dirname(runDir), { recursive: true });
  await mkdir(runDir).catch((e) => {
    if (e.code === 'EEXIST') throw new Error(`Folder run sudah ada: ${runDir}. Gunakan RUN_ID lain.`);
    throw e;
  });

  const durationS = toSeconds(cfg.duration);
  const requiredCarts = checkoutCartsNeeded(cfg.rps, durationS, cfg.workload);
  cfg.checkoutCarts = cfg.checkoutCarts === null ? requiredCarts : Number(cfg.checkoutCarts);
  const meta = {
    run_id: runId,
    config: cfg,
    duration_s: durationS,
    required_checkout_carts: requiredCarts,
    git_commit: version('git', ['rev-parse', '--short', 'HEAD']),
    node: process.version,
    k6: version(cfg.k6, ['version']),
    created_at: new Date().toISOString(),
  };
  const result = { run_id: runId, status: 'VALID', invalid_reasons: [], review_reasons: [] };
  const finish = async () => {
    meta.finished_at = new Date().toISOString();
    await writeFile(join(runDir, 'meta.json'), JSON.stringify(meta, null, 2));
    await writeFile(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
    log('selesai', { status: result.status, verdict: result.verdict ?? null, invalid: result.invalid_reasons, review: result.review_reasons, metrics: result.metrics ?? null, checks: result.checks ?? null, generator: result.generator ?? null });
    process.exit(result.status === 'INVALID' ? 2 : 0);
  };
  const invalid = async (reason) => {
    result.status = 'INVALID';
    result.invalid_reasons.push(reason);
    await finish();
  };

  if (cfg.checkoutCarts < requiredCarts) return invalid(`cart_checkout_kurang: tersedia ${cfg.checkoutCarts}, dibutuhkan ${requiredCarts}`);

  log('menunggu_database_idle');
  const idle = await run('node', ['database/wait-idle.js'], { logFile: join(runDir, 'wait-idle.log') });
  if (idle.code !== 0) return invalid('database_masih_dipakai_run_sebelumnya');

  log('reset_baseline', { checkout_carts: cfg.checkoutCarts, dataset_rps: cfg.datasetRps, seed: cfg.seed });
  const reset = await run('node', ['database/seed.js', '--checkout-carts', String(cfg.checkoutCarts), '--dataset-rps', String(cfg.datasetRps), '--seed', String(cfg.seed)], { logFile: join(runDir, 'reset.log') });
  if (reset.code !== 0) return invalid('reset_baseline_gagal');

  log('verifikasi_baseline');
  const base = await run('node', ['database/verify.js', '--out', join(runDir, 'baseline-verify.json')], { logFile: join(runDir, 'baseline-verify.log') });
  if (base.code !== 0) return invalid('verifikasi_baseline_gagal');
  meta.dataset_fingerprint = JSON.parse(await readFile(join(runDir, 'baseline-verify.json'), 'utf8')).fingerprint;

  log('health_check', { base_url: cfg.baseUrl });
  if (!(await healthCheck())) return invalid('health_check_gagal');

  if (cfg.instanceCountCmd) {
    log('menunggu_instance_nol');
    if (!(await waitZeroInstances())) return invalid('instance_tidak_kembali_ke_nol');
  }

  const k6Env = {
    BASE_URL: cfg.baseUrl,
    WORKLOAD: cfg.workload,
    PATTERN: cfg.pattern,
    RPS: String(cfg.rps),
    DURATION: cfg.duration,
    RUN_ID: runId,
    SEED: String(cfg.seed),
    PRE_VUS: String(cfg.preVus),
    MAX_VUS: String(cfg.maxVus),
    MANIFEST: manifestPath,
    SUMMARY_FILE: join(runDir, 'k6-summary.json'),
  };
  const k6Args = ['run', '-q'];
  if (cfg.rawMetrics) k6Args.push('--out', `json=${join(runDir, 'k6-raw.json.gz')}`);
  k6Args.push('loadtest/main.js');

  log('k6_mulai', { workload: cfg.workload, pattern: cfg.pattern, rps: cfg.rps, duration: cfg.duration });
  meta.window_start = new Date().toISOString();
  const k6 = await run(cfg.k6, k6Args, { env: k6Env, logFile: join(runDir, 'k6.log') });
  meta.window_end = new Date().toISOString();
  meta.k6_exit_code = k6.code;
  log('k6_selesai', { exit_code: k6.code });

  let summary;
  try {
    await access(join(runDir, 'k6-summary.json'));
    summary = JSON.parse(await readFile(join(runDir, 'k6-summary.json'), 'utf8'));
  } catch {
    return invalid('ringkasan_k6_tidak_tersedia');
  }
  if (k6.code !== 0) return invalid(`k6_berhenti_tidak_normal: exit ${k6.code}`);

  log('verifikasi_pasca_run');
  await run('node', ['database/verify.js', '--post-run', '--out', join(runDir, 'postrun-verify.json')], { logFile: join(runDir, 'postrun-verify.log') });
  let post;
  try {
    post = JSON.parse(await readFile(join(runDir, 'postrun-verify.json'), 'utf8'));
  } catch {
    return invalid('verifikasi_pasca_run_tidak_tersedia');
  }

  const attempts = summary.per_endpoint.checkout;
  const str = attempts > 0 ? post.valid_orders / attempts : null;
  result.metrics = {
    requests: summary.requests,
    achieved_rps: summary.achieved_rps,
    error_rate: summary.error_rate,
    p95_ms: summary.latency_ms.p95,
    p99_ms: summary.latency_ms.p99,
    checkout_attempts: attempts,
    valid_transactions: post.valid_orders,
    str,
    dropped_iterations: summary.dropped_iterations,
    vus_max: summary.vus_max,
  };
  const generator = cfg.generatorMonitoring === 'off' ? null : await detectGenerator();
  const required = cfg.generatorMonitoring === 'required';
  let genEval = { available: false, reason: cfg.generatorMonitoring === 'off' ? 'pemantauan_generator_dimatikan' : required ? 'telemetri_generator_wajib_tetapi_generator_tidak_terdeteksi' : 'generator_bukan_vm_gcp' };
  if (generator) {
    log('telemetri_generator', { instance: generator.instance_name, zone: generator.zone });
    const t = await collectGeneratorTelemetry(generator, meta.window_start, meta.window_end, { waitS: cfg.telemetryWaitS, log });
    genEval = evaluateGenerator(t.last, t.need);
    if (!genEval.available && t.error) genEval.reason = `${genEval.reason}; ${t.error}`;
    await writeFile(join(runDir, 'generator-telemetry.json'), JSON.stringify({ generator, window_start: meta.window_start, window_end: meta.window_end, evaluation: genEval, series: t.last }, null, 2));
  }
  meta.generator = generator;
  result.generator = genEval;
  const decision = decide({ dropped: summary.dropped_iterations, generator: genEval, monitored: Boolean(generator) || required });
  if (decision.status === 'INVALID') return invalid(decision.reason);
  if (decision.status === 'REVIEW') {
    result.review_reasons.push(decision.reason);
    result.status = 'REVIEW';
  }
  if (decision.note) result.notes = [decision.note];

  const checks = {
    p95: summary.latency_ms.p95 <= CRITERIA.p95_ms,
    error_rate: summary.error_rate <= CRITERIA.error_rate,
    str: str === null ? true : str >= CRITERIA.str,
  };
  result.criteria = CRITERIA;
  result.checks = checks;
  checks.dropped_iterations = !decision.forceFail;
  result.verdict = checks.p95 && checks.error_rate && checks.str && checks.dropped_iterations ? 'PASS' : 'FAIL';
  await finish();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
