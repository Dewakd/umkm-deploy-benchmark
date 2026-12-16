import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from '../database/lib/common.js';
import { token as metadataToken } from '../runner/telemetry.js';

const args = parseArgs();
const API = (process.env.CLOUDBILLING_API_URL || 'https://cloudbilling.googleapis.com').replace(/\/$/, '');
const REGION = String(args.region ?? process.env.REGION ?? 'asia-southeast1');
const CURRENCY = String(args.currency ?? 'USD');
const PROJECT = process.env.PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? '';
const OUT_DIR = String(args.out ?? 'data/pricing');
const TIMEOUT_MS = Number(args.timeout ?? 300) * 1000;

const MACHINES = {
  'vm-s': { vcpu: 1, memory_gib: 2 },
  'vm-m': { vcpu: 2, memory_gib: 4 },
  'vm-l': { vcpu: 4, memory_gib: 8 },
};

const SERVICES = {
  compute: 'Compute Engine',
  cloudrun: 'Cloud Run',
  cloudsql: 'Cloud SQL',
};

const EXCLUDE = /preemptible|spot|commit|sole tenancy|reserved|extended|always|idle|min-instance|jobs|worker pool|enterprise plus|regional|\bha\b|high availability|replica/i;

const PICK = {
  n1_custom_vcpu: { service: 'compute', match: /^custom instance core running in/i },
  n1_custom_ram: { service: 'compute', match: /^custom instance ram running in/i },
  cloudrun_cpu: { service: 'cloudrun', match: /cpu allocation time/i },
  cloudrun_memory: { service: 'cloudrun', match: /memory allocation time/i },
  cloudrun_requests: { service: 'cloudrun', match: /^requests/i },
  cloudsql_vcpu: { service: 'cloudsql', match: /postgres.*zonal.*vcpu|postgres.*vcpu.*zonal/i },
  cloudsql_ram: { service: 'cloudsql', match: /postgres.*zonal.*ram|postgres.*ram.*zonal/i },
  cloudsql_storage_ssd: { service: 'cloudsql', match: /postgres.*zonal.*(ssd|standard storage)|postgres.*(ssd|standard storage).*zonal/i },
};

async function accessToken() {
  if (process.env.GOOGLE_ACCESS_TOKEN) return process.env.GOOGLE_ACCESS_TOKEN;
  return metadataToken();
}

