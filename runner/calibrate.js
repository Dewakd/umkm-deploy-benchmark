import { existsSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT, fail, parseCommand, toSeconds, readJson, writeJson, loadConfigFile, readResult, runDir, spawnRun, lockAlive, acquireLock, vuFormula, checkoutCartsNeeded, notify } from './lib.js';

const COMMANDS = ['start', 'run', 'retry', 'status', 'decide', 'delete'];
const { command, args } = parseCommand(COMMANDS);

const DIR = join(ROOT, 'data', 'calibration');
const STATE = join(DIR, 'state.json');
const LOCK = join(DIR, 'runner.lock');
const LOG = join(DIR, 'calibration-log.csv');
const MAX_INVALID = 3;
const CONFIRM_RUNS = 5;
const CONFIRM_PASS_MIN = 4;
const REQUIRED_F = 3;
const DONE_TEST = ['PASS', 'FAIL', 'UNRESOLVED'];
const STAGE = { initial: 'initial search', search: 'initial search', fallback: 'downward fallback', refine: 'local grid refinement' };

const r2 = (x) => Math.round(x * 100) / 100;

async function loadConfig() {
  const { path, cfg } = await loadConfigFile(args.config);
  for (const d of ['vm-s', 'vm-l']) {
    if (!cfg.deployments?.[d]?.base_url) fail(`deployments.${d}.base_url belum diisi di ${path}`);
  }
  return { cfg, cal: cfg.calibration ?? {} };
}

function newTest(deployment, kind, idx) {
  return { deployment, kind, idx, status: 'PENDING', attempts: [] };
}

function addStep(state, rps, origin, extra = {}) {
  const step = { n: state.steps.length + 1, rps: r2(rps), origin, tests: [newTest('vm-s', 'initial', 1), newTest('vm-l', 'initial', 1)], lolos: null, ...extra };
  state.steps.push(step);
  return step;
}

function vmlInitial(step) {
  return step.tests.find((t) => t.deployment === 'vm-l' && t.kind === 'initial');
}

function feasibleExists(state) {
  return state.steps.some((s) => s.lolos === true);
}

function feasibleSet(state) {
  const values = state.steps.filter((s) => s.lolos === true && (state.boundary === null || s.rps < state.boundary)).map((s) => s.rps);
  return [...new Set(values)].sort((a, b) => a - b);
}

function stop(state, reason) {
  state.status = 'STOPPED';
  state.stop_reason = reason;
}

function finish(state, F) {
  const kMin = 1;
  const kH = F.length;
  const kM = kMin + Math.round((2 * (kH - kMin)) / 3);
  let kL = kMin + Math.round((kH - kMin) / 3);
  if (kL === kM) kL = kM - 1;
  state.result = {
    F,
    n: F.length,
    k: { min: kMin, light: kL, medium: kM, heavy: kH },
    rps: { light: F[kL - 1], medium: F[kM - 1], heavy: F[kH - 1] },
    boundary: state.boundary,
    limitation: state.limitation,
  };
  state.status = 'DONE';
}

function nextRefinement(state, F) {
  const tested = new Set(state.steps.map((s) => s.rps));
  const maxF = F.at(-1);
  const failed = state.steps.filter((s) => s.lolos === false).map((s) => s.rps);
  const upper = state.boundary ?? (failed.filter((r) => r > maxF).sort((a, b) => a - b)[0] ?? null);
  const points = new Set(F);
  for (const r of failed) if (r > F[0] && (upper === null || r <= upper)) points.add(r);
  if (upper !== null) points.add(upper);
  const sorted = [...points].sort((a, b) => a - b);
  const options = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (!F.includes(a)) continue;
    const m = r2(Math.sqrt(a * b));
    if (m > a && m < b && !tested.has(m)) options.push({ a, b, m, ratio: b / a });
  }
  options.sort((x, y) => y.ratio - x.ratio || y.a - x.a);
  return options[0] ?? null;
}

