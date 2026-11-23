// Application log dalam format JSON satu baris per kejadian.
// Cloud Logging (Cloud Run) dan Ops Agent (VM) dapat membaca format ini dari stdout.
const LOG_REQUESTS = process.env.LOG_REQUESTS !== '0';

export function log(entry) {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry }) + '\n');
}

export function logRequest(entry) {
  if (LOG_REQUESTS) log({ type: 'req', ...entry });
}
