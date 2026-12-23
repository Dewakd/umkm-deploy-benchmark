#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$ROOT/deploy/gcp"
ENV_FILE=${GCP_ENV:-$HOME/skripsi.env}
[ -f "$ENV_FILE" ] || touch "$ENV_FILE"
set -a
. "$ENV_FILE"
set +a

: "${PROJECT_ID:?PROJECT_ID belum diisi di $ENV_FILE}"
REGION=${REGION:-asia-southeast1}
ZONES=${ZONES:-"$REGION-a $REGION-b $REGION-c"}
SQL_TIER=${SQL_TIER:-db-custom-2-8192}
SQL_STORAGE_GB=${SQL_STORAGE_GB:-50}
GEN_TYPE=${GEN_TYPE:-c2d-standard-4}
VM_S_TYPE=${VM_S_TYPE:-n1-custom-1-2048}
VM_M_TYPE=${VM_M_TYPE:-n1-custom-2-4096}
VM_L_TYPE=${VM_L_TYPE:-n1-custom-4-8192}
MOCK_TYPE=${MOCK_TYPE:-e2-standard-2}
K6_VERSION=${K6_VERSION:-2.4.0}
DURATION=${DURATION:-10m}
RUN_SERVICE=${RUN_SERVICE:-backend}
AR_REPO=${AR_REPO:-umkm}
GEN_SA=k6-generator@$PROJECT_ID.iam.gserviceaccount.com
VM_SA=backend-vm@$PROJECT_ID.iam.gserviceaccount.com
NODE_VERSION=$(sed -n 's/^ARG NODE_VERSION=//p' "$ROOT/docker/Dockerfile")
GITHUB_REPO=${GITHUB_REPO:-$(git -C "$ROOT" remote get-url origin | sed -E 's#^(git@github.com:|https://github.com/)##; s#\.git$##')}
COMMIT=$(git -C "$ROOT" rev-parse --short HEAD)
COMMIT_FULL=$(git -C "$ROOT" rev-parse HEAD)
INSTANCES="generator mock vm-s vm-m vm-l"

say() { printf '\n== %s\n' "$*"; }
die() { printf 'GAGAL: %s\n' "$*" >&2; exit 1; }

save() {
  if grep -q "^export $1=" "$ENV_FILE"; then
    sed -i "/^export $1=/d" "$ENV_FILE"
  fi
  printf 'export %s=%s\n' "$1" "$2" >> "$ENV_FILE"
  export "$1=$2"
}

forget() {
  sed -i "/^export $1=/d" "$ENV_FILE"
  unset "$1"
}

need() {
  [ -n "${!1:-}" ] || die "$1 belum ada. Jalankan dulu: deploy/gcp/gcp.sh $2"
}

exists() {
  [ -n "${VM_ZONE:-}" ] && gcloud compute instances describe "$1" --zone="$VM_ZONE" --format="value(name)" >/dev/null 2>&1
}

internal_ip() {
  gcloud compute instances describe "$1" --zone="$VM_ZONE" --format="value(networkInterfaces[0].networkIP)"
}

ensure_sa() {
  local name=$1 display=$2
  shift 2
  local email=$name@$PROJECT_ID.iam.gserviceaccount.com
  gcloud iam service-accounts describe "$email" >/dev/null 2>&1 || gcloud iam service-accounts create "$name" --display-name="$display"
  for role in "$@"; do
    gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$email" --role="$role" --condition=None -q >/dev/null
    echo "OK $name $role"
  done
}

cmd_infra() {
  say "Proyek $PROJECT_ID, region $REGION"
  gcloud config set project "$PROJECT_ID" >/dev/null
  gcloud config set compute/region "$REGION" >/dev/null
  say "API"
  gcloud services enable compute.googleapis.com sqladmin.googleapis.com run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com monitoring.googleapis.com logging.googleapis.com servicenetworking.googleapis.com bigquery.googleapis.com
  say "IP privat Cloud SQL"
  gcloud compute addresses describe google-managed-services-default --global >/dev/null 2>&1 || gcloud compute addresses create google-managed-services-default --global --purpose=VPC_PEERING --prefix-length=16 --network=default
  gcloud services vpc-peerings list --network=default --format="value(peering)" | grep -q servicenetworking || gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com --ranges=google-managed-services-default --network=default
  say "Artifact Registry"
  gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" >/dev/null 2>&1 || gcloud artifacts repositories create "$AR_REPO" --repository-format=docker --location="$REGION"
  say "Service account"
  ensure_sa k6-generator "Load generator" roles/monitoring.viewer roles/monitoring.metricWriter roles/logging.logWriter
  ensure_sa backend-vm "Backend VM" roles/logging.logWriter roles/monitoring.metricWriter roles/artifactregistry.reader
}

