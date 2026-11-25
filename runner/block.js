import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, unlinkSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, prng } from '../database/lib/common.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COMMANDS = ['plan', 'run', 'status', 'decide', 'delete'];
const argv = process.argv.slice(2);
const commandIndex = argv.findIndex((a) => COMMANDS.includes(a));
const command = argv[commandIndex];
const args = parseArgs(argv.filter((_, i) => i !== commandIndex));

const DEPLOYMENTS = ['vm-s', 'vm-m', 'vm-l', 'cloudrun'];
const VMS = ['vm-s', 'vm-m', 'vm-l'];
const WORKLOADS = ['light', 'medium', 'heavy'];
const TX_SHARE = { light: 0.1, medium: 0.2, heavy: 0.5 };
const BLOCKS = 5;
const MAX_INVALID = 3;
const FINAL = ['VALID', 'UNRESOLVED', 'SKIPPED'];

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function toSeconds(d) {
  const m = String(d).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) fail(`duration tidak valid: ${d}`);
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function writeJson(path, data) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, path);
}

async function loadConfig() {
  const path = resolve(ROOT, String(args.config ?? 'experiment.json'));
  if (!existsSync(path)) fail(`File konfigurasi tidak ditemukan: ${path}. Salin experiment.example.json menjadi experiment.json lalu isi.`);
  const cfg = await readJson(path);
  for (const w of WORKLOADS) if (!(Number(cfg.rps?.[w]) > 0)) fail(`rps.${w} belum diisi di ${path}`);
  if (!cfg.duration) fail(`duration belum diisi di ${path}`);
  if (!(Number(cfg.checkout_carts) > 0)) fail(`checkout_carts belum diisi di ${path}`);
  return { path, cfg };
}

function phaseDir(phase) {
  return join(ROOT, 'data', 'blocks', phase);
}

function stateFile(phase) {
  return join(phaseDir(phase), 'state.json');
}

function key(c) {
  return `${c.deployment}|${c.workload}|${c.pattern}`;
}

function shuffle(list, rnd) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd.next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function requireVm() {
  const vm = String(args.vm ?? '');
  if (!VMS.includes(vm)) fail(`--vm wajib diisi salah satu dari: ${VMS.join(', ')}`);
  return vm;
}

async function plan() {
  const kind = String(args.phase ?? '');
  const { path, cfg } = await loadConfig();
  let phase;
  let conditions;
  let vm = null;
  if (kind === 'steady') {
    phase = 'steady';
    conditions = DEPLOYMENTS.flatMap((d) => WORKLOADS.map((w) => ({ deployment: d, workload: w, pattern: 'steady' })));
  } else if (kind === 'dynamic') {
    vm = requireVm();
    phase = 'dynamic';
    conditions = [vm, 'cloudrun'].flatMap((d) => ['rampup', 'spike'].map((p) => ({ deployment: d, workload: 'heavy', pattern: p })));
  } else if (kind === 'escalation') {
    vm = requireVm();
    phase = `escalation-${vm}`;
    conditions = ['rampup', 'spike'].map((p) => ({ deployment: vm, workload: 'heavy', pattern: p }));
  } else {
    fail('--phase wajib diisi: steady, dynamic, atau escalation');
  }

  if (existsSync(stateFile(phase))) fail(`Rencana ${phase} sudah ada: ${stateFile(phase)}. Rencana tidak boleh dibuat ulang.`);

  for (const d of new Set(conditions.map((c) => c.deployment))) {
    if (!cfg.deployments?.[d]?.base_url) fail(`deployments.${d}.base_url belum diisi di ${path}`);
  }

  const durS = toSeconds(cfg.duration);
  for (const c of conditions) {
    const need = Math.ceil(cfg.rps[c.workload] * durS * TX_SHARE[c.workload]) + 1;
    if (cfg.checkout_carts < need) fail(`checkout_carts ${cfg.checkout_carts} kurang untuk ${key(c)} (butuh ${need})`);
  }

  const seed = args.seed !== undefined ? Number(args.seed) >>> 0 : randomInt(1, 2 ** 31 - 1);
  const rnd = prng(seed);
  const entries = [];
  for (let b = 1; b <= BLOCKS; b += 1) {
    shuffle(conditions, rnd).forEach((c, i) => {
      entries.push({ block: b, position: i + 1, key: key(c), ...c, rps: Number(cfg.rps[c.workload]), status: 'PENDING', attempts: [] });
    });
  }

  const state = {
    phase,
    kind,
    comparator_vm: vm,
    seed,
    blocks: BLOCKS,
    max_invalid: MAX_INVALID,
    created_at: new Date().toISOString(),
    frozen: {
      duration: cfg.duration,
      checkout_carts: Number(cfg.checkout_carts),
      dataset_seed: cfg.dataset_seed ?? null,
      pre_vus: cfg.pre_vus ?? null,
      max_vus: cfg.max_vus ?? null,
      rps: cfg.rps,
    },
    entries,
  };
  await mkdir(phaseDir(phase), { recursive: true });
  await writeJson(stateFile(phase), state);
  console.log(`Rencana ${phase} dibuat dengan seed ${seed}: ${entries.length} slot (${BLOCKS} blok x ${conditions.length} kondisi).`);
  printTable(state);
}