function buildF(state) {
  state.mode = 'refine';
  const F = feasibleSet(state);
  if (F.length >= REQUIRED_F) return finish(state, F);
  const next = F.length ? nextRefinement(state, F) : null;
  if (!next) return stop(state, `Kandidat layak hanya ${F.length} dan tidak ada interval refinement yang tersisa: evaluasi rancangan`);
  addStep(state, next.m, 'refine', { interval: [next.a, next.b] });
}

function goUp(state, step) {
  const next = r2(step.rps * state.frozen.factor);
  if (state.frozen.max_rps !== null && next > state.frozen.max_rps) {
    state.limitation = `Kandidat berikutnya ${next} RPS melebihi max_rps ${state.frozen.max_rps}`;
    return buildF(state);
  }
  addStep(state, next, 'search');
}

function advance(state) {
  const step = state.steps.at(-1);
  const L = vmlInitial(step);
  if (step.origin === 'refine') {
    step.lolos = L.status === 'PASS';
    return buildF(state);
  }
  if (L.status === 'UNRESOLVED') {
    step.lolos = false;
    if (!feasibleExists(state)) return stop(state, `UNRESOLVED pada VM-L di ${step.rps} RPS sebelum ada kandidat layak: evaluasi instrumen`);
    state.limitation = `UNRESOLVED pada VM-L di ${step.rps} RPS`;
    return buildF(state);
  }
  if (L.status === 'PASS') {
    step.lolos = true;
    return goUp(state, step);
  }
  if (!feasibleExists(state)) {
    step.lolos = false;
    if (step.rps <= state.frozen.min_rps) return stop(state, `FAIL valid pada VM-L di batas minimum ${state.frozen.min_rps} RPS: evaluasi rancangan`);
    addStep(state, step.rps / state.frozen.factor, 'fallback');
    return;
  }
  const confirms = step.tests.filter((t) => t.kind === 'confirm');
  if (confirms.at(-1)?.status === 'UNRESOLVED') {
    step.lolos = false;
    state.limitation = `UNRESOLVED pada confirmation run VM-L di ${step.rps} RPS`;
    return buildF(state);
  }
  const valid = [L, ...confirms].filter((t) => t.status === 'PASS' || t.status === 'FAIL');
  if (valid.length < CONFIRM_RUNS) {
    step.tests.push(newTest('vm-l', 'confirm', confirms.length + 1));
    return;
  }
  step.confirm_pass = valid.filter((t) => t.status === 'PASS').length;
  if (step.confirm_pass < CONFIRM_PASS_MIN) {
    step.lolos = false;
    state.boundary = step.rps;
    return buildF(state);
  }
  step.lolos = true;
  goUp(state, step);
}

function invalidCount(test) {
  return test.attempts.filter((a) => a.final === 'INVALID').length - (test.invalid_offset ?? 0);
}

function applyTest(test, attempt) {
  if (attempt.final === 'PASS' || attempt.final === 'FAIL' || attempt.final === 'REVIEW') {
    test.status = attempt.final;
    return;
  }
  test.status = invalidCount(test) >= MAX_INVALID ? 'UNRESOLVED' : 'INVALID';
}

async function ingest(attempt) {
  const r = await readResult(attempt.run_id);
  if (!r) return false;
  attempt.status = r.status;
  attempt.verdict = r.verdict ?? null;
  attempt.final = r.status === 'VALID' ? r.verdict : r.status;
  attempt.metrics = r.metrics ?? null;
  attempt.invalid_reasons = r.invalid_reasons ?? [];
  attempt.review_reasons = r.review_reasons ?? [];
  attempt.finished_at = new Date().toISOString();
  return true;
}

