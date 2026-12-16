import http from 'k6/http';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { ENDPOINTS, BLOCK_SIZE, blockTemplate } from './workloads.js';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const WORKLOAD = (__ENV.WORKLOAD || 'heavy').toLowerCase();
const PATTERN = (__ENV.PATTERN || 'steady').toLowerCase();
const RPS = Number(__ENV.RPS || 10);
const DURATION = __ENV.DURATION || '3m';
const RUN_ID = __ENV.RUN_ID || 'LOCAL';
const SEED = Number(__ENV.SEED || 20261123) >>> 0;
const TIMEOUT = __ENV.TIMEOUT || '10s';
const PEAK_FACTOR = { steady: 1, rampup: 1.5, spike: 2 };
const TIMEOUT_S = /ms$/.test(TIMEOUT) ? parseFloat(TIMEOUT) / 1000 : parseFloat(TIMEOUT);
const VU_FORMULA = Math.max(1, Math.ceil(RPS * (PEAK_FACTOR[PATTERN] || 1) * TIMEOUT_S - 1e-9));
const PRE_VUS = Number(__ENV.PRE_VUS || VU_FORMULA);
const MAX_VUS = Number(__ENV.MAX_VUS || PRE_VUS);
const SUMMARY_FILE = __ENV.SUMMARY_FILE || '';

http.setResponseCallback(http.expectedStatuses({ min: 200, max: 299 }));

const MANIFEST_PATH = __ENV.MANIFEST || '../data/manifest/baseline.json';
const fromManifest = (name, select) => new SharedArray(name, () => select(JSON.parse(open(MANIFEST_PATH))));
const manifest = fromManifest('manifest_ranges', (m) => [{ products: m.products, orders: m.orders, active_carts: m.active_carts, checkout_carts: m.checkout_carts }])[0];
const SEARCH_TERMS = fromManifest('search_terms', (m) => m.search_terms);
const ACTIVE_CART_ITEMS = fromManifest('active_cart_items', (m) => m.active_cart_items);
const TEMPLATE = blockTemplate(WORKLOAD);
const CHECKOUT_PER_BLOCK = TEMPLATE.filter((e) => e === 'checkout').length;
const CHECKOUT_FIRST = manifest.checkout_carts.first;
const CHECKOUT_COUNT = manifest.checkout_carts.last - manifest.checkout_carts.first + 1;

function toSeconds(d) {
  const m = String(d).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) throw new Error(`DURATION tidak valid: ${d}`);
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

const rate = (factor) => Math.round(RPS * factor * 100);
const TOTAL_S = toSeconds(DURATION);

function buildScenario() {
  const base = { timeUnit: '100s', preAllocatedVUs: PRE_VUS, maxVUs: MAX_VUS };
  if (PATTERN === 'steady') {
    return Object.assign({ executor: 'constant-arrival-rate', rate: rate(1), duration: `${TOTAL_S}s` }, base);
  }
  if (PATTERN === 'rampup') {
    return Object.assign({ executor: 'ramping-arrival-rate', startRate: rate(0.5), stages: [{ target: rate(1.5), duration: `${TOTAL_S}s` }] }, base);
  }
  if (PATTERN === 'spike') {
    const low = Math.round(TOTAL_S * 0.4);
    const high = Math.round(TOTAL_S * 0.2);
    const tail = TOTAL_S - low - high;
    return Object.assign(
      {
        executor: 'ramping-arrival-rate',
        startRate: rate(0.75),
        stages: [
          { target: rate(0.75), duration: `${low}s` },
          { target: rate(2), duration: '0s' },
          { target: rate(2), duration: `${high}s` },
          { target: rate(0.75), duration: '0s' },
          { target: rate(0.75), duration: `${tail}s` },
        ],
      },
      base,
    );
  }
  throw new Error(`PATTERN tidak dikenal: ${PATTERN}`);
}

const endpointThresholds = {};
for (const e of ENDPOINTS) endpointThresholds[`http_reqs{endpoint:${e}}`] = ['count>=0'];

export const options = {
  discardResponseBodies: true,
  maxRedirects: 0,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds: endpointThresholds,
  scenarios: { load: buildScenario() },
};