async function loadState() {
  const phase = String(args.phase ?? '');
  if (!phase) fail('--phase wajib diisi (contoh: steady, dynamic, escalation-vm-m)');
  if (!existsSync(stateFile(phase))) fail(`Rencana ${phase} belum dibuat. Jalankan: npm run block -- plan --phase ...`);
  return readJson(stateFile(phase));
}

function invalidCount(entry) {
  return entry.attempts.filter((a) => a.final === 'INVALID').length;
}

function applyOutcome(state, entry, attempt) {
  if (attempt.final === 'VALID') {
    entry.status = 'VALID';
    entry.run_id = attempt.run_id;
    entry.verdict = attempt.verdict ?? null;
    return;
  }
  if (attempt.final === 'REVIEW') {
    entry.status = 'REVIEW';
    return;
  }
  if (invalidCount(entry) >= state.max_invalid) {
    entry.status = 'UNRESOLVED';
    for (const e of state.entries) {
      if (e !== entry && e.key === entry.key && e.status === 'PENDING') e.status = 'SKIPPED';
    }
    return;
  }
  entry.status = 'INVALID';
}

async function ingest(attempt) {
  const file = join(ROOT, 'data', 'runs', attempt.run_id, 'result.json');
  if (!existsSync(file)) return false;
  const r = await readJson(file);
  attempt.status = r.status;
  attempt.final = r.status;
  attempt.verdict = r.verdict ?? null;
  attempt.invalid_reasons = r.invalid_reasons ?? [];
  attempt.review_reasons = r.review_reasons ?? [];
  attempt.finished_at = new Date().toISOString();
  return true;
}

function spawnRun(runArgs) {
  return new Promise((res) => {
    const child = spawn(process.execPath, ['runner/run.js', ...runArgs], { cwd: ROOT, env: process.env, stdio: 'inherit' });
    child.on('error', () => res(-1));
    child.on('close', (code) => res(code));
  });
}

async function execute(state, entry, cfg) {
  const n = entry.attempts.length + 1;
  let runId = `${state.phase}-b${entry.block}-${entry.deployment}-${entry.workload}-${entry.pattern}-a${n}`;
  if (existsSync(join(ROOT, 'data', 'runs', runId))) runId = `${runId}-${Date.now()}`;
  const dep = cfg.deployments?.[entry.deployment];
  if (!dep?.base_url) fail(`deployments.${entry.deployment}.base_url belum diisi`);

  const f = state.frozen;
  const runArgs = [
    '--run-id', runId,
    '--deployment', entry.deployment,
    '--workload', entry.workload,
    '--pattern', entry.pattern,
    '--rps', String(entry.rps),
    '--duration', f.duration,
    '--base-url', dep.base_url,
    '--checkout-carts', String(f.checkout_carts),
  ];
  if (f.dataset_seed !== null) runArgs.push('--seed', String(f.dataset_seed));
  if (f.pre_vus !== null) runArgs.push('--pre-vus', String(f.pre_vus));
  if (f.max_vus !== null) runArgs.push('--max-vus', String(f.max_vus));
  if (dep.instance_count_cmd) runArgs.push('--instance-count-cmd', dep.instance_count_cmd);
  if (cfg.zero_wait_timeout_s) runArgs.push('--zero-wait-timeout', String(cfg.zero_wait_timeout_s));
  if (cfg.k6) runArgs.push('--k6', cfg.k6);

  const attempt = { attempt: n, run_id: runId, base_url: dep.base_url, started_at: new Date().toISOString() };
  entry.attempts.push(attempt);
  entry.status = 'RUNNING';
  await writeJson(stateFile(state.phase), state);

  console.log(`\n=== ${state.phase} blok ${entry.block}/${state.blocks} posisi ${entry.position} | ${entry.key} | rps ${entry.rps} | percobaan ${n} | ${runId}`);
  const code = await spawnRun(runArgs);
  attempt.exit_code = code;
  if (!(await ingest(attempt))) {
    attempt.status = 'INVALID';
    attempt.final = 'INVALID';
    attempt.invalid_reasons = [`runner_gagal: exit ${code}`];
    attempt.finished_at = new Date().toISOString();
  }
  applyOutcome(state, entry, attempt);
  await writeJson(stateFile(state.phase), state);
  return attempt;
}

