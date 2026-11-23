// Koneksi PostgreSQL (Cloud SQL). Satu pool per worker/instance, maksimal 5 koneksi (Subbab 3.3.3).
import pg from 'pg';

// BIGINT (int8) dan NUMERIC dikembalikan sebagai Number agar JSON ringkas.
// Aman karena ID < 2^53 dan harga disimpan dengan 2 desimal.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const config = {
  poolMax: Number(process.env.DB_POOL_MAX ?? 5),
  // Batas tunggu koneksi dari pool. Disamakan dengan timeout request k6 (10 detik, Subbab 3.3.4)
  // agar pool tidak memotong request lebih cepat daripada load generator.
  connectTimeoutMs: Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 10000),
};

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: config.poolMax,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: config.connectTimeoutMs,
});

pool.on('error', (err) => {
  // Error pada koneksi idle; dicatat tanpa menghentikan proses.
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), type: 'pool_error', message: err.message, code: err.code ?? null }) + '\n');
});
