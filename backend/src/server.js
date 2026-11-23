// Entry point. Jumlah worker ditentukan lewat env WORKERS (Subbab 3.2.3, 3.3.1):
//   VM-S = 1, VM-M = 2, VM-L = 4, Cloud Run = 1 (satu proses Node.js per instance).
// WORKERS > 1 memakai modul Cluster Node.js; WORKERS = 1 menjalankan satu proses tanpa cluster.
import cluster from 'node:cluster';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { pool, config } from './db.js';
import { log } from './log.js';

const PORT = Number(process.env.PORT ?? 8080);
const WORKERS = Math.max(1, Number(process.env.WORKERS ?? 1));

function startWorker() {
  const app = createApp();
  const server = serve({ fetch: app.fetch, port: PORT, hostname: '0.0.0.0' }, () => {
    log({ type: 'worker_start', port: PORT, workers: WORKERS, db_pool_max: config.poolMax, node: process.version });
  });

  const shutdown = (signal) => {
    log({ type: 'worker_stop', signal });
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (WORKERS > 1 && cluster.isPrimary) {
  log({ type: 'primary_start', workers: WORKERS, node: process.version });
  let shuttingDown = false;
  for (let i = 0; i < WORKERS; i += 1) cluster.fork();
  cluster.on('exit', (worker, code, signal) => {
    // Dicatat agar run yang terdampak dapat ditandai saat validasi.
    log({ type: 'worker_exit', worker_pid: worker.process.pid, code, signal });
    if (!shuttingDown) cluster.fork();
  });
  const stopAll = () => {
    shuttingDown = true;
    for (const w of Object.values(cluster.workers)) w?.process.kill('SIGTERM');
  };
  process.on('SIGTERM', stopAll);
  process.on('SIGINT', stopAll);
} else {
  startWorker();
}