async function recover(state) {
  for (const entry of state.entries.filter((e) => e.status === 'RUNNING')) {
    const attempt = entry.attempts.at(-1);
    if (!(await ingest(attempt))) {
      attempt.status = 'INVALID';
      attempt.final = 'INVALID';
      attempt.invalid_reasons = ['run_terputus'];
      attempt.finished_at = new Date().toISOString();
    }
    applyOutcome(state, entry, attempt);
    console.log(`Memulihkan ${attempt.run_id}: ${attempt.final}${entry.status === 'UNRESOLVED' ? ' -> UNRESOLVED' : ''}`);
  }
  await writeJson(stateFile(state.phase), state);
}

async function acquireLock(phase) {
  const file = join(phaseDir(phase), 'runner.lock');
  if (existsSync(file)) {
    const pid = Number(await readFile(file, 'utf8'));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) fail(`Runner ${phase} masih berjalan (pid ${pid}).`);
  }
  await writeFile(file, String(process.pid));
  const release = () => {
    try {
      unlinkSync(file);
    } catch {}
  };
  return release;
}

async function runPhase() {
  const state = await loadState();
  const { cfg } = await loadConfig();
  const release = await acquireLock(state.phase);
  process.on('SIGINT', () => {
    release();
    process.exit(130);
  });
  await recover(state);

  const untilBlock = args['until-block'] !== undefined ? Number(args['until-block']) : state.blocks;
  const maxRuns = args['max-runs'] !== undefined ? Number(args['max-runs']) : Infinity;
  let runs = 0;
  let exitCode = 0;

  while (true) {
    const entry = state.entries.find((e) => !FINAL.includes(e.status));
    if (!entry) {
      console.log(`\nSemua slot ${state.phase} selesai.`);
      break;
    }
    if (entry.block > untilBlock) {
      console.log(`\nBlok ${untilBlock} selesai. Lanjutkan dengan: npm run block -- run --phase ${state.phase}`);
      break;
    }
    if (entry.status === 'REVIEW') {
      const a = entry.attempts.at(-1);
      console.log(`\n${a.run_id} berstatus REVIEW: ${a.review_reasons.join('; ')}`);
      console.log(`Periksa hasilnya, lalu putuskan: npm run block -- decide --phase ${state.phase} --as VALID|INVALID --reason "alasan"`);
      exitCode = 3;
      break;
    }
    if (runs >= maxRuns) {
      console.log(`\nBatas --max-runs ${maxRuns} tercapai.`);
      break;
    }
    if (entry.status === 'INVALID') {
      console.log(`\nMengulang ${entry.key} blok ${entry.block} (percobaan ${entry.attempts.length + 1} dari maksimal ${state.max_invalid}).`);
    }
    const attempt = await execute(state, entry, cfg);
    runs += 1;
    if (entry.status === 'INVALID') {
      console.log(`\n${attempt.run_id} INVALID: ${attempt.invalid_reasons.join('; ')}`);
      console.log(`Investigasi dan perbaiki penyebabnya, lalu ulangi: npm run block -- run --phase ${state.phase}`);
      exitCode = 3;
      break;
    }
    if (entry.status === 'UNRESOLVED') {
      console.log(`\n${entry.key} dinyatakan UNRESOLVED setelah ${state.max_invalid} percobaan INVALID. Slot berikutnya untuk kondisi ini dilewati.`);
    }
  }
  release();
  printTable(state);
  process.exit(exitCode);
}

