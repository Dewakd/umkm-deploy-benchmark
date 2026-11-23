// Pembangkitan dataset sintetis yang dapat direproduksi (Subbab 3.4.4) sekaligus reset baseline.
//
// Contoh:
//   node database/seed.js --init                       # buat skema + isi baseline (default 5.000 cart checkout)
//   node database/seed.js                              # reset ke baseline yang sama
//   node database/seed.js --rps 80 --duration 180      # jumlah cart checkout dihitung dari kandidat RPS
//   node database/seed.js --checkout-carts 60000 --out data/manifest/final.json
//
// Jumlah cart checkout (transaction-ready) dari kandidat RPS:
//   N = ceil(R x durasi x proporsi Transactional x safety margin)
// Proporsi Transactional default 0,50 (Heavy), durasi default 180 detik (satu kandidat kalibrasi).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, prng, parseArgs, insertMany } from './lib/common.js';

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs();
const num = (k, env, def) => Number(args[k] ?? process.env[env] ?? def);

const P = {
  seed: num('seed', 'SEED', 20261123),
  products: num('products', 'PRODUCTS', 1000),
  users: num('users', 'USERS', 2000),
  historicOrders: num('historic-orders', 'HISTORIC_ORDERS', 2000),
  readCarts: num('read-carts', 'READ_CARTS', 500),
  mixedCarts: num('mixed-carts', 'MIXED_CARTS', 500),
  stockMargin: num('stock-margin', 'STOCK_MARGIN', 2), // stok = permintaan cart checkout x margin + base
  stockBase: num('stock-base', 'STOCK_BASE', 100),
};

if (args.rps) {
  const duration = Number(args.duration ?? 180);
  const txShare = Number(args['tx-share'] ?? 0.5);
  const margin = Number(args['cart-margin'] ?? 1.5);
  P.checkoutCarts = Math.ceil(Number(args.rps) * duration * txShare * margin);
  P.checkoutCartsBasis = { rps: Number(args.rps), duration, txShare, margin };
} else {
  P.checkoutCarts = num('checkout-carts', 'CHECKOUT_CARTS', 5000);
}
const outPath = resolve(process.cwd(), args.out ?? 'data/manifest/baseline.json');

// ---------- Data acuan ----------
const CATEGORIES = [
  'Fashion Pria', 'Fashion Wanita', 'Sepatu', 'Tas', 'Elektronik', 'Aksesoris HP', 'Komputer',
  'Rumah Tangga', 'Dapur', 'Kecantikan', 'Kesehatan', 'Makanan Ringan', 'Minuman', 'Olahraga',
  'Mainan', 'Buku', 'Alat Tulis', 'Otomotif', 'Hobi', 'Perlengkapan Bayi',
];
const NOUNS = [
  'Kaos', 'Kemeja', 'Celana', 'Jaket', 'Sepatu', 'Sandal', 'Tas', 'Dompet', 'Topi', 'Kacamata',
  'Headset', 'Charger', 'Kabel', 'Mouse', 'Keyboard', 'Lampu', 'Panci', 'Wajan', 'Botol', 'Gelas',
  'Sabun', 'Serum', 'Masker', 'Vitamin', 'Keripik', 'Kopi', 'Teh', 'Bola', 'Matras', 'Boneka',
  'Novel', 'Buku', 'Pulpen', 'Spidol', 'Helm', 'Sarung', 'Kerudung', 'Selimut', 'Bantal', 'Jam',
];
const ADJS = [
  'Premium', 'Basic', 'Original', 'Lokal', 'Polos', 'Motif', 'Mini', 'Jumbo', 'Klasik', 'Modern',
  'Ringan', 'Tahan Air', 'Anak', 'Dewasa', 'Hitam', 'Putih', 'Biru', 'Merah', 'Hijau', 'Cokelat',
];
const FIRST = ['Ayu', 'Budi', 'Citra', 'Dewa', 'Eka', 'Fajar', 'Gita', 'Hadi', 'Indah', 'Joko', 'Komang', 'Lina', 'Made', 'Nyoman', 'Putu', 'Rina', 'Sari', 'Tono', 'Wayan', 'Yuni'];
const LAST = ['Pratama', 'Wijaya', 'Saputra', 'Lestari', 'Kusuma', 'Santoso', 'Putri', 'Hidayat', 'Nugroho', 'Permata'];
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

