import http from 'node:http';
import cluster from 'node:cluster';

const PORT = Number(process.env.MOCK_PORT ?? 8090);
const WORKERS = Math.max(1, Number(process.env.MOCK_WORKERS ?? 1));
const DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 0);
const JITTER_MS = Number(process.env.MOCK_DELAY_JITTER_MS ?? 0);

const OK = JSON.stringify({ status: 'ok', mock: true });

function statusFor(method, url) {
  if (method === 'POST' && url.startsWith('/checkout')) return 201;
  if (method === 'POST' && /^\/carts\/\d+\/items/.test(url)) return 201;
  if (method === 'GET' || method === 'PATCH') return 200;
  return 404;
}

function start() {
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const status = statusFor(req.method, req.url);
      const delay = DELAY_MS + (JITTER_MS > 0 ? Math.random() * JITTER_MS : 0);
      const send = () => {
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(OK) });
        res.end(OK);
      };
      if (delay > 0) setTimeout(send, delay);
      else send();
    });
  });
  server.keepAliveTimeout = 65000;
  server.listen(PORT, '0.0.0.0', () => {
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), type: 'mock_start', port: PORT, delay_ms: DELAY_MS, jitter_ms: JITTER_MS, pid: process.pid }) + '\n');
  });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
  process.on('SIGINT', () => server.close(() => process.exit(0)));
}

if (WORKERS > 1 && cluster.isPrimary) {
  for (let i = 0; i < WORKERS; i += 1) cluster.fork();
  const stop = () => {
    for (const w of Object.values(cluster.workers)) w?.process.kill('SIGTERM');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else {
  start();
}