function hash(a, b) {
  let h = (a ^ Math.imul(b, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function pick(i, salt, n) {
  return hash(SEED ^ salt, i) % n;
}

let cachedBlock = -1;
let cachedOrder = null;
let cachedCheckoutRank = null;

function blockOrder(block) {
  if (block === cachedBlock) return;
  const order = TEMPLATE.slice();
  for (let k = order.length - 1; k > 0; k -= 1) {
    const j = hash(SEED ^ 0x5bd1e995, block * BLOCK_SIZE + k) % (k + 1);
    const t = order[k];
    order[k] = order[j];
    order[j] = t;
  }
  const rank = new Array(order.length);
  let c = 0;
  for (let k = 0; k < order.length; k += 1) rank[k] = order[k] === 'checkout' ? c++ : -1;
  cachedBlock = block;
  cachedOrder = order;
  cachedCheckoutRank = rank;
}

function params(endpoint, i, extraHeaders) {
  return {
    timeout: TIMEOUT,
    tags: { endpoint, name: endpoint },
    headers: Object.assign({ 'X-Run-Id': RUN_ID, 'Content-Type': 'application/json' }, extraHeaders || {}),
  };
}

export default function () {
  const i = exec.scenario.iterationInTest;
  const block = Math.floor(i / BLOCK_SIZE);
  const pos = i % BLOCK_SIZE;
  blockOrder(block);
  const endpoint = cachedOrder[pos];

  const p = manifest.products;
  const productId = p.first + pick(i, 0x01, p.last - p.first + 1);

  switch (endpoint) {
    case 'products_list': {
      const offset = pick(i, 0x02, 50) * 20;
      http.get(`${BASE_URL}/products?limit=20&offset=${offset}`, params(endpoint, i));
      break;
    }
    case 'products_search': {
      const q = SEARCH_TERMS[pick(i, 0x03, SEARCH_TERMS.length)];
      http.get(`${BASE_URL}/products/search?q=${encodeURIComponent(q)}&limit=20`, params(endpoint, i));
      break;
    }
    case 'product_detail':
      http.get(`${BASE_URL}/products/${productId}`, params(endpoint, i));
      break;
    case 'order_detail': {
      const o = manifest.orders;
      http.get(`${BASE_URL}/orders/${o.first + pick(i, 0x04, o.last - o.first + 1)}`, params(endpoint, i));
      break;
    }
    case 'cart_detail': {
      const r = manifest.active_carts;
      http.get(`${BASE_URL}/carts/${r.first + pick(i, 0x05, r.last - r.first + 1)}`, params(endpoint, i));
      break;
    }
    case 'cart_add_item': {
      const m = ACTIVE_CART_ITEMS[pick(i, 0x06, ACTIVE_CART_ITEMS.length)];
      http.post(`${BASE_URL}/carts/${m.cart_id}/items`, JSON.stringify({ product_id: productId, quantity: 1 }), params(endpoint, i));
      break;
    }
    case 'cart_update_item': {
      const m = ACTIVE_CART_ITEMS[pick(i, 0x07, ACTIVE_CART_ITEMS.length)];
      const qty = 1 + pick(i, 0x08, 5);
      http.patch(`${BASE_URL}/carts/${m.cart_id}/items/${m.item_id}`, JSON.stringify({ quantity: qty }), params(endpoint, i));
      break;
    }
    case 'checkout': {
      const n = block * CHECKOUT_PER_BLOCK + cachedCheckoutRank[pos];
      if (n >= CHECKOUT_COUNT) exec.test.abort(`Cart checkout habis (${CHECKOUT_COUNT}). Reset dataset dengan jumlah cart lebih besar.`);
      http.post(`${BASE_URL}/checkout`, JSON.stringify({ cart_id: CHECKOUT_FIRST + n }), params(endpoint, i, { 'X-Checkout-Attempt-Id': `${RUN_ID}-${i}` }));
      break;
    }
    default:
      throw new Error(`Endpoint tidak dikenal: ${endpoint}`);
  }
}

export function handleSummary(data) {
  const m = data.metrics;
  const val = (name, key) => (m[name] && m[name].values ? m[name].values[key] : null);
  const perEndpoint = {};
  for (const e of ENDPOINTS) perEndpoint[e] = val(`http_reqs{endpoint:${e}}`, 'count') || 0;
  const result = {
    run_id: RUN_ID,
    workload: WORKLOAD,
    pattern: PATTERN,
    target_rps: RPS,
    duration: DURATION,
    seed: SEED,
    base_url: BASE_URL,
    requests: val('http_reqs', 'count'),
    achieved_rps: val('http_reqs', 'rate'),
    error_rate: val('http_req_failed', 'rate'),
    latency_ms: {
      avg: val('http_req_duration', 'avg'),
      med: val('http_req_duration', 'med'),
      p90: val('http_req_duration', 'p(90)'),
      p95: val('http_req_duration', 'p(95)'),
      p99: val('http_req_duration', 'p(99)'),
      max: val('http_req_duration', 'max'),
    },
    dropped_iterations: val('dropped_iterations', 'count') || 0,
    vus_max: val('vus_max', 'max'),
    per_endpoint: perEndpoint,
  };
  const out = { stdout: `${JSON.stringify(result, null, 2)}\n` };
  if (SUMMARY_FILE) out[SUMMARY_FILE] = JSON.stringify(result, null, 2);
  return out;
}
