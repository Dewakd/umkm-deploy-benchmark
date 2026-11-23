import pg from 'pg';

pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const config = {
  poolMax: Number(process.env.DB_POOL_MAX ?? 5),

  connectTimeoutMs: Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 10000),
};

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: config.poolMax,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: config.connectTimeoutMs,
});

pool.on('error', (err) => {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), type: 'pool_error', message: err.message, code: err.code ?? null }) + '\n');
});
