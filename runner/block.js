import { randomInt } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { prng } from '../database/lib/common.js';
import { ROOT, fail, parseCommand, toSeconds, readJson, writeJson, loadConfigFile, readResult, spawnRun, lockAlive, acquireLock, vuFormula, checkoutCartsNeeded, notify } from './lib.js';

const COMMANDS = ['plan', 'run', 'status', 'decide', 'delete'];
const { command, args } = parseCommand(COMMANDS);

const DEPLOYMENTS = ['vm-s', 'vm-m', 'vm-l', 'cloudrun'];
const VMS = ['vm-s', 'vm-m', 'vm-l'];
const WORKLOADS = ['light', 'medium', 'heavy'];
const BLOCKS = 5;
const MAX_INVALID = 3;
const FINAL = ['VALID', 'UNRESOLVED', 'SKIPPED'];

async function loadConfig() {
  const { path, cfg } = await loadConfigFile(args.config);
  for (const w of WORKLOADS) if (!(Number(cfg.rps?.[w]) > 0)) fail(`rps.${w} belum diisi di ${path}`);
  if (!cfg.duration) fail(`duration belum diisi di ${path}`);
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

function requireWorkload() {
  const w = String(args.workload ?? 'heavy');
  if (!WORKLOADS.includes(w)) fail(`--workload harus salah satu dari: ${WORKLOADS.join(', ')}`);
  return w;
}

function requireWorkloads() {
  if (args.workload === undefined) return WORKLOADS;
  const list = String(args.workload).split(',').map((w) => w.trim());
  for (const w of list) if (!WORKLOADS.includes(w)) fail(`--workload harus berisi salah satu atau beberapa dari: ${WORKLOADS.join(', ')}`);
  return WORKLOADS.filter((w) => list.includes(w));
}

function requireLabel() {
  if (args.label === undefined) return '';
  const label = String(args.label);
  if (!/^[a-z][a-z0-9]*$/.test(label)) fail('--label hanya boleh berisi huruf kecil dan angka, diawali huruf');
  return `-${label}`;
}

async function plan() {
  const kind = String(args.phase ?? '');
  const { path, cfg } = await loadConfig();
  let phase;
  let conditions;
  let vm = null;
  let workload = null;
  if (kind === 'steady') {
    phase = 'steady';
    conditions = DEPLOYMENTS.flatMap((d) => requireWorkloads().map((w) => ({ deployment: d, workload: w, pattern: 'steady' })));
  } else if (kind === 'dynamic') {
    vm = requireVm();
    workload = requireWorkload();
    phase = workload === 'heavy' ? 'dynamic' : `dynamic-${workload}`;
    conditions = [vm, 'cloudrun'].flatMap((d) => ['rampup', 'spike'].map((p) => ({ deployment: d, workload, pattern: p })));
  } else if (kind === 'escalation') {
    vm = requireVm();
    workload = requireWorkload();
    phase = workload === 'heavy' ? `escalation-${vm}` : `escalation-${vm}-${workload}`;
    conditions = ['rampup', 'spike'].map((p) => ({ deployment: vm, workload, pattern: p }));
  } else {
    fail('--phase wajib diisi: steady, dynamic, atau escalation');
  }

  phase = `${phase}${requireLabel()}`;

  if (existsSync(stateFile(phase))) fail(`Rencana ${phase} sudah ada: ${stateFile(phase)}. Rencana tidak boleh dibuat ulang.`);

  for (const d of new Set(conditions.map((c) => c.deployment))) {
    if (!cfg.deployments?.[d]?.base_url) fail(`deployments.${d}.base_url belum diisi di ${path}`);
  }

  const durS = toSeconds(cfg.duration);
  const checkoutCarts = Math.max(...WORKLOADS.map((w) => checkoutCartsNeeded(Number(cfg.rps[w]), durS, w)));
  const datasetRps = 2 * Number(cfg.rps.heavy);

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
    dynamic_workload: workload,
    seed,
    blocks: BLOCKS,
    max_invalid: MAX_INVALID,
    created_at: new Date().toISOString(),
    frozen: {
      duration: cfg.duration,
      checkout_carts: checkoutCarts,
      dataset_rps: datasetRps,
      dataset_seed: cfg.dataset_seed ?? null,
      vus: vuFormula(2 * Number(cfg.rps.heavy)),
      rps: cfg.rps,
    },
    entries,
  };
  await mkdir(phaseDir(phase), { recursive: true });
  await writeJson(stateFile(phase), state);
  console.log(`Rencana ${phase} dibuat dengan seed ${seed}: ${entries.length} slot (${BLOCKS} blok x ${conditions.length} kondisi).`);
  console.log(`VU = ${state.frozen.vus} (Persamaan 3.1 dengan R = 2 x RPS Heavy ${cfg.rps.heavy})`);
  console.log(`Dataset: pengguna ${state.frozen.vus}, transaction-ready cart ${checkoutCarts}`);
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
    entry.verdict = attempt.decision?.verdict ?? attempt.verdict ?? null;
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
  const r = await readResult(attempt.run_id);
  if (!r) return false;
  attempt.status = r.status;
  attempt.final = r.status;
  attempt.verdict = r.verdict ?? null;
  attempt.invalid_reasons = r.invalid_reasons ?? [];
  attempt.review_reasons = r.review_reasons ?? [];
  attempt.finished_at = new Date().toISOString();
  return true;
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
    '--dataset-rps', String(f.dataset_rps),
  ];
  if (f.dataset_seed !== null) runArgs.push('--seed', String(f.dataset_seed));
  runArgs.push('--pre-vus', String(f.vus), '--max-vus', String(f.vus));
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