async function decide() {
  const state = await loadState();
  const as = String(args.as ?? '').toUpperCase();
  if (!['VALID', 'INVALID'].includes(as)) fail('--as wajib VALID atau INVALID');
  if (typeof args.reason !== 'string' || !args.reason.trim()) fail('--reason wajib diisi');
  const entry = state.entries.find((e) => e.status === 'REVIEW');
  if (!entry) fail(`Tidak ada slot berstatus REVIEW di ${state.phase}.`);
  const attempt = entry.attempts.at(-1);
  attempt.final = as;
  attempt.decision = { as, reason: args.reason.trim(), decided_at: new Date().toISOString() };
  await writeJson(join(ROOT, 'data', 'runs', attempt.run_id, 'decision.json'), { run_id: attempt.run_id, ...attempt.decision });
  applyOutcome(state, entry, attempt);
  await writeJson(stateFile(state.phase), state);
  console.log(`${attempt.run_id} diputuskan ${as}. Status slot: ${entry.status}.`);
  if (entry.status === 'INVALID') console.log(`Perbaiki penyebabnya, lalu: npm run block -- run --phase ${state.phase}`);
  else console.log(`Lanjutkan dengan: npm run block -- run --phase ${state.phase}`);
}

function printTable(state) {
  const only = args.block !== undefined ? Number(args.block) : null;
  const rows = state.entries.filter((e) => only === null || e.block === only).map((e) => ({
    blok: e.block,
    pos: e.position,
    kondisi: e.key,
    rps: e.rps,
    status: e.status,
    coba: e.attempts.length,
    verdict: e.verdict ?? '',
    run_id: e.run_id ?? e.attempts.at(-1)?.run_id ?? '',
  }));
  console.table(rows);
  const byKey = {};
  for (const e of state.entries) {
    byKey[e.key] ??= { kondisi: e.key, valid: 0, pass: 0, unresolved: false };
    if (e.status === 'VALID') byKey[e.key].valid += 1;
    if (e.verdict === 'PASS') byKey[e.key].pass += 1;
    if (e.status === 'UNRESOLVED') byKey[e.key].unresolved = true;
  }
  console.table(Object.values(byKey));
}

async function remove() {
  const state = await loadState();
  if (args.seed === undefined || args.seed === true) fail(`--seed wajib diisi sebagai konfirmasi. Lihat seed dengan: npm run block -- status --phase ${state.phase}`);
  if (Number(args.seed) >>> 0 !== state.seed) fail(`Seed tidak cocok. Seed rencana ${state.phase} adalah ${state.seed}.`);
  const lock = join(phaseDir(state.phase), 'runner.lock');
  if (existsSync(lock)) {
    const pid = Number(await readFile(lock, 'utf8'));
    try {
      process.kill(pid, 0);
      fail(`Runner ${state.phase} masih berjalan (pid ${pid}). Hentikan dulu.`);
    } catch {}
  }
  const runIds = state.entries.flatMap((e) => e.attempts.map((a) => a.run_id));
  if (runIds.length > 0 && args.force !== true) {
    fail(`Rencana ${state.phase} sudah memiliki ${runIds.length} run. Penghapusan ditolak. Gunakan --force untuk menghapus rencana beserta seluruh run-nya.`);
  }
  for (const id of runIds) rmSync(join(ROOT, 'data', 'runs', id), { recursive: true, force: true });
  rmSync(phaseDir(state.phase), { recursive: true, force: true });
  console.log(`Rencana ${state.phase} (seed ${state.seed}) dihapus${runIds.length ? ` beserta ${runIds.length} run` : ''}.`);
}

async function status() {
  const state = await loadState();
  console.log(`Fase ${state.phase} | seed ${state.seed} | dibuat ${state.created_at}`);
  printTable(state);
}

const commands = { plan, run: runPhase, decide, status, delete: remove };
if (!commands[command]) fail(`Perintah: ${COMMANDS.join(' | ')}`);
commands[command]().catch((err) => fail(err.message));
