#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if ! systemctl list-unit-files 'google-cloud-ops-agent.service' | grep -q google-cloud-ops-agent; then
  curl -sSO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh
  sudo bash add-google-cloud-ops-agent-repo.sh --also-install
fi
sudo install -m 644 ops-agent-config.yaml /etc/google-cloud-ops-agent/config.yaml
sudo systemctl restart google-cloud-ops-agent
sudo systemctl --no-pager status 'google-cloud-ops-agent*' | grep -E '^● |Active:'
