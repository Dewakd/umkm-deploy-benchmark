#!/usr/bin/env bash
set -euo pipefail
md() { curl -fsS -H "Metadata-Flavor: Google" "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1"; }
[ -f /opt/setup-done ] && exit 0
NODE_VERSION=$(md node-version)
K6_VERSION=$(md k6-version)
apt-get update
apt-get install -y git tmux postgresql-client curl xz-utils libatomic1
curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1
curl -fsSL "https://github.com/grafana/k6/releases/download/v$K6_VERSION/k6-v$K6_VERSION-linux-amd64.tar.gz" | tar -xz -C /usr/local/bin --strip-components=1 "k6-v$K6_VERSION-linux-amd64/k6"
cd /tmp && curl -sSO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh && bash add-google-cloud-ops-agent-repo.sh --also-install
curl -fsSL "https://raw.githubusercontent.com/$(md repo)/$(md commit)/deploy/gcp/generator-ops-agent.yaml" -o /etc/google-cloud-ops-agent/config.yaml
systemctl restart google-cloud-ops-agent
touch /opt/setup-done