function generate() {
  const r = prng(P.seed);

  const categories = CATEGORIES.map((name) => [name, slug(name)]);

  const products = [];
  for (let i = 1; i <= P.products; i += 1) {
    const name = `${r.pick(NOUNS)} ${r.pick(ADJS)} ${String(i).padStart(4, '0')}`;
    const price = (r.int(10, 1000) * 500).toFixed(2); // Rp5.000 - Rp500.000
    products.push([r.int(1, categories.length), `SKU-${String(i).padStart(5, '0')}`, name, `Deskripsi ${name}`, price]);
  }

  const users = [];
  for (let i = 1; i <= P.users; i += 1) users.push([`${r.pick(FIRST)} ${r.pick(LAST)}`, `user${i}@contoh.test`]);

  const carts = []; // [user_id, status]
  const cartItems = []; // [cart_id, product_id, quantity]
  const cartItemsByCart = [];
  const addCart = (status, maxQty) => {
    const cartId = carts.length + 1;
    carts.push([r.int(1, P.users), status]);
    const n = r.int(1, 3);
    const used = new Set();
    const items = [];
    while (items.length < n) {
      const pid = r.int(1, P.products);
      if (used.has(pid)) continue;
      used.add(pid);
      const qty = r.int(1, maxQty);
      cartItems.push([cartId, pid, qty]);
      items.push({ cartItemId: cartItems.length, productId: pid, quantity: qty });
    }
    cartItemsByCart[cartId] = items;
    return cartId;
  };

  // Urutan sisip tetap -> ID identitas selalu sama setelah reset (RESTART IDENTITY)
  const ranges = {};
  const span = (key, count, status, maxQty) => {
    const first = carts.length + 1;
    for (let i = 0; i < count; i += 1) addCart(status, maxQty);
    ranges[key] = { first, last: carts.length };
  };
  span('historic_carts', P.historicOrders, 'checked_out', 3);
  span('read_carts', P.readCarts, 'active', 3);
  span('mixed_carts', P.mixedCarts, 'active', 3);
  span('checkout_carts', P.checkoutCarts, 'active', 2);

  // Pesanan historis untuk endpoint GET /orders/:id (satu pesanan per cart historis)
  const orders = [];
  const orderItems = [];
  for (let cartId = ranges.historic_carts.first; cartId <= ranges.historic_carts.last; cartId += 1) {
    const orderId = orders.length + 1;
    let total = 0;
    for (const it of cartItemsByCart[cartId]) {
      const [, sku, name, , price] = products[it.productId - 1];
      const cents = Math.round(Number(price) * 100);
      total += cents * it.quantity;
      orderItems.push([orderId, it.productId, sku, name, it.quantity, price, ((cents * it.quantity) / 100).toFixed(2)]);
    }
    orders.push([carts[cartId - 1][0], cartId, 'created', (total / 100).toFixed(2)]);
  }

  // Stok mencukupi seluruh cart checkout dengan safety margin
  const demand = new Array(P.products + 1).fill(0);
  for (let cartId = ranges.checkout_carts.first; cartId <= ranges.checkout_carts.last; cartId += 1) {
    for (const it of cartItemsByCart[cartId]) demand[it.productId] += it.quantity;
  }
  const stock = [];
  for (let pid = 1; pid <= P.products; pid += 1) stock.push(Math.ceil(demand[pid] * P.stockMargin) + P.stockBase);

  // Kata kunci pencarian yang pasti menghasilkan produk
  const searchTerms = [...new Set(products.map((p) => p[2].split(' ')[0].toLowerCase()))].sort();
  const mixedCarts = [];
  for (let cartId = ranges.mixed_carts.first; cartId <= ranges.mixed_carts.last; cartId += 1) {
    mixedCarts.push({ cart_id: cartId, item_id: cartItemsByCart[cartId][0].cartItemId });
  }

  return { categories, products, users, carts, cartItems, orders, orderItems, stock, ranges, searchTerms, mixedCarts };
}

async function main() {
  const t0 = Date.now();
  const d = generate();
  const client = connect();
  await client.connect();
  try {
    if (args.init) {
      const schema = await readFile(resolve(here, 'schema.sql'), 'utf8');
      await client.query(schema);
    }
    await client.query('BEGIN');
    await client.query('TRUNCATE order_items, orders, cart_items, carts, inventory, products, categories, users RESTART IDENTITY');
    await insertMany(client, 'categories', ['name', 'slug'], d.categories);
    await insertMany(client, 'products', ['category_id', 'sku', 'name', 'description', 'price'], d.products);
    await insertMany(client, 'inventory', ['product_id', 'stock_quantity'], d.stock.map((s, i) => [i + 1, s]));
    await insertMany(client, 'users', ['full_name', 'email'], d.users);
    await insertMany(client, 'carts', ['user_id', 'status'], d.carts);
    await insertMany(client, 'cart_items', ['cart_id', 'product_id', 'quantity'], d.cartItems);
    await insertMany(client, 'orders', ['user_id', 'cart_id', 'status', 'total_amount'], d.orders);
    await insertMany(
      client,
      'order_items',
      ['order_id', 'product_id', 'sku_snapshot', 'product_name_snapshot', 'quantity', 'unit_price', 'subtotal'],
      d.orderItems,
    );
    await client.query('COMMIT');
    await client.query('ANALYZE'); // statistik planner konsisten setelah reset
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }

  const counts = {
    categories: d.categories.length,
    products: d.products.length,
    inventory: d.stock.length,
    users: d.users.length,
    carts: d.carts.length,
    carts_active: d.carts.filter((c) => c[1] === 'active').length,
    carts_checked_out: d.carts.filter((c) => c[1] === 'checked_out').length,
    cart_items: d.cartItems.length,
    orders: d.orders.length,
    order_items: d.orderItems.length,
    stock_total: d.stock.reduce((a, b) => a + b, 0),
  };
  const fingerprint = createHash('sha256').update(JSON.stringify({ P, counts, stock: d.stock })).digest('hex');
  const manifest = {
    fingerprint,
    params: P,
    counts,
    products: { first: 1, last: d.products.length },
    search_terms: d.searchTerms,
    orders: { first: 1, last: d.orders.length },
    ...d.ranges,
    mixed_cart_items: d.mixedCarts,
    baseline_stock: d.stock, // indeks 0 = product_id 1
    generated_at: new Date().toISOString(),
  };
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(manifest));
  console.log(JSON.stringify({ status: 'ok', fingerprint, counts, checkout_carts: d.ranges.checkout_carts, manifest: outPath, seconds: (Date.now() - t0) / 1000 }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