function markInterrupted(attempt, reason) {
  attempt.status = 'INVALID';
  attempt.final = 'INVALID';
  attempt.invalid_reasons = [reason];
  attempt.finished_at = new Date().toISOString();
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function writeLog(state) {
  const header = ['no', 'waktu_mulai', 'langkah', 'tahap', 'rps', 'deployment', 'jenis_uji', 'percobaan', 'run_id', 'status_run', 'verdict', 'status_kalibrasi', 'p95_ms', 'error_rate', 'str', 'achieved_rps', 'dropped_iterations', 'vus_max', 'pre_vus', 'max_vus', 'checkout_carts', 'alasan', 'keputusan'];
  const rows = [];
  for (const step of state.steps) {
    for (const t of step.tests) {
      t.attempts.forEach((a, i) => {
        const m = a.metrics ?? {};
        rows.push({
          started: a.started_at,
          cells: [
            a.started_at, step.n, t.kind === 'confirm' ? 'confirmation' : STAGE[step.origin], step.rps, t.deployment,
            t.kind === 'confirm' ? `confirm ${t.idx}` : 'initial', i + 1, a.run_id, a.status ?? '', a.verdict ?? '', a.final ?? '',
            m.p95_ms !== undefined ? r2(m.p95_ms) : '', m.error_rate ?? '', m.str ?? '', m.achieved_rps !== undefined ? r2(m.achieved_rps) : '',
            m.dropped_iterations ?? '', m.vus_max ?? '', a.pre_vus ?? '', a.max_vus ?? '', a.checkout_carts ?? '',
            [...(a.invalid_reasons ?? []), ...(a.review_reasons ?? [])].join('; '),
            a.decision ? `${a.decision.as}: ${a.decision.reason}` : '',
          ],
        });
      });
    }
  }
  rows.sort((x, y) => String(x.started).localeCompare(String(y.started)));
  const lines = [header.join(','), ...rows.map((r, i) => [i + 1, ...r.cells].map(csvCell).join(','))];
  await writeFile(LOG, `${lines.join('\n')}\n`);
}

async function save(state) {
  await writeJson(STATE, state);
  await writeLog(state);
}

async function loadState() {
  if (!existsSync(STATE)) fail('Kalibrasi belum dimulai. Jalankan: npm run calibrate -- start');
  return readJson(STATE);
}

async function start() {
  if (existsSync(STATE)) fail(`Kalibrasi sudah dimulai: ${STATE}. Hapus dulu dengan perintah delete bila ingin mengulang.`);
  const { cal } = await loadConfig();
  const frozen = {
    start_rps: Number(cal.start_rps ?? 10),
    factor: Number(cal.factor ?? 2),
    min_rps: Number(cal.min_rps ?? 1.25),
    duration: cal.duration ?? '3m',
    max_rps: cal.max_rps ?? null,
    workload: 'heavy',
    pattern: 'steady',
  };
  toSeconds(frozen.duration);
  const state = { created_at: new Date().toISOString(), frozen, status: 'RUNNING', mode: 'search', boundary: null, limitation: null, stop_reason: null, result: null, steps: [] };
  addStep(state, frozen.start_rps, 'initial');
  await mkdir(DIR, { recursive: true });
  await save(state);
  console.log(`Kalibrasi dimulai: kandidat awal ${frozen.start_rps} RPS, faktor ${frozen.factor}, minimum ${frozen.min_rps} RPS, durasi ${frozen.duration}, workload Heavy.`);
}

async function execute(state, step, test, cfg, cal) {
  const n = test.attempts.length + 1;
  const kind = test.kind === 'confirm' ? `confirm${test.idx}` : 'initial';
  let runId = `cal-s${String(step.n).padStart(2, '0')}-${test.deployment}-r${step.rps}-${kind}-a${n}`;
  if (existsSync(runDir(runId))) runId = `${runId}-${Date.now()}`;
  const dep = cfg.deployments[test.deployment];
  const durS = toSeconds(state.frozen.duration);
  const carts = checkoutCartsNeeded(step.rps, durS, 'heavy');
  const preVus = vuFormula(step.rps);
  const maxVus = preVus;

  const runArgs = [
    '--run-id', runId,
    '--deployment', test.deployment,
    '--workload', 'heavy',
    '--pattern', 'steady',
    '--rps', String(step.rps),
    '--duration', state.frozen.duration,
    '--base-url', dep.base_url,
    '--checkout-carts', String(carts),
    '--dataset-rps', String(step.rps),
  ];
  if (cfg.dataset_seed !== undefined) runArgs.push('--seed', String(cfg.dataset_seed));
  runArgs.push('--pre-vus', String(preVus), '--max-vus', String(maxVus));
  if (cfg.k6) runArgs.push('--k6', cfg.k6);

  const attempt = { run_id: runId, base_url: dep.base_url, pre_vus: preVus, max_vus: maxVus, checkout_carts: carts, dataset_rps: step.rps, started_at: new Date().toISOString() };
  test.attempts.push(attempt);
  test.status = 'RUNNING';
  await save(state);

  const label = test.kind === 'confirm' ? `confirmation ${test.idx + 1}/${CONFIRM_RUNS}` : STAGE[step.origin];
  console.log(`\n=== Kalibrasi langkah ${step.n} | ${label} | ${step.rps} RPS | ${test.deployment} | percobaan ${n} | ${runId}`);
  const code = await spawnRun(runArgs);
  attempt.exit_code = code;
  if (!(await ingest(attempt))) markInterrupted(attempt, `runner_gagal: exit ${code}`);
  applyTest(test, attempt);
  await save(state);
}

async function recover(state) {
  for (const step of state.steps) {
    for (const t of step.tests.filter((x) => x.status === 'RUNNING')) {
      const a = t.attempts.at(-1);
      if (!(await ingest(a))) markInterrupted(a, 'run_terputus');
      applyTest(t, a);
      console.log(`Memulihkan ${a.run_id}: ${a.final}${t.status === 'UNRESOLVED' ? ' -> UNRESOLVED' : ''}`);
    }
  }
  await save(state);
}

function currentTest(state) {
  const step = state.steps.at(-1);
  return { step, test: step.tests.find((t) => !DONE_TEST.includes(t.status)) };
}

async function run() {
  const state = await loadState();
  if (state.status !== 'RUNNING') {
    printStatus(state);
    return;
  }
  const { cfg, cal } = await loadConfig();
  const release = await acquireLock(LOCK, 'kalibrasi');
  await recover(state);
  const maxRuns = args['max-runs'] !== undefined ? Number(args['max-runs']) : Infinity;
  let runs = 0;
  let exitCode = 0;

  while (state.status === 'RUNNING') {
    const { step, test } = currentTest(state);
    if (!test) {
      advance(state);
      await save(state);
      continue;
    }
    if (test.status === 'REVIEW') {
      const a = test.attempts.at(-1);
      console.log(`\n${a.run_id} berstatus REVIEW: ${a.review_reasons.join('; ')}`);
      console.log('Periksa telemetri generator dan backend, lalu putuskan: npm run calibrate -- decide --as VALID|FAIL|INVALID --reason "alasan"');
      await notify(cfg, { title: `REVIEW: kalibrasi ${step.rps} RPS`, message: `${a.run_id}\n${a.review_reasons.join('; ')}\nRunner berhenti menunggu keputusan.`, tags: ['warning'], priority: 4 });
      exitCode = 3;
      break;
    }
    if (runs >= maxRuns) {
      console.log(`\nBatas --max-runs ${maxRuns} tercapai.`);
      break;
    }
    if (test.status === 'INVALID') console.log(`\nMengulang ${step.rps} RPS pada ${test.deployment} (percobaan ${invalidCount(test) + 1} dari maksimal ${MAX_INVALID}).`);
    await execute(state, step, test, cfg, cal);
    runs += 1;
    if (test.status === 'INVALID') {
      const a = test.attempts.at(-1);
      console.log(`\n${a.run_id} INVALID: ${a.invalid_reasons.join('; ')}`);
      console.log('Investigasi dan perbaiki penyebabnya (bila generator jenuh, tingkatkan kapasitas mesin load generator), lalu ulangi: npm run calibrate -- run');
      await notify(cfg, { title: `INVALID: kalibrasi ${step.rps} RPS`, message: `${a.run_id}\n${a.invalid_reasons.join('; ')}\nRunner berhenti. Percobaan ${invalidCount(test)} dari ${MAX_INVALID}.`, tags: ['rotating_light'], priority: 5 });
      exitCode = 3;
      break;
    }
    if (test.status === 'UNRESOLVED') {
      console.log(`\n${step.rps} RPS pada ${test.deployment} dinyatakan UNRESOLVED setelah ${MAX_INVALID} percobaan INVALID.`);
      await notify(cfg, { title: `UNRESOLVED: kalibrasi ${step.rps} RPS`, message: `${test.deployment}: ${MAX_INVALID} percobaan INVALID berturut-turut.`, tags: ['x'], priority: 4 });
    }
  }
  if (state.status === 'DONE') {
    const r = state.result;
    await notify(cfg, { title: 'Kalibrasi selesai', message: `RPS final: Light ${r.rps.light}, Medium ${r.rps.medium}, Heavy ${r.rps.heavy}.`, tags: ['checkered_flag'], priority: 4 });
  }
  if (state.status === 'STOPPED') {
    await notify(cfg, { title: 'Kalibrasi dihentikan', message: state.stop_reason, tags: ['no_entry'], priority: 5 });
  }
  release();
  printStatus(state);
  process.exit(exitCode);
}

async function retry() {
  const state = await loadState();
  const pid = await lockAlive(LOCK);
  if (pid) fail(`Runner kalibrasi masih berjalan (pid ${pid}). Hentikan dulu.`);
  if (typeof args.reason !== 'string' || !args.reason.trim()) fail('--reason wajib diisi');
  if (!['DONE', 'STOPPED'].includes(state.status)) fail(`Kalibrasi masih berstatus ${state.status}. Lanjutkan dengan: npm run calibrate -- run`);
  const step = state.steps.at(-1);
  if (Number(args.rps) !== step.rps) fail(`--rps harus sama dengan kandidat terakhir, yaitu ${step.rps}`);
  const tests = step.tests.filter((t) => t.status === 'UNRESOLVED');
  if (tests.length === 0) fail(`Tidak ada uji berstatus UNRESOLVED pada ${step.rps} RPS.`);
  state.history = [...(state.history ?? []), {
    reopened_at: new Date().toISOString(),
    reason: args.reason.trim(),
    rps: step.rps,
    tests: tests.map((t) => ({ deployment: t.deployment, kind: t.kind, idx: t.idx, status: t.status, attempts: t.attempts.length })),
    status: state.status,
    limitation: state.limitation,
    stop_reason: state.stop_reason,
    result: state.result,
  }];
  for (const t of tests) {
    t.invalid_offset = t.attempts.filter((a) => a.final === 'INVALID').length;
    t.status = 'PENDING';
  }
  step.lolos = null;
  state.status = 'RUNNING';
  state.mode = 'search';
  state.limitation = null;
  state.stop_reason = null;
  state.result = null;
  await save(state);
  console.log(`Kandidat ${step.rps} RPS dibuka kembali untuk ${tests.map((t) => t.deployment).join(', ')}. Percobaan sebelumnya tetap tersimpan.`);
  console.log('Lanjutkan dengan: npm run calibrate -- run');
}

async function decide() {
  const state = await loadState();
  const as = String(args.as ?? '').toUpperCase();
  if (!['VALID', 'FAIL', 'INVALID'].includes(as)) fail('--as wajib VALID, FAIL, atau INVALID');
  if (typeof args.reason !== 'string' || !args.reason.trim()) fail('--reason wajib diisi');
  const { test } = currentTest(state);
  if (!test || test.status !== 'REVIEW') fail('Tidak ada run kalibrasi berstatus REVIEW.');
  const a = test.attempts.at(-1);
  a.final = as === 'VALID' ? a.verdict : as;
  a.decision = { as, reason: args.reason.trim(), decided_at: new Date().toISOString() };
  await writeJson(join(runDir(a.run_id), 'decision.json'), { run_id: a.run_id, ...a.decision, status_kalibrasi: a.final });
  applyTest(test, a);
  await save(state);
  console.log(`${a.run_id} diputuskan ${as} -> ${a.final}. Status uji: ${test.status}.`);
  console.log(test.status === 'INVALID' ? 'Perbaiki penyebabnya, lalu: npm run calibrate -- run' : 'Lanjutkan dengan: npm run calibrate -- run');
}

async function remove() {
  const state = await loadState();
  const pid = await lockAlive(LOCK);
  if (pid) fail(`Runner kalibrasi masih berjalan (pid ${pid}). Hentikan dulu.`);
  const runIds = state.steps.flatMap((s) => s.tests.flatMap((t) => t.attempts.map((a) => a.run_id)));
  if (runIds.length > 0 && args.force !== true) fail(`Kalibrasi sudah memiliki ${runIds.length} run. Penghapusan ditolak. Gunakan --force untuk menghapus kalibrasi beserta seluruh run-nya.`);
  for (const id of runIds) rmSync(runDir(id), { recursive: true, force: true });
  rmSync(DIR, { recursive: true, force: true });
  console.log(`Kalibrasi dihapus${runIds.length ? ` beserta ${runIds.length} run` : ''}.`);
}

function printStatus(state) {
  const f = state.frozen;
  console.log(`\nKalibrasi | status ${state.status} | awal ${f.start_rps} RPS x${f.factor} | minimum ${f.min_rps} | durasi ${f.duration}${f.max_rps !== null ? ` | max ${f.max_rps}` : ''}`);
  const rows = [];
  for (const s of state.steps) {
    for (const t of s.tests) {
      const a = t.attempts.at(-1);
      const m = a?.metrics ?? {};
      rows.push({
        langkah: s.n,
        tahap: t.kind === 'confirm' ? `confirm ${t.idx}` : STAGE[s.origin],
        rps: s.rps,
        deployment: t.deployment,
        status: t.status,
        coba: t.attempts.length,
        p95_ms: m.p95_ms !== undefined ? r2(m.p95_ms) : '',
        error: m.error_rate ?? '',
        str: m.str ?? '',
        lolos: t.deployment === 'vm-l' && t.kind === 'initial' && s.lolos !== null ? s.lolos : '',
      });
    }
  }
  console.table(rows);
  if (state.boundary !== null) console.log(`Confirmed first-failure boundary: ${state.boundary} RPS`);
  if (state.limitation) console.log(`Keterbatasan pengukuran: ${state.limitation}`);
  console.log(`Himpunan kandidat layak F: [${feasibleSet(state).join(', ')}]`);
  if (state.status === 'STOPPED') console.log(`Kalibrasi dihentikan: ${state.stop_reason}`);
  if (state.result) {
    const r = state.result;
    console.log(`Indeks: k_min=${r.k.min}, k_light=${r.k.light}, k_medium=${r.k.medium}, k_heavy=${r.k.heavy} (n=${r.n})`);
    console.log(`RPS final -> Light: ${r.rps.light}, Medium: ${r.rps.medium}, Heavy: ${r.rps.heavy}`);
    console.log('Salin ketiga nilai ke rps di experiment.json dan catat di freeze register.');
  }
  console.log(`Calibration log: ${LOG}`);
}

async function status() {
  printStatus(await loadState());
}

const commands = { start, run, retry, status, decide, delete: remove };
if (!commands[command]) fail(`Perintah: ${COMMANDS.join(' | ')}`);
commands[command]().catch((err) => fail(err.message));
