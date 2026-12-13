import { readFile } from 'node:fs/promises';

const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
const m = JSON.parse(await readFile(process.env.MANIFEST ?? 'data/manifest/baseline.json', 'utf8'));
const headers = { 'content-type': 'application/json', 'x-run-id': 'SMOKE' };

const cases = [
  ['GET', '/health', null, 200],
  ['GET', '/health/db', null, 200],
  ['GET', '/products?limit=5', null, 200],
  ['GET', `/products/search?q=${m.search_terms[0]}`, null, 200],
  ['GET', `/products/${m.products.first}`, null, 200],
  ['GET', `/orders/${m.orders.first}`, null, 200],
  ['GET', `/carts/${m.active_carts.first}`, null, 200],
  ['POST', `/carts/${m.active_cart_items[0].cart_id}/items`, { product_id: m.products.last, quantity: 1 }, [200, 201]],
  ['PATCH', `/carts/${m.active_cart_items[0].cart_id}/items/${m.active_cart_items[0].item_id}`, { quantity: 2 }, 200],
  ['POST', '/checkout', { cart_id: m.checkout_carts.first }, 201],

  ['POST', '/checkout', { cart_id: m.checkout_carts.first }, 409],
  ['GET', '/products/999999999', null, 404],
];

let failed = 0;
for (const [method, path, body, expect] of cases) {
  const t0 = performance.now();
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const ms = (performance.now() - t0).toFixed(1);
  const ok = Array.isArray(expect) ? expect.includes(res.status) : res.status === expect;
  const text = await res.text();
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${method.padEnd(5)} ${path.padEnd(40)} ${res.status} (${ms} ms) ${ok ? '' : text.slice(0, 200)}`);
}
console.log(failed ? `\n${failed} kasus gagal.` : '\nSemua kasus lulus.');
process.exit(failed ? 1 : 0);
