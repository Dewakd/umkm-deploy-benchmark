import { parseArgs } from '../database/lib/common.js';
import { metadata, token, MONITORING } from './telemetry.js';

const args = parseArgs();
const service = String(args.service ?? process.env.CLOUD_RUN_SERVICE ?? 'backend');
const region = String(args.region ?? process.env.CLOUD_RUN_REGION ?? 'asia-southeast1');
const windowS = Number(args.window ?? process.env.INSTANCE_WINDOW_S ?? 300);

try {
  const project = String(args.project ?? process.env.GOOGLE_CLOUD_PROJECT ?? (await metadata('project/project-id')));
  const end = new Date();
  const start = new Date(end.getTime() - windowS * 1000);
  const q = new URLSearchParams({
    filter: `metric.type="run.googleapis.com/container/instance_count" AND resource.type="cloud_run_revision" AND resource.labels.service_name="${service}" AND resource.labels.location="${region}"`,
    'interval.startTime': start.toISOString(),
    'interval.endTime': end.toISOString(),
    'aggregation.alignmentPeriod': '60s',
    'aggregation.perSeriesAligner': 'ALIGN_MAX',
    'aggregation.crossSeriesReducer': 'REDUCE_SUM',
  });
  const r = await fetch(`${MONITORING}/v3/projects/${project}/timeSeries?${q}`, {
    headers: { Authorization: `Bearer ${await token()}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`monitoring: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const body = await r.json();
  const values = (body.timeSeries ?? []).flatMap((s) => s.points ?? []).map((p) => Number(p.value.int64Value ?? p.value.doubleValue ?? 0));
  console.log(values.length ? Math.max(...values) : 0);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