cmd_generator() {
  if exists generator; then
    echo "generator sudah ada di $VM_ZONE"
  else
    local zones="${VM_ZONE:-} $ZONES" created=""
    for z in $(echo "$zones" | tr ' ' '\n' | awk 'NF && !seen[$0]++'); do
      say "Membuat generator di $z"
      if gcloud compute instances create generator --zone="$z" --machine-type="$GEN_TYPE" --image-family=debian-12 --image-project=debian-cloud --boot-disk-size=20GB --service-account="$GEN_SA" --scopes=cloud-platform --metadata=node-version="$NODE_VERSION",k6-version="$K6_VERSION",repo="$GITHUB_REPO",commit="$COMMIT_FULL" --metadata-from-file=startup-script="$HERE/generator-startup.sh"; then
        save VM_ZONE "$z"
        created=1
        break
      fi
    done
    [ -n "$created" ] || die "generator tidak bisa dibuat di zona mana pun ($zones)"
  fi
  save IP_generator "$(internal_ip generator)"
  echo "generator: $VM_ZONE $IP_generator"
}

cmd_sql() {
  need VM_ZONE generator
  if [ -n "${SQL_INSTANCE:-}" ] && gcloud sql instances describe "$SQL_INSTANCE" >/dev/null 2>&1; then
    echo "Cloud SQL $SQL_INSTANCE sudah ada"
  else
    save SQL_INSTANCE "umkm-db-$(date +%Y%m%d%H%M)"
    say "Membuat Cloud SQL $SQL_INSTANCE di $VM_ZONE"
    gcloud sql instances create "$SQL_INSTANCE" --database-version=POSTGRES_18 --edition=ENTERPRISE --tier="$SQL_TIER" --zone="$VM_ZONE" --storage-type=SSD --storage-size="$SQL_STORAGE_GB" --no-storage-auto-increase --availability-type=ZONAL --network="projects/$PROJECT_ID/global/networks/default" --no-assign-ip --no-backup
  fi
  gcloud sql databases describe toko --instance="$SQL_INSTANCE" >/dev/null 2>&1 || gcloud sql databases create toko --instance="$SQL_INSTANCE"
  [ -n "${DB_PASS:-}" ] || save DB_PASS "$(openssl rand -hex 16)"
  gcloud sql users set-password postgres --instance="$SQL_INSTANCE" --password="$DB_PASS" >/dev/null
  save DB_IP "$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(ipAddresses[0].ipAddress)')"
  echo "Cloud SQL: $SQL_INSTANCE $DB_IP"
}

cmd_image() {
  [ -z "$(git -C "$ROOT" status --porcelain)" ] || die "ada perubahan yang belum di-commit di $ROOT"
  local image="$REGION-docker.pkg.dev/$PROJECT_ID/$AR_REPO/backend:$COMMIT"
  local cfg
  cfg=$(mktemp)
  printf '%s\n' "steps:" "- name: gcr.io/cloud-builders/docker" "  args: ['build', '-f', 'docker/Dockerfile', '-t', '\${_IMAGE}', '.']" "images: ['\${_IMAGE}']" > "$cfg"
  say "Build $image"
  (cd "$ROOT" && gcloud builds submit --config="$cfg" --substitutions=_IMAGE="$image" .)
  rm -f "$cfg"
  save IMAGE "$image"
  save IMAGE_DIGEST "$(gcloud artifacts docker images describe "$image" --format='value(image_summary.digest)')"
  echo "image: $IMAGE"
  echo "digest: $IMAGE_DIGEST"
}

cmd_mock() {
  need VM_ZONE generator
  if exists mock; then
    echo "mock sudah ada"
  else
    say "Membuat mock server"
    gcloud compute instances create mock --zone="$VM_ZONE" --machine-type="$MOCK_TYPE" --image-family=debian-12 --image-project=debian-cloud --boot-disk-size=10GB --no-service-account --no-scopes --metadata=node-version="$NODE_VERSION",repo="$GITHUB_REPO",commit="$COMMIT_FULL",mock-workers="${MOCK_WORKERS:-2}",mock-delay-ms=0,mock-jitter-ms=0 --metadata-from-file=startup-script="$HERE/mock-startup.sh"
  fi
  save IP_mock "$(internal_ip mock)"
  echo "mock: http://$IP_mock:8090"
}

