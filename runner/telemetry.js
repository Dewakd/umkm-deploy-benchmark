export const CPU_LIMIT = 80;
export const MEMORY_LIMIT = 90;

const METADATA = `http://${process.env.GCE_METADATA_HOST || 'metadata.google.internal'}/computeMetadata/v1`;
export const MONITORING = (process.env.MONITORING_API_URL || 'https://monitoring.googleapis.com').replace(/\/$/, '');

export async function metadata(path) {
  const r = await fetch(`${METADATA}/${path}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(2000) });
  if (!r.ok) throw new Error(`metadata ${path}: HTTP ${r.status}`);
  return r.text();
}

export async function detectGenerator() {
  try {
    const [project, instanceId, name, zone] = await Promise.all([
      metadata('project/project-id'),
      metadata('instance/id'),
      metadata('instance/name'),
      metadata('instance/zone'),
    ]);
    return { project, instance_id: instanceId, instance_name: name, zone: zone.split('/').pop() };
  } catch {
    return null;
  }
}

export async function token() {
  return JSON.parse(await metadata('instance/service-accounts/default/token')).access_token;
}

async function series(gen, filter, start, end, reducer) {
  const q = new URLSearchParams({
    filter: `${filter} AND resource.type="gce_instance" AND resource.labels.instance_id="${gen.instance_id}"`,
    'interval.startTime': start,
    'interval.endTime': end,
    'aggregation.alignmentPeriod': '60s',
    'aggregation.perSeriesAligner': 'ALIGN_MEAN',
    'aggregation.crossSeriesReducer': reducer,
  });
  const r = await fetch(`${MONITORING}/v3/projects/${gen.project}/timeSeries?${q}`, {
    headers: { Authorization: `Bearer ${await token()}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`monitoring: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const body = await r.json();
  const points = (body.timeSeries?.[0]?.points ?? []).map((p) => ({
    time: p.interval.endTime,
    value: p.value.doubleValue ?? Number(p.value.int64Value ?? NaN),
  }));
  return points.sort((a, b) => a.time.localeCompare(b.time));
}

export async function fetchGeneratorTelemetry(gen, start, end) {
  const idle = await series(gen, 'metric.type="agent.googleapis.com/cpu/utilization" AND metric.labels.cpu_state="idle"', start, end, 'REDUCE_MEAN');
  const mem = await series(gen, 'metric.type="agent.googleapis.com/memory/percent_used" AND metric.labels.state="used"', start, end, 'REDUCE_MEAN');
  const cpu = idle.map((p) => ({ time: p.time, value: 100 - p.value }));
  return { cpu, memory: mem };
}

export function expectedMinutes(start, end) {
  return Math.max(1, Math.floor((Date.parse(end) - Date.parse(start)) / 60000));
}

export async function collectGeneratorTelemetry(gen, start, end, { waitS = 300, pollS = 30, log = () => {} } = {}) {
  const need = expectedMinutes(start, end);
  const deadline = Date.now() + waitS * 1000;
  let last = null;
  let lastError = null;
  while (true) {
    try {
      last = await fetchGeneratorTelemetry(gen, start, end);
      lastError = null;
      if (last.cpu.length >= need && last.memory.length >= need) break;
    } catch (err) {
      lastError = err.message;
    }
    if (Date.now() >= deadline) break;
    log('menunggu_telemetri_generator', { cpu_points: last?.cpu.length ?? 0, memory_points: last?.memory.length ?? 0, need });
    await new Promise((r) => setTimeout(r, pollS * 1000));
  }
  return { last, need, error: lastError };
}

export function evaluateGenerator(telemetry, need) {
  const cpu = telemetry?.cpu ?? [];
  const memory = telemetry?.memory ?? [];
  if (cpu.length < need || memory.length < need) {
    return { available: false, reason: `telemetri_generator_tidak_lengkap: cpu ${cpu.length}/${need}, memori ${memory.length}/${need} menit` };
  }
  const cpuMax = Math.max(...cpu.map((p) => p.value));
  const memMax = Math.max(...memory.map((p) => p.value));
  const saturated = cpuMax > CPU_LIMIT || memMax > MEMORY_LIMIT;
  return {
    available: true,
    saturated,
    cpu_max_pct: Number(cpuMax.toFixed(2)),
    memory_max_pct: Number(memMax.toFixed(2)),
    cpu_limit_pct: CPU_LIMIT,
    memory_limit_pct: MEMORY_LIMIT,
  };
}

export function decide({ dropped, generator, monitored }) {
  if (monitored && !generator.available) {
    return { status: 'REVIEW', reason: generator.reason };
  }
  if (generator.available && generator.saturated) {
    return { status: 'INVALID', reason: `generator_jenuh: cpu_maks ${generator.cpu_max_pct}%, memori_maks ${generator.memory_max_pct}%` };
  }
  if (dropped > 0 && generator.available) {
    return { status: 'VALID', forceFail: true, note: `dropped_iterations=${dropped} tanpa kejenuhan generator: berasal dari backend` };
  }
  if (dropped > 0) {
    return { status: 'REVIEW', reason: `dropped_iterations=${dropped}: telemetri generator tidak tersedia, periksa manual` };
  }
  return { status: 'VALID' };
}
