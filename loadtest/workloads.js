export const ENDPOINTS = [
  'products_list',
  'products_search',
  'product_detail',
  'order_detail',
  'cart_detail',
  'cart_add_item',
  'cart_update_item',
  'checkout',
];

export const BLOCK_SIZE = 200;

export const WORKLOADS = {
  light: { products_list: 24, products_search: 24, product_detail: 24, order_detail: 24, cart_detail: 24, cart_add_item: 30, cart_update_item: 30, checkout: 20 },
  medium: { products_list: 14, products_search: 14, product_detail: 14, order_detail: 14, cart_detail: 14, cart_add_item: 45, cart_update_item: 45, checkout: 40 },
  heavy: { products_list: 8, products_search: 8, product_detail: 8, order_detail: 8, cart_detail: 8, cart_add_item: 30, cart_update_item: 30, checkout: 100 },
};

export function blockTemplate(workload) {
  const w = WORKLOADS[workload];
  if (!w) throw new Error(`WORKLOAD tidak dikenal: ${workload}`);
  const total = ENDPOINTS.reduce((a, e) => a + w[e], 0);
  if (total !== BLOCK_SIZE) throw new Error(`Total bobot ${workload} = ${total}, harus ${BLOCK_SIZE}`);
  const out = [];
  for (const e of ENDPOINTS) for (let i = 0; i < w[e]; i += 1) out.push(e);
  return out;
}
