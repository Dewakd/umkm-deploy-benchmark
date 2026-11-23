// Verifikasi database.
//   node database/verify.js              -> pemeriksaan baseline sebelum run (Subbab 3.4.4, 3.6.3)
//   node database/verify.js --post-run   -> integritas transaksi setelah run (untuk STR, Persamaan 2.3)
// Opsi: --manifest <path> (default data/manifest/baseline.json), --out <file.json>
// Exit code 1 bila pemeriksaan gagal.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { connect, parseArgs } from './lib/common.js';

const args = parseArgs();
const manifestPath = resolve(process.cwd(), args.manifest ?? 'data/manifest/baseline.json');

async function one(client, sql, params = []) {
  return (await client.query(sql, params)).rows[0];
}

async function baselineCheck(client, m) {
  const issues = [];
  const counts = await one(
    client,
    `SELECT (SELECT count(*) FROM categories)::int AS categories,
            (SELECT count(*) FROM products)::int AS products,
            (SELECT count(*) FROM inventory)::int AS inventory,
            (SELECT count(*) FROM users)::int AS users,
            (SELECT count(*) FROM carts)::int AS carts,
            (SELECT count(*) FROM carts WHERE status = 'active')::int AS carts_active,
            (SELECT count(*) FROM carts WHERE status = 'checked_out')::int AS carts_checked_out,
            (SELECT count(*) FROM cart_items)::int AS cart_items,
            (SELECT count(*) FROM orders)::int AS orders,
            (SELECT count(*) FROM order_items)::int AS order_items,
            (SELECT COALESCE(sum(stock_quantity), 0)::bigint FROM inventory) AS stock_total`,
  );
  for (const [k, v] of Object.entries(m.counts)) {
    if (Number(counts[k]) !== Number(v)) issues.push(`${k}: diharapkan ${v}, ditemukan ${counts[k]}`);
  }

  const stockRows = (await client.query('SELECT product_id, stock_quantity FROM inventory ORDER BY product_id')).rows;
  const stockDiff = stockRows.filter((r) => r.stock_quantity !== m.baseline_stock[r.product_id - 1]).length;
  if (stockDiff) issues.push(`stok berbeda dari baseline pada ${stockDiff} produk`);

  const partial = await one(client, 'SELECT count(*)::int AS n FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.order_id)');
  if (partial.n) issues.push(`${partial.n} pesanan tanpa order_items (data parsial)`);

  const readyCarts = await one(
    client,
    `SELECT count(*)::int AS n FROM carts c
      WHERE c.cart_id BETWEEN $1 AND $2 AND c.status = 'active'
        AND EXISTS (SELECT 1 FROM cart_items ci WHERE ci.cart_id = c.cart_id)`,
    [m.checkout_carts.first, m.checkout_carts.last],
  );
  const expectedReady = m.checkout_carts.last - m.checkout_carts.first + 1;
  if (readyCarts.n !== expectedReady) issues.push(`cart checkout siap: diharapkan ${expectedReady}, ditemukan ${readyCarts.n}`);

  return { mode: 'baseline', ok: issues.length === 0, fingerprint: m.fingerprint, counts, checkout_carts_ready: readyCarts.n, issues };
}

async function postRunCheck(client, m) {
  const lastBaselineOrder = m.orders.last;

  // Pesanan baru: harus punya item, subtotal = qty x harga, total = jumlah subtotal,
  // cart berstatus checked_out, dan satu cart hanya menghasilkan satu pesanan.
  const orders = (
    await client.query(
      `SELECT o.order_id, o.cart_id, o.total_amount, c.status AS cart_status,
              count(oi.order_item_id)::int AS n_items,
              COALESCE(sum(oi.subtotal), 0) AS sum_subtotal,
              COALESCE(bool_and(oi.subtotal = oi.quantity * oi.unit_price), false) AS subtotals_ok,
              (SELECT count(*) FROM orders o2 WHERE o2.cart_id = o.cart_id)::int AS orders_per_cart
         FROM orders o
         JOIN carts c ON c.cart_id = o.cart_id
         LEFT JOIN order_items oi ON oi.order_id = o.order_id
        WHERE o.order_id > $1
        GROUP BY o.order_id, c.status`,
      [lastBaselineOrder],
    )
  ).rows;

  const invalid = [];
  for (const o of orders) {
    const why = [];
    if (o.n_items === 0) why.push('tanpa_item');
    if (!o.subtotals_ok) why.push('subtotal_tidak_sesuai');
    if (Math.round(o.sum_subtotal * 100) !== Math.round(o.total_amount * 100)) why.push('total_tidak_sesuai');
    if (o.cart_status !== 'checked_out') why.push('cart_belum_checked_out');
    if (o.orders_per_cart > 1) why.push('cart_ganda');
    if (why.length) invalid.push({ order_id: o.order_id, cart_id: o.cart_id, why });
  }

  // Rekonsiliasi stok: penurunan stok tiap produk = jumlah unit pada pesanan baru
  const sold = new Map(
    (
      await client.query(
        `SELECT oi.product_id, sum(oi.quantity)::bigint AS qty
           FROM order_items oi WHERE oi.order_id > $1 GROUP BY oi.product_id`,
        [lastBaselineOrder],
      )
    ).rows.map((r) => [r.product_id, Number(r.qty)]),
  );
  const stockRows = (await client.query('SELECT product_id, stock_quantity FROM inventory ORDER BY product_id')).rows;
  const stockMismatch = [];
  let negative = 0;
  for (const r of stockRows) {
    if (r.stock_quantity < 0) negative += 1;
    const expected = m.baseline_stock[r.product_id - 1] - (sold.get(r.product_id) ?? 0);
    if (r.stock_quantity !== expected) stockMismatch.push({ product_id: r.product_id, expected, actual: r.stock_quantity });
  }

  // Cart checkout yang berubah status tanpa pesanan menandakan perubahan parsial
  const orphanCarts = await one(
    client,
    `SELECT count(*)::int AS n FROM carts c
      WHERE c.cart_id BETWEEN $1 AND $2 AND c.status = 'checked_out'
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.cart_id = c.cart_id)`,
    [m.checkout_carts.first, m.checkout_carts.last],
  );

  const integrityOk = stockMismatch.length === 0 && negative === 0 && orphanCarts.n === 0;
  return {
    mode: 'post-run',
    ok: invalid.length === 0 && integrityOk,
    new_orders: orders.length,
    valid_orders: integrityOk ? orders.length - invalid.length : 0,
    invalid_orders: invalid,
    stock_mismatch: stockMismatch.slice(0, 50),
    stock_mismatch_count: stockMismatch.length,
    negative_stock_products: negative,
    carts_checked_out_without_order: orphanCarts.n,
    note: 'valid_orders = N_transaksi,valid pada Persamaan (2.3); N_transaksi,attempt diambil dari log checkout per Run ID.',
  };
}

async function main() {
  const m = JSON.parse(await readFile(manifestPath, 'utf8'));
  const client = connect();
  await client.connect();
  let result;
  try {
    result = args['post-run'] ? await postRunCheck(client, m) : await baselineCheck(client, m);
  } finally {
    await client.end();
  }
  const text = JSON.stringify(result, null, 2);
  if (args.out) {
    const out = resolve(process.cwd(), args.out);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, text);
  }
  console.log(text);
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
