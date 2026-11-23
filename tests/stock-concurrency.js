import { connect } from '../database/lib/common.js';

const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
const db = connect();
await db.connect();

const PA = 1;
const PB = 2;
let failures = 0;
const check = (label, cond, detail = '') => {
  if (!cond) failures += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label} ${detail}`);
};

async function makeCarts(n, items) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const c = await db.query(`INSERT INTO carts (user_id, status) VALUES (1, 'active') RETURNING cart_id`);
    const cartId = c.rows[0].cart_id;
    for (const [pid, qty] of items) await db.query('INSERT INTO cart_items (cart_id, product_id, quantity) VALUES ($1, $2, $3)', [cartId, pid, qty]);
    ids.push(cartId);
  }
  return ids;
}
const setStock = (pid, s) => db.query('UPDATE inventory SET stock_quantity = $2 WHERE product_id = $1', [pid, s]);
const getStock = async (pid) => (await db.query('SELECT stock_quantity FROM inventory WHERE product_id = $1', [pid])).rows[0].stock_quantity;
const post = (cartId) =>
  fetch(`${BASE}/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-run-id': 'CONCURRENCY-TEST' },
    body: JSON.stringify({ cart_id: cartId }),
  }).then((r) => r.status);
async function ordersFor(cartIds) {
  const r = await db.query(
    `SELECT o.order_id, count(oi.order_item_id)::int AS n
       FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.order_id
      WHERE o.cart_id = ANY($1::bigint[]) GROUP BY o.order_id`,
    [cartIds],
  );
  return r.rows;
}

{
  const carts = await makeCarts(20, [[PA, 1]]);
  await setStock(PA, 5);
  const statuses = await Promise.all(carts.map(post));
  const ok = statuses.filter((s) => s === 201).length;
  const stock = await getStock(PA);
  const orders = await ordersFor(carts);
  check('S1 tepat 5 checkout berhasil', ok === 5, `(berhasil=${ok}, status=${JSON.stringify(statuses)})`);
  check('S1 stok akhir 0, tidak negatif', stock === 0, `(stok=${stock})`);
  check('S1 jumlah pesanan = jumlah berhasil, semua lengkap', orders.length === ok && orders.every((o) => o.n === 1), `(pesanan=${orders.length})`);
}

{
  const carts = await makeCarts(1, [[PA, 3]]);
  await setStock(PA, 2);
  const [status] = await Promise.all(carts.map(post));
  const stock = await getStock(PA);
  const orders = await ordersFor(carts);
  check('S2 checkout ditolak (409)', status === 409, `(status=${status})`);
  check('S2 stok tidak berubah', stock === 2, `(stok=${stock})`);
  check('S2 tidak ada pesanan parsial', orders.length === 0);
}

{
  const carts = await makeCarts(8, [[PA, 1], [PB, 1]]);
  await setStock(PA, 10);
  await setStock(PB, 3);
  const statuses = await Promise.all(carts.map(post));
  const ok = statuses.filter((s) => s === 201).length;
  const a = await getStock(PA);
  const b = await getStock(PB);
  const orders = await ordersFor(carts);
  check('S3 tepat 3 checkout berhasil', ok === 3, `(berhasil=${ok})`);
  check('S3 stok A = 7 dan B = 0', a === 7 && b === 0, `(A=${a}, B=${b})`);
  check('S3 setiap pesanan memuat 2 item, tanpa pesanan parsial', orders.length === ok && orders.every((o) => o.n === 2), `(pesanan=${orders.length})`);
}

{
  const [cart] = await makeCarts(1, [[PA, 1]]);
  await setStock(PA, 100);
  const statuses = await Promise.all(Array.from({ length: 10 }, () => post(cart)));
  const ok = statuses.filter((st) => st === 201).length;
  const stock = await getStock(PA);
  const orders = await ordersFor([cart]);
  check('S4 cart yang sama di-checkout 10x bersamaan, tepat 1 berhasil', ok === 1, `(berhasil=${ok}, status=${JSON.stringify(statuses)})`);
  check('S4 hanya 1 pesanan untuk cart tersebut', orders.length === 1, `(pesanan=${orders.length})`);
  check('S4 stok berkurang tepat 1 kali', stock === 99, `(stok=${stock})`);
}

{
  const [cart] = await makeCarts(1, [[PA, 1]]);
  const add = () =>
    fetch(`${BASE}/carts/${cart}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-run-id': 'CONCURRENCY-TEST' },
      body: JSON.stringify({ product_id: PB, quantity: 1 }),
    }).then((r) => r.status);
  const statuses = await Promise.all(Array.from({ length: 10 }, add));
  const rows = (await db.query('SELECT quantity FROM cart_items WHERE cart_id = $1 AND product_id = $2', [cart, PB])).rows;
  check('S5 10 tambah item bersamaan, semua berhasil', statuses.every((st) => st === 200 || st === 201), `(status=${JSON.stringify(statuses)})`);
  check('S5 produk yang sama tetap satu baris dengan jumlah 10', rows.length === 1 && rows[0].quantity === 10, `(baris=${rows.length}, jumlah=${rows.map((x) => x.quantity)})`);
}

await db.end();
console.log(failures ? `\n${failures} pemeriksaan gagal.` : '\nSemua pemeriksaan lulus. Jalankan `npm run db:reset` sebelum pengujian berikutnya.');
process.exit(failures ? 1 : 0);
