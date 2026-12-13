import { spawn } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../database/lib/common.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const TX_SHARE = { light: 0.1, medium: 0.2, heavy: 0.5 };
export const HTTP_TIMEOUT_S = 10;
export const PEAK_FACTOR = { steady: 1, rampup: 1.5, spike: 2 };

export const CYCLE_SIZE = 200;

export function checkoutCartsNeeded(rps, durationS, workload) {
  return Math.ceil(rps * durationS * TX_SHARE[workload] - 1e-9) + Math.round(TX_SHARE[workload] * CYCLE_SIZE);
}

export function vuFormula(rps) {
  return Math.max(1, Math.ceil(rps * HTTP_TIMEOUT_S - 1e-9));
}

export function fail(msg) {
  console.error(msg);
  process.exit(1);
}

export function parseCommand(commands) {
  const argv = process.argv.slice(2);
  const i = argv.findIndex((a) => commands.includes(a));
  return { command: argv[i], args: parseArgs(argv.filter((_, j) => j !== i)) };
}

export function toSeconds(d) {
  const m = String(d).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) fail(`duration tidak valid: ${d}`);
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function writeJson(path, data) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, path);
}

export async function loadConfigFile(file) {
  const path = resolve(ROOT, String(file ?? 'experiment.json'));
  if (!existsSync(path)) fail(`File konfigurasi tidak ditemukan: ${path}. Salin experiment.example.json menjadi experiment.json lalu isi.`);
  return { path, cfg: await readJson(path) };
}

export function runDir(runId) {
  return join(ROOT, 'data', 'runs', runId);
}

export async function readResult(runId) {
  const file = join(runDir(runId), 'result.json');
  if (!existsSync(file)) return null;
  return readJson(file);
}

export function spawnRun(runArgs) {
  return new Promise((res) => {
    const child = spawn(process.execPath, ['runner/run.js', ...runArgs], { cwd: ROOT, env: process.env, stdio: 'inherit' });
    child.on('error', () => res(-1));
    child.on('close', (code) => res(code));
  });
}

export async function lockAlive(file) {
  if (!existsSync(file)) return null;
  const pid = Number(await readFile(file, 'utf8'));
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export async function acquireLock(file, label) {
  const pid = await lockAlive(file);
  if (pid) fail(`Runner ${label} masih berjalan (pid ${pid}).`);
  await writeFile(file, String(process.pid));
  const release = () => {
    try {
      unlinkSync(file);
    } catch {}
  };
  process.on('SIGINT', () => {
    release();
    process.exit(130);
  });
  return release;
}

export async function notify(cfg, { title, message, tags = [], priority = 3 }) {
  const topic = cfg?.notify_topic;
  if (!topic) return false;
  const server = String(cfg.notify_server ?? 'https://ntfy.sh').replace(/\/$/, '');
  try {
    const r = await fetch(`${server}/${encodeURIComponent(topic)}`, {
      method: 'POST',
      body: message,
      headers: { Title: title, Tags: tags.join(','), Priority: String(priority) },
      signal: AbortSignal.timeout(5000),
    });
    return r.ok;
  } catch {
    return false;
  }
}
