// Utilitas bersama untuk seed dan verifikasi.
import pg from 'pg';

pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export function connect() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL belum diatur (lihat .env.example).');
    process.exit(1);
  }
  return new pg.Client({ connectionString: process.env.DATABASE_URL });
}

// PRNG deterministik (mulberry32) agar dataset dapat dibentuk ulang dengan seed yang sama.
export function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
  };
}

// Membaca argumen CLI sederhana: --nama nilai atau --flag
export function parseArgs(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    out[key] = val;
  }
  return out;
}

// INSERT banyak baris sekaligus dalam beberapa batch (batas 65.535 parameter per query).
export async function insertMany(client, table, columns, rows) {
  if (rows.length === 0) return;
  const perRow = columns.length;
  const batch = Math.floor(60000 / perRow);
  for (let s = 0; s < rows.length; s += batch) {
    const chunk = rows.slice(s, s + batch);
    const params = [];
    const values = chunk.map((row, r) => {
      const ph = row.map((v, c) => {
        params.push(v);
        return `$${r * perRow + c + 1}`;
      });
      return `(${ph.join(',')})`;
    });
    await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${values.join(',')}`, params);
  }
}