cmd_mock_set() {
  need VM_ZONE generator
  exists mock || die "mock belum ada. Jalankan dulu: deploy/gcp/gcp.sh mock"
  local delay=0 jitter=0 workers=${MOCK_WORKERS:-2}
  while [ $# -gt 0 ]; do
    case $1 in
      --delay) delay=$2; shift 2 ;;
      --jitter) jitter=$2; shift 2 ;;
      --workers) workers=$2; shift 2 ;;
      *) die "opsi tidak dikenal: $1" ;;
    esac
  done
  gcloud compute instances add-metadata mock --zone="$VM_ZONE" --metadata=mock-delay-ms="$delay",mock-jitter-ms="$jitter",mock-workers="$workers"
  gcloud compute ssh mock --zone="$VM_ZONE" --command "sudo google_metadata_script_runner startup >/dev/null 2>&1; cat /etc/umkm-mock.env; systemctl is-active umkm-mock"
}

create_vm() {
  local name=$1 type=$2 workers=$3
  need IMAGE image
  need DB_IP sql
  if exists "$name"; then
    echo "$name sudah ada"
  else
    if [ "$name" = vm-m ] && exists mock; then
      die "vm-m dan mock tidak bisa hidup bersamaan karena kuota 12 vCPU. Hapus mock dulu: deploy/gcp/gcp.sh mock-delete"
    fi
    say "Membuat $name ($type, $workers worker)"
    gcloud compute instances create "$name" --zone="$VM_ZONE" --machine-type="$type" --image-family=debian-12 --image-project=debian-cloud --boot-disk-size=20GB --service-account="$VM_SA" --scopes=cloud-platform --metadata=image="$IMAGE",workers="$workers",repo="$GITHUB_REPO",commit="$COMMIT_FULL",database-url="postgres://postgres:$DB_PASS@$DB_IP:5432/toko" --metadata-from-file=startup-script="$HERE/backend-startup.sh"
  fi
  save "IP_${name//-/_}" "$(internal_ip "$name")"
}

deploy_run() {
  need IMAGE image
  need DB_IP sql
  say "Deploy Cloud Run $RUN_SERVICE"
  gcloud run deploy "$RUN_SERVICE" --image="$IMAGE" --region="$REGION" --cpu=1 --memory=2Gi --min-instances=0 --max-instances=20 --concurrency=80 --cpu-throttling --network=default --subnet=default --vpc-egress=private-ranges-only --allow-unauthenticated --set-env-vars="WORKERS=1,DB_POOL_MAX=5,DB_CONNECT_TIMEOUT_MS=10000,LOG_REQUESTS=1,DATABASE_URL=postgres://postgres:$DB_PASS@$DB_IP:5432/toko"
  save RUN_URL "$(gcloud run services describe "$RUN_SERVICE" --region="$REGION" --format='value(status.url)')"
}

cmd_backends() {
  need VM_ZONE generator
  local targets=${*:-"vm-s vm-m vm-l cloudrun"}
  for t in $targets; do
    case $t in
      vm-s) create_vm vm-s "$VM_S_TYPE" 1 ;;
      vm-m) create_vm vm-m "$VM_M_TYPE" 2 ;;
      vm-l) create_vm vm-l "$VM_L_TYPE" 4 ;;
      cloudrun) deploy_run ;;
      *) die "target tidak dikenal: $t (vm-s, vm-m, vm-l, cloudrun)" ;;
    esac
  done
  cmd_endpoints
}

cmd_endpoints() {
  say "Alamat backend"
  for v in vm-s vm-m vm-l; do
    local key="IP_${v//-/_}"
    [ -n "${!key:-}" ] && exists "$v" && echo "$v: http://${!key}:8080"
  done
  [ -n "${RUN_URL:-}" ] && echo "cloudrun: $RUN_URL"
  [ -n "${IP_mock:-}" ] && exists mock && echo "mock: http://$IP_mock:8090"
  true
}

