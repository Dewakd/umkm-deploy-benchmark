#!/usr/bin/env bash
set -euo pipefail
md() { curl -fsS -H "Metadata-Flavor: Google" "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1"; }
IMAGE=$(md image)
WORKERS=$(md workers)
DATABASE_URL=$(md database-url)
REPO=$(md repo)
COMMIT=$(md commit)
REGISTRY=${IMAGE%%/*}
if [ ! -f /opt/setup-done ]; then
  apt-get update
  apt-get install -y docker.io curl
  cd /tmp && curl -sSO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh && bash add-google-cloud-ops-agent-repo.sh --also-install
  curl -fsSL "https://raw.githubusercontent.com/$REPO/$COMMIT/deploy/vm/ops-agent-config.yaml" -o /etc/google-cloud-ops-agent/config.yaml
  systemctl restart google-cloud-ops-agent
  touch /opt/setup-done
fi
gcloud auth configure-docker "$REGISTRY" --quiet
docker rm -f backend 2>/dev/null || true
docker pull "$IMAGE"
docker run -d --name backend --restart unless-stopped --log-driver json-file --log-opt max-size=50m --log-opt max-file=5 -p 8080:8080 -e PORT=8080 -e WORKERS="$WORKERS" -e DB_POOL_MAX=5 -e DB_CONNECT_TIMEOUT_MS=10000 -e LOG_REQUESTS=1 -e DATABASE_URL="$DATABASE_URL" "$IMAGE"
