import { connect, parseArgs } from './lib/common.js';

const args = parseArgs();
const quietS = Number(args.quiet ?? 10);
const timeoutS = Number(args.timeout ?? 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function busySessions(client) {
  const r = await client.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        AND (state IS DISTINCT FROM 'idle' OR state_change > now() - make_interval(secs => $1))`,
    [quietS],
  );
  return r.rows[0].n;
}

async function main() {
  const client = connect();
  await client.connect();
  const t0 = Date.now();
  let busy = await busySessions(client);
  while (busy > 0 && Date.now() - t0 < timeoutS * 1000) {
    await sleep(1000);
    busy = await busySessions(client);
  }
  await client.end();
  console.log(JSON.stringify({ ok: busy === 0, busy_sessions: busy, quiet_s: quietS, waited_s: Math.round((Date.now() - t0) / 1000) }));
  process.exit(busy === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