async function get(path, params) {
  const headers = { Authorization: `Bearer ${await accessToken()}` };
  if (PROJECT) headers['x-goog-user-project'] = PROJECT;
  const r = await fetch(`${API}/v1/${path}?${new URLSearchParams(params)}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

async function all(path, key, params = {}) {
  const out = [];
  let pageToken = '';
  do {
    const started = Date.now();
    const body = await get(path, { ...params, pageSize: '5000', ...(pageToken ? { pageToken } : {}) });
    out.push(...(body[key] ?? []));
    console.error(`  ${path}: ${out.length} item, ${((Date.now() - started) / 1000).toFixed(1)} detik`);
    pageToken = body.nextPageToken ?? '';
  } while (pageToken);
  return out;
}

function money(p) {
  return Number(p?.units ?? 0) + Number(p?.nanos ?? 0) / 1e9;
}

function rateOf(sku) {
  const expr = sku.pricingInfo?.[0]?.pricingExpression ?? {};
  const tiers = (expr.tieredRates ?? []).map((t) => ({ start_usage: Number(t.startUsageAmount ?? 0), price: money(t.unitPrice) }));
  const paid = tiers.find((t) => t.price > 0) ?? tiers[tiers.length - 1] ?? { price: null, start_usage: 0 };
  return {
    sku_id: sku.skuId,
    description: sku.description,
    usage_type: sku.category?.usageType ?? null,
    regions: sku.serviceRegions ?? [],
    usage_unit: expr.usageUnit ?? null,
    usage_unit_description: expr.usageUnitDescription ?? null,
    price: paid.price,
    price_from_usage: paid.start_usage,
    tiers,
    effective_time: sku.pricingInfo?.[0]?.effectiveTime ?? null,
  };
}

function inRegion(sku) {
  const regions = sku.serviceRegions ?? [];
  return regions.includes(REGION) || regions.includes('global');
}

function pick(skus) {
  const selected = {};
  const review = [];
  for (const [name, rule] of Object.entries(PICK)) {
    const found = skus[rule.service].filter((s) => rule.match.test(s.description) && !EXCLUDE.test(s.description) && (s.category?.usageType ?? 'OnDemand') === 'OnDemand');
    const regional = found.filter((s) => (s.serviceRegions ?? []).includes(REGION));
    const candidates = regional.length ? regional : found;
    if (candidates.length === 0) {
      selected[name] = null;
      review.push(`${name}: tidak ditemukan`);
      continue;
    }
    if (candidates.length > 1) review.push(`${name}: ${candidates.length} kandidat, dipilih yang pertama: ${candidates.map((c) => c.description).join(' | ')}`);
    selected[name] = rateOf(candidates[0]);
  }
  return { selected, review };
}

function vmRates(selected) {
  const core = selected.n1_custom_vcpu;
  const ram = selected.n1_custom_ram;
  if (!core || !ram) return null;
  const out = {};
  for (const [name, m] of Object.entries(MACHINES)) {
    const hourly = core.price * m.vcpu + ram.price * m.memory_gib;
    out[name] = {
      machine_type: `n1-custom-${m.vcpu}-${m.memory_gib * 1024}`,
      vcpu: m.vcpu,
      memory_gib: m.memory_gib,
      hourly,
      per_10_minutes: hourly / 6,
    };
  }
  return out;
}

try {
  const retrievedAt = new Date().toISOString();
  const services = await all('services', 'services');
  const ids = {};
  for (const [key, name] of Object.entries(SERVICES)) {
    const s = services.find((x) => x.displayName === name);
    if (!s) throw new Error(`layanan ${name} tidak ditemukan di Cloud Billing Catalog`);
    ids[key] = { service_id: s.serviceId, display_name: s.displayName };
  }
  const skus = {};
  for (const key of Object.keys(SERVICES)) {
    console.error(`mengambil SKU ${ids[key].display_name} (${CURRENCY})`);
    skus[key] = (await all(`services/${ids[key].service_id}/skus`, 'skus', { currencyCode: CURRENCY })).filter(inRegion);
  }
  const { selected, review } = pick(skus);
  const snapshot = {
    retrieved_at: retrievedAt,
    source: 'Cloud Billing Catalog API (services.skus.list), harga list publik',
    region: REGION,
    currency: CURRENCY,
    exclusions: 'free tier, kredit promosi, trial credit, Spot/Preemptible, committed use discount, dan sustained use discount tidak dipakai',
    services: ids,
    selected,
    vm_rates: vmRates(selected),
    review,
    skus: Object.fromEntries(Object.entries(skus).map(([k, list]) => [k, list.map(rateOf)])),
  };
  await mkdir(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `pricing-snapshot-${retrievedAt.slice(0, 10)}-${CURRENCY.toLowerCase()}.json`);
  await writeFile(file, JSON.stringify(snapshot, null, 2) + '\n');
  const rows = Object.entries(selected).map(([name, s]) => ({ komponen: name, harga: s?.price ?? null, satuan: s?.usage_unit ?? null, sku: s?.description ?? 'TIDAK DITEMUKAN' }));
  console.table(rows);
  if (snapshot.vm_rates) console.table(Object.fromEntries(Object.entries(snapshot.vm_rates).map(([k, v]) => [k, { machine_type: v.machine_type, per_jam: Number(v.hourly.toFixed(6)), per_10_menit: Number(v.per_10_minutes.toFixed(6)) }])));
  if (review.length) console.log(`Perlu dicek:\n- ${review.join('\n- ')}`);
  console.log(`Snapshot: ${file}`);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