async function runPhase() {
  const state = await loadState();
  const { cfg } = await loadConfig();
  const release = await acquireLock(join(phaseDir(state.phase), 'runner.lock'), state.phase);
  await recover(state);

  const untilBlock = args['until-block'] !== undefined ? Number(args['until-block']) : state.blocks;
  const maxRuns = args['max-runs'] !== undefined ? Number(args['max-runs']) : Infinity;
  let runs = 0;
  let exitCode = 0;

  while (true) {
    const entry = state.entries.find((e) => !FINAL.includes(e.status));
    if (!entry) {
      console.log(`\nSemua slot ${state.phase} selesai.`);
      const valid = state.entries.filter((e) => e.status === 'VALID').length;
      const unresolved = state.entries.filter((e) => e.status === 'UNRESOLVED').length;
      await notify(cfg, { title: `Fase ${state.phase} selesai`, message: `${valid}/${state.entries.length} slot VALID, ${unresolved} kondisi UNRESOLVED.`, tags: ['checkered_flag'], priority: 4 });
      break;
    }
    if (entry.block > untilBlock) {
      console.log(`\nBlok ${untilBlock} selesai. Lanjutkan dengan: npm run block -- run --phase ${state.phase}`);
      break;
    }
    if (entry.status === 'REVIEW') {
      const a = entry.attempts.at(-1);
      console.log(`\n${a.run_id} berstatus REVIEW: ${a.review_reasons.join('; ')}`);
      console.log(`Periksa hasilnya, lalu putuskan: npm run block -- decide --phase ${state.phase} --as VALID|FAIL|INVALID --reason "alasan"`);
      await notify(cfg, { title: `REVIEW: ${state.phase} blok ${entry.block}`, message: `${a.run_id}\n${a.review_reasons.join('; ')}\nRunner berhenti menunggu keputusan.`, tags: ['warning'], priority: 4 });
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
      await notify(cfg, { title: `INVALID: ${state.phase} blok ${entry.block}`, message: `${attempt.run_id}\n${attempt.invalid_reasons.join('; ')}\nRunner berhenti. Percobaan ${entry.attempts.length} dari ${state.max_invalid}.`, tags: ['rotating_light'], priority: 5 });
      exitCode = 3;
      break;
    }
    if (entry.status === 'UNRESOLVED') {
      console.log(`\n${entry.key} dinyatakan UNRESOLVED setelah ${state.max_invalid} percobaan INVALID. Slot berikutnya untuk kondisi ini dilewati.`);
      await notify(cfg, { title: `UNRESOLVED: ${entry.key}`, message: `${state.phase} blok ${entry.block}: ${state.max_invalid} percobaan INVALID berturut-turut. Runner melanjutkan ke slot berikutnya.`, tags: ['x'], priority: 4 });
    }
    const blockEntries = state.entries.filter((e) => e.block === entry.block);
    if (blockEntries.every((e) => FINAL.includes(e.status))) {
      const valid = blockEntries.filter((e) => e.status === 'VALID');
      const pass = valid.filter((e) => e.verdict === 'PASS').length;
      await notify(cfg, { title: `Blok ${entry.block}/${state.blocks} ${state.phase} selesai`, message: `${valid.length}/${blockEntries.length} VALID, ${pass} PASS.`, tags: ['white_check_mark'], priority: 3 });
    }
  }
  release();
  printTable(state);
  process.exit(exitCode);
}

async function decide() {
  const state = await loadState();
  const as = String(args.as ?? '').toUpperCase();
  if (!['VALID', 'FAIL', 'INVALID'].includes(as)) fail('--as wajib VALID, FAIL, atau INVALID');
  if (typeof args.reason !== 'string' || !args.reason.trim()) fail('--reason wajib diisi');
  const entry = state.entries.find((e) => e.status === 'REVIEW');
  if (!entry) fail(`Tidak ada slot berstatus REVIEW di ${state.phase}.`);
  const attempt = entry.attempts.at(-1);
  attempt.final = as === 'INVALID' ? 'INVALID' : 'VALID';
  attempt.decision = { as, verdict: as === 'FAIL' ? 'FAIL' : as === 'VALID' ? attempt.verdict : null, reason: args.reason.trim(), decided_at: new Date().toISOString() };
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
  const pid = await lockAlive(join(phaseDir(state.phase), 'runner.lock'));
  if (pid) fail(`Runner ${state.phase} masih berjalan (pid ${pid}). Hentikan dulu.`);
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
  console.log(`Fase ${state.phase} | seed ${state.seed} | VU ${state.frozen.vus} | dibuat ${state.created_at}`);
  printTable(state);
}

const commands = { plan, run: runPhase, decide, status, delete: remove };
if (!commands[command]) fail(`Perintah: ${COMMANDS.join(' | ')}`);
commands[command]().catch((err) => fail(err.message));