cmd_config() {
  need VM_ZONE generator
  need DB_IP sql
  exists generator || die "generator belum ada"
  [ -n "${NTFY_TOPIC:-}" ] || echo "PERINGATAN: NTFY_TOPIC kosong, notifikasi tidak akan terkirim"
  local base remote
  base=$(mktemp)
  remote=$(mktemp)
  local deployments=""
  for v in vm-s vm-m vm-l; do
    local key="IP_${v//-/_}"
    if [ -n "${!key:-}" ] && exists "$v"; then deployments="$deployments $v=http://${!key}:8080"; fi
  done
  if [ -n "${RUN_URL:-}" ]; then deployments="$deployments cloudrun=$RUN_URL"; fi
  EXAMPLE="$ROOT/experiment.example.json" DEPLOYMENTS="$deployments" DURATION="$DURATION" node --input-type=module -e '
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync(process.env.EXAMPLE, "utf8"));
cfg.duration = process.env.DURATION;
cfg.notify_topic = process.env.NTFY_TOPIC ?? "";
cfg.deployments = {};
for (const pair of process.env.DEPLOYMENTS.trim().split(/\s+/).filter(Boolean)) {
  const i = pair.indexOf("=");
  const name = pair.slice(0, i);
  cfg.deployments[name] = { base_url: pair.slice(i + 1) };
  if (name === "cloudrun") cfg.deployments[name].instance_count_cmd = "node runner/cloudrun-instances.js";
}
process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
' > "$base"
  cat > "$remote" <<SCRIPT
set -euo pipefail
printf 'net.ipv4.ip_local_port_range=1024 65535\nnet.ipv4.tcp_tw_reuse=1\nnet.ipv4.tcp_timestamps=1\n' | sudo tee /etc/sysctl.d/90-k6.conf >/dev/null
sudo sysctl -p /etc/sysctl.d/90-k6.conf
[ -d ~/umkm-deploy-benchmark ] || git clone -q https://github.com/$GITHUB_REPO.git ~/umkm-deploy-benchmark
cd ~/umkm-deploy-benchmark
git fetch -q origin
git checkout -q $COMMIT_FULL
npm ci --silent
printf 'DATABASE_URL=postgres://postgres:%s@%s:5432/toko\nDB_POOL_MAX=5\nDB_CONNECT_TIMEOUT_MS=10000\nGENERATOR_MONITORING=required\nRAW_METRICS=0\nGOGC=off\nGOMEMLIMIT=%s\n' '$DB_PASS' '$DB_IP' '${K6_GOMEMLIMIT:-12GiB}' > .env
node --input-type=module <<'JS'
import fs from 'node:fs';
const base = JSON.parse(fs.readFileSync('/tmp/experiment.base.json', 'utf8'));
let old = {};
try { old = JSON.parse(fs.readFileSync('experiment.json', 'utf8')); } catch {}
if (old.rps) base.rps = old.rps;
fs.writeFileSync('experiment.json', JSON.stringify(base, null, 2) + '\n');
console.log(JSON.stringify({ commit: '$COMMIT', duration: base.duration, rps: base.rps, deployments: base.deployments, notify_topic: base.notify_topic ? 'terisi' : 'kosong' }, null, 2));
JS
SCRIPT
  gcloud compute scp "$base" generator:/tmp/experiment.base.json --zone="$VM_ZONE"
  gcloud compute ssh generator --zone="$VM_ZONE" --command "bash -s" < "$remote"
  rm -f "$base" "$remote"
}

cmd_logsink() {
  local dataset=${LOG_DATASET:-research_logs} sink=research-logs
  local filter="(resource.type=\"gce_instance\" AND (logName:\"backend_container\" OR logName:\"runner_logs\")) OR (resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$RUN_SERVICE\")"
  bq show "$PROJECT_ID:$dataset" >/dev/null 2>&1 || bq --location=US mk --dataset "$PROJECT_ID:$dataset"
  if gcloud logging sinks describe "$sink" >/dev/null 2>&1; then
    gcloud logging sinks update "$sink" "bigquery.googleapis.com/projects/$PROJECT_ID/datasets/$dataset" --log-filter="$filter"
  else
    gcloud logging sinks create "$sink" "bigquery.googleapis.com/projects/$PROJECT_ID/datasets/$dataset" --log-filter="$filter" --use-partitioned-tables
  fi
  local writer
  writer=$(gcloud logging sinks describe "$sink" --format='value(writerIdentity)')
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="$writer" --role=roles/bigquery.dataEditor --condition=None -q >/dev/null
  echo "Log sink $sink -> $PROJECT_ID:$dataset ($writer)"
}

cmd_runner_logs() {
  need VM_ZONE generator
  exists generator || die "generator belum ada"
  if gcloud compute ssh generator --zone="$VM_ZONE" --command "pgrep -f '[r]unner/run.js' >/dev/null" 2>/dev/null; then
    die "ada run yang sedang berjalan di generator; jalankan lagi setelah run selesai karena Ops Agent akan di-restart"
  fi
  gcloud compute scp "$HERE/generator-ops-agent.yaml" generator:/tmp/ops-agent.yaml --zone="$VM_ZONE"
  gcloud compute ssh generator --zone="$VM_ZONE" --command "sudo install -m 644 /tmp/ops-agent.yaml /etc/google-cloud-ops-agent/config.yaml && sudo systemctl restart google-cloud-ops-agent && systemctl is-active google-cloud-ops-agent"
}

