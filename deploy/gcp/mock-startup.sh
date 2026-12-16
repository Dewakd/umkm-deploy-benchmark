#!/usr/bin/env bash
set -euo pipefail
md() { curl -fsS -H "Metadata-Flavor: Google" "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1"; }
NODE_VERSION=$(md node-version)
REPO=$(md repo)
COMMIT=$(md commit)
if [ ! -f /opt/setup-done ]; then
  apt-get update
  apt-get install -y git curl xz-utils libatomic1
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1
  git clone -q "https://github.com/$REPO.git" /opt/umkm
  touch /opt/setup-done
fi
cd /opt/umkm && git fetch -q origin && git checkout -q "$COMMIT"
cat > /etc/umkm-mock.env <<ENV
MOCK_PORT=8090
MOCK_WORKERS=$(md mock-workers)
MOCK_DELAY_MS=$(md mock-delay-ms)
MOCK_DELAY_JITTER_MS=$(md mock-jitter-ms)
ENV
cat > /etc/systemd/system/umkm-mock.service <<'UNIT'
[Unit]
Description=UMKM mock server
After=network-online.target

[Service]
EnvironmentFile=/etc/umkm-mock.env
WorkingDirectory=/opt/umkm
ExecStart=/usr/local/bin/node mock/server.js
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable umkm-mock
systemctl restart umkm-mock
