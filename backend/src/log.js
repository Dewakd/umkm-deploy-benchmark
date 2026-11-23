const LOG_REQUESTS = process.env.LOG_REQUESTS !== '0';

export function log(entry) {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry }) + '\n');
}

export function logRequest(entry) {
  if (LOG_REQUESTS) log({ type: 'req', ...entry });
}