cmd_status() {
  say "VM"
  gcloud compute instances list --format="table(name,zone.basename(),machineType.basename(),networkInterfaces[0].networkIP,status)"
  say "Cloud SQL"
  gcloud sql instances list --format="table(name,gceZone,settings.tier,ipAddresses[0].ipAddress,state)"
  say "Cloud Run"
  gcloud run services list --format="table(metadata.name,status.url)"
  say "Image"
  echo "${IMAGE:-belum ada} ${IMAGE_DIGEST:-}"
}

cmd_stop() {
  need VM_ZONE generator
  for v in $INSTANCES; do
    if exists "$v"; then gcloud compute instances stop "$v" --zone="$VM_ZONE" --async; fi
  done
  if [ -n "${SQL_INSTANCE:-}" ]; then gcloud sql instances patch "$SQL_INSTANCE" --activation-policy=NEVER -q; fi
}

cmd_start() {
  need VM_ZONE generator
  if [ -n "${SQL_INSTANCE:-}" ]; then gcloud sql instances patch "$SQL_INSTANCE" --activation-policy=ALWAYS -q; fi
  for v in $INSTANCES; do
    if exists "$v"; then gcloud compute instances start "$v" --zone="$VM_ZONE"; fi
  done
  cmd_endpoints
}

cmd_mock_delete() {
  need VM_ZONE generator
  if exists mock; then gcloud compute instances delete mock --zone="$VM_ZONE" -q; fi
  forget IP_mock
}

cmd_down() {
  if [ "${1:-}" != "--yes" ]; then
    read -r -p "Hapus SEMUA VM, Cloud SQL, Cloud Run, dan image? Ketik hapus: " answer
    [ "$answer" = hapus ] || die "dibatalkan"
  fi
  gcloud run services delete "$RUN_SERVICE" --region="$REGION" -q 2>/dev/null || true
  local list=""
  for v in $INSTANCES; do
    if exists "$v"; then list="$list $v"; fi
  done
  if [ -n "$list" ]; then gcloud compute instances delete $list --zone="$VM_ZONE" -q; fi
  if [ -n "${SQL_INSTANCE:-}" ]; then gcloud sql instances delete "$SQL_INSTANCE" -q 2>/dev/null || true; fi
  gcloud artifacts repositories delete "$AR_REPO" --location="$REGION" -q 2>/dev/null || true
  for key in SQL_INSTANCE DB_IP DB_PASS IMAGE IMAGE_DIGEST RUN_URL IP_generator IP_mock IP_vm_s IP_vm_m IP_vm_l; do forget "$key"; done
  cmd_status
}

usage() {
  cat <<USAGE
Pemakaian: deploy/gcp/gcp.sh <perintah>

  infra                 API, IP privat Cloud SQL, Artifact Registry, service account
  generator             VM generator (mencoba zona lain bila kapasitas habis)
  sql                   Cloud SQL PostgreSQL 18 di zona generator
  image                 Build dan push image dari commit saat ini
  mock                  VM mock server (port 8090)
  mock-set [--delay ms] [--jitter ms] [--workers n]
  mock-delete           Hapus VM mock server
  backends [target...]  vm-s, vm-m, vm-l, cloudrun (default semua)
  config                Siapkan repo, .env, dan experiment.json di generator
  logsink               Salin log aplikasi dan log runner ke BigQuery (research_logs)
  runner-logs           Kirim file *.log runner di generator ke Cloud Logging (saat tidak ada run)
  endpoints             Tampilkan alamat backend
  status                Daftar resource
  stop | start          Hentikan atau nyalakan kembali VM dan Cloud SQL
  down [--yes]          Hapus semua resource berbiaya

Konfigurasi dibaca dan disimpan di $ENV_FILE
USAGE
}

case ${1:-} in
  infra) cmd_infra ;;
  generator) cmd_generator ;;
  sql) cmd_sql ;;
  image) cmd_image ;;
  mock) cmd_mock ;;
  mock-set) shift; cmd_mock_set "$@" ;;
  mock-delete) cmd_mock_delete ;;
  backends) shift; cmd_backends "$@" ;;
  config) cmd_config ;;
  logsink) cmd_logsink ;;
  runner-logs) cmd_runner_logs ;;
  endpoints) cmd_endpoints ;;
  status) cmd_status ;;
  stop) cmd_stop ;;
  start) cmd_start ;;
  down) shift; cmd_down "$@" ;;
  *) usage ;;
esac
