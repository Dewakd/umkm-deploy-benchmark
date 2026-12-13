import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, prng, parseArgs, insertMany } from './lib/common.js';

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs();
const num = (k, env, def) => Number(args[k] ?? process.env[env] ?? def);

const HTTP_TIMEOUT_S = 10;
const HISTORIC_ORDERS_PER_USER = 10;
const MAX_ITEMS = 10;
const MAX_QTY = 5;

const datasetRps = num('dataset-rps', 'DATASET_RPS', 10);
const users = Math.max(1, Math.ceil(datasetRps * HTTP_TIMEOUT_S - 1e-9));

const P = {
  seed: num('seed', 'SEED', 20261123),
  products: num('products', 'PRODUCTS', 1000),
  datasetRps,
  users,
  activeCarts: users,
  historicOrders: users * HISTORIC_ORDERS_PER_USER,
  maxItems: MAX_ITEMS,
  maxQty: MAX_QTY,
  checkoutCarts: num('checkout-carts', 'CHECKOUT_CARTS', 5000),
};

const outPath = resolve(process.cwd(), args.out ?? 'data/manifest/baseline.json');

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
    const price = (r.int(10, 1000) * 500).toFixed(2);
    products.push([r.int(1, categories.length), `SKU-${String(i).padStart(5, '0')}`, name, `Deskripsi ${name}`, price]);
  }

  const userRows = [];
  for (let i = 1; i <= P.users; i += 1) userRows.push([`${r.pick(FIRST)} ${r.pick(LAST)}`, `user${i}@contoh.test`]);

  const carts = [];
  const cartItems = [];
  const cartItemsByCart = [];
  const addCart = (userId, status) => {
    const cartId = carts.length + 1;
    carts.push([userId, status]);
    const n = r.int(1, P.maxItems);
    const used = new Set();
    const items = [];
    while (items.length < n) {
      const pid = r.int(1, P.products);
      if (used.has(pid)) continue;
      used.add(pid);
      const qty = r.int(1, P.maxQty);
      cartItems.push([cartId, pid, qty]);
      items.push({ cartItemId: cartItems.length, productId: pid, quantity: qty });
    }
    cartItemsByCart[cartId] = items;
    return cartId;
  };

  const ranges = {};
  const span = (key, count, status, owner) => {
    const first = carts.length + 1;
    for (let i = 0; i < count; i += 1) addCart(owner(i), status);
    ranges[key] = { first, last: carts.length };
  };
  const randomUser = () => r.int(1, P.users);
  span('historic_carts', P.historicOrders, 'checked_out', randomUser);
  span('active_carts', P.activeCarts, 'active', (i) => i + 1);
  span('checkout_carts', P.checkoutCarts, 'active', randomUser);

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

  const demand = new Array(P.products + 1).fill(0);
  for (let cartId = ranges.checkout_carts.first; cartId <= ranges.checkout_carts.last; cartId += 1) {
    for (const it of cartItemsByCart[cartId]) demand[it.productId] += it.quantity;
  }
  const stock = [];
  for (let pid = 1; pid <= P.products; pid += 1) stock.push(demand[pid]);

  const searchTerms = [...new Set(products.map((p) => p[2].split(' ')[0].toLowerCase()))].sort();
  const activeCartItems = [];
  for (let cartId = ranges.active_carts.first; cartId <= ranges.active_carts.last; cartId += 1) {
    activeCartItems.push({ cart_id: cartId, item_id: cartItemsByCart[cartId][0].cartItemId });
  }

  return { categories, products, users: userRows, carts, cartItems, orders, orderItems, stock, ranges, searchTerms, activeCartItems };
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
    await client.query('ANALYZE');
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
    active_cart_items: d.activeCartItems,
    baseline_stock: d.stock,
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
