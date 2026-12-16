# umkm-deploy-benchmark

Prototype backend toko online UMKM untuk skripsi *Analisis Efisiensi Biaya dan Performa Deployment Virtual Machine dan Serverless Container pada Backend Aplikasi Toko Online Berskala UMKM*.

Stack (sesuai BAB 2–3):
- Node.js + Hono
- PostgreSQL 18 (Cloud SQL)
- Satu Docker image untuk VM (Compute Engine) dan Google Cloud Run
- Grafana k6 sebagai load generator

## Persiapan

```bash
npm install
cp .env.example .env
```

## Database lokal (PostgreSQL 18)

```bash
docker compose up -d db     # nyalakan
docker compose ps           # status harus "healthy"
docker compose down         # matikan
```

## Skema database (Gambar 3.3)

```bash
docker compose exec -T db psql -U postgres -d toko -v ON_ERROR_STOP=1 < database/schema.sql
docker compose exec db psql -U postgres -d toko -c '\dt'
```

## Dataset baseline (Subbab 3.4.4)

```bash
npm run db:init      # buat skema (bila belum) + isi dataset baseline
npm run db:verify    # periksa baseline, harus "ok": true
npm run db:reset     # kembalikan ke baseline yang identik (fixed seed)
```

Manifest ID untuk k6 ditulis ke `data/manifest/baseline.json`.

Komposisi mengikuti Tabel 3.6. `R` diberikan lewat `--dataset-rps` (kandidat RPS saat kalibrasi, 2 × RPS Heavy saat pengujian utama).

| Kelompok | Jumlah | Dipakai oleh |
|---|---|---|
| Produk dan inventory | 1.000 | semua endpoint |
| Kategori | 20 | `GET /products/:id` |
| Pengguna | ⌈R × 10⌉ (Persamaan 3.1) | pemilik cart dan pesanan |
| Keranjang aktif | satu per pengguna | `GET /carts/:id`, `POST/PATCH /carts/...` |
| Pesanan historis | 10 × pengguna | `GET /orders/:id` |
| Transaction-ready cart | `--checkout-carts` | `POST /checkout`, satu cart sekali pakai |
| Item per cart dan pesanan | 1–10 produk, kuantitas 1–5 | semua cart dan pesanan |
| Stok awal | total kuantitas pada seluruh transaction-ready cart | `POST /checkout` |

```bash
npm run db:reset -- --dataset-rps 20 --checkout-carts 1900
```

Runner menghitung jumlah transaction-ready cart secara otomatis: ⌈R × durasi × porsi checkout⌉ + jumlah checkout dalam satu siklus 200 request (20 Light, 40 Medium, 100 Heavy).

## Menjalankan backend

```bash
npm start              # satu worker (VM-S / Cloud Run)
WORKERS=2 npm start    # dua worker (VM-M); VM-L memakai WORKERS=4
```

### Endpoint Read (Tabel 3.3)

| Method | Endpoint |
|---|---|
| GET | `/products?limit=&offset=` |
| GET | `/products/search?q=` |
| GET | `/products/:id` |
| GET | `/orders/:id` |
| GET | `/carts/:id` |

### Endpoint Mixed Read/Write (Tabel 3.3)

| Method | Endpoint | Body |
|---|---|---|
| POST | `/carts/:id/items` | `{"product_id": 1, "quantity": 1}` |
| PATCH | `/carts/:id/items/:itemId` | `{"quantity": 2}` |

Hanya cart berstatus `active` yang dapat diubah; `quantity` 1–10. Kedua endpoint berjalan dalam satu transaksi dengan baris cart dikunci (`FOR UPDATE`) sehingga perubahan bersamaan pada cart yang sama diproses bergiliran.

### Endpoint Transactional (Tabel 3.3, Gambar 3.4)

| Method | Endpoint | Body |
|---|---|---|
| POST | `/checkout` | `{"cart_id": 3001}` |

Alur: BEGIN → validasi cart dan produk → cek stok → buat order dan order_items → Conditional Stock Update → cart menjadi `checked_out` → COMMIT.
Kegagalan → ROLLBACK; transient database error (40001/40P01) di-retry maksimal satu kali.
Status COMMIT yang belum pasti diverifikasi tanpa retry otomatis.
Header opsional `X-Checkout-Attempt-Id` (dibuat otomatis bila kosong). Setiap percobaan dicatat sebagai log `type: "checkout"`.

Health check: `GET /health`, `GET /health/db`. Header opsional `X-Run-Id` dicatat di setiap baris log.

## Uji fungsi

```bash
npm run db:reset
npm start                 # terminal lain
npm run test:smoke        # 12 kasus, semua harus PASS
npm run db:verify-run     # integritas transaksi, harus "ok": true
npm run db:reset
```

## Uji konkurensi Conditional Stock Update (Subbab 3.4.4)

```bash
npm run db:reset
npm start                    # terminal lain
npm run test:concurrency     # 14 pemeriksaan, semua harus PASS
npm run db:reset
```

Skenario:
1. 20 checkout bersamaan, stok hanya 5 → tepat 5 berhasil, stok akhir 0.
2. Permintaan 3 unit, stok 2 → ditolak, stok tidak berubah.
3. 8 checkout bersamaan dengan dua produk (stok A=10, B=3) → tepat 3 berhasil, A=7, B=0.
4. Cart yang sama di-checkout 10x bersamaan → tepat 1 berhasil, stok berkurang sekali.
5. 10 tambah item produk yang sama ke satu cart bersamaan → tetap satu baris dengan jumlah 10.

Pengujian ini terpisah dari kalibrasi dan pengujian performa, dan mengubah data sehingga database harus di-reset setelahnya.

## Docker image

Satu image dipakai untuk seluruh deployment (VM-S/M/L dan Cloud Run). Jumlah worker diatur lewat env `WORKERS` saat container dijalankan.

```bash
docker compose --profile app up -d --build    # build image + jalankan backend di container
docker compose --profile app ps
docker compose logs -f app                     # lihat log JSON
docker compose --profile app down              # matikan
```

Uji di container memakai perintah yang sama (`npm run test:smoke`, `npm run test:concurrency`) dengan backend di port 8080.

## Load test Grafana k6 (Subbab 3.3.4, 3.4.2, 3.4.3)

Open-model arrival rate: satu iterasi = satu request. RPS pecahan didukung (`rate = RPS × 100`, `timeUnit = 100s`).

```bash
npm run db:reset
k6 run -e WORKLOAD=heavy -e RPS=20 -e DURATION=1m -e RUN_ID=COBA-1 loadtest/main.js
npm run db:verify-run
npm run db:reset
```

| Variabel | Default | Keterangan |
|---|---|---|
| `BASE_URL` | `http://localhost:8080` | Alamat backend yang diuji |
| `WORKLOAD` | `heavy` | `light`, `medium`, `heavy` (Tabel 3.4) |
| `PATTERN` | `steady` | `steady`, `rampup`, `spike` (Subbab 3.7.2) |
| `RPS` | `10` | Target request rate |
| `DURATION` | `3m` | Durasi pengamatan |
| `RUN_ID` | `LOCAL` | Dikirim sebagai header `X-Run-Id` |
| `SEED` | `20261123` | Seed urutan endpoint dan identifier |
| `PRE_VUS` / `MAX_VUS` | ⌈RPS puncak × 10⌉ | Kapasitas eksekusi k6 (Persamaan 3.1); RPS puncak = RPS × 1 (steady), 1,5 (rampup), 2 (spike) |
| `TIMEOUT` | `10s` | HTTP timeout per request |
| `MANIFEST` | `../data/manifest/baseline.json` | Daftar ID hasil seed |
| `SUMMARY_FILE` | kosong | Simpan ringkasan run ke file JSON |

Pola trafik (R = `RPS`, durasi = `DURATION`, pengujian utama 10 menit):

| Pola | Bentuk | Volume |
|---|---|---|
| `steady` | R konstan | 10 R·menit |
| `rampup` | naik linear 0,5 R → 1,5 R | 10 R·menit |
| `spike` | 0,75 R selama 40% durasi → 2 R selama 20% → 0,75 R selama 40% | 10 R·menit |

```bash
k6 run -e WORKLOAD=heavy -e PATTERN=spike -e RPS=20 -e DURATION=10m loadtest/main.js
```

Distribusi endpoint (Tabel 3.5) diterapkan per blok 200 request yang urutannya diacak dengan seed, sehingga proporsi setiap endpoint tepat dan urutannya sama di semua deployment. Setiap cart checkout dipakai sekali, sehingga database harus di-reset sebelum setiap run.

## Mock server: readiness check dan pilot generator check (Subbab 3.3.4)

Mock server memberi respons terkontrol tanpa database, untuk memeriksa kesiapan load generator, bukan performa backend.

| Variabel | Default | Keterangan |
|---|---|---|
| `MOCK_PORT` | `8090` | Port mock server |
| `MOCK_WORKERS` | `1` | Jumlah proses |
| `MOCK_DELAY_MS` | `0` | Penundaan buatan per request |
| `MOCK_DELAY_JITTER_MS` | `0` | Tambahan penundaan acak 0..n ms |

Readiness check (10 RPS, sebelum kalibrasi):

```bash
MOCK_WORKERS=2 npm run mock                       # terminal 1
k6 run -e BASE_URL=http://localhost:8090 -e RPS=10 -e DURATION=3m -e RUN_ID=READINESS loadtest/main.js
```

Pilot generator check (distribusi Heavy, pola spike sampai 2 × RPS Heavy, dengan penundaan buatan):

```bash
MOCK_WORKERS=2 MOCK_DELAY_MS=800 MOCK_DELAY_JITTER_MS=0 npm run mock
k6 run -e BASE_URL=http://localhost:8090 -e WORKLOAD=heavy -e PATTERN=spike -e RPS=<RPS_HEAVY> -e DURATION=10m -e RUN_ID=PILOT loadtest/main.js
```

Penundaan 800 ms sesuai batas p95. VU otomatis ⌈2 × RPS Heavy × 10⌉ karena pola spike. Generator dinyatakan siap bila target beban tercapai, `dropped_iterations` = 0, CPU generator ≤ 80% dan memori ≤ 90%. Bila generator jenuh, tingkatkan kapasitas mesin generator lalu ulangi.

Keberhasilan request dihitung dari status HTTP 200–299 (`http.expectedStatuses`). Redirect tidak diikuti (`maxRedirects: 0`) sehingga status 3xx dihitung gagal.

## Runner satu run (Subbab 3.6.3, Gambar 3.6)

```bash
npm run bench -- --deployment local --workload heavy --pattern steady --rps 20 --duration 1m
```

Urutan otomatis: reset baseline → verifikasi baseline → health check → (Cloud Run) tunggu instance count = 0 → k6 → verifikasi pasca-run → simpan hasil.

| Opsi | Default | Keterangan |
|---|---|---|
| `--deployment` | `local` | `vm-s`, `vm-m`, `vm-l`, `cloudrun`, `local` |
| `--workload` | `heavy` | `light`, `medium`, `heavy` |
| `--pattern` | `steady` | `steady`, `rampup`, `spike` |
| `--rps` | `10` | Target request rate |
| `--duration` | `10m` | Durasi pengamatan |
| `--base-url` | `http://localhost:8080` | Alamat backend |
| `--run-id` | otomatis | `<deployment>-<workload>-<pattern>-<waktu>` |
| `--checkout-carts` | ⌈R × durasi × porsi⌉ + siklus | Jumlah transaction-ready cart |
| `--dataset-rps` | RPS puncak | R untuk jumlah pengguna, keranjang aktif, dan pesanan historis |
| `--pre-vus` / `--max-vus` | ⌈RPS puncak × 10⌉ | Kapasitas eksekusi k6 (Persamaan 3.1) |
| `--instance-count-cmd` | kosong | Perintah yang mencetak jumlah instance Cloud Run |
| `--instance-metric-delay` | `180` | Jeda (detik) sebelum instance count pertama dibaca, mengikuti sampling 60 detik dan keterlambatan data hingga 120 detik pada metrik Cloud Run |
| `--zero-wait-timeout` | `1800` | Batas tunggu (detik) instance Cloud Run kembali ke nol |
| `--raw-metrics` | `1` | `0` untuk tidak menyimpan metrik mentah k6 (`gcp.sh config` memasang `RAW_METRICS=0` di generator karena output JSON per sampel membebani CPU generator pada RPS tinggi) |
| `--generator-monitoring` | `auto` | `auto` membaca CPU/memori generator dari Cloud Monitoring bila runner berjalan di VM GCP; `required` sama dengan `auto` tetapi run menjadi REVIEW bila generator tidak terdeteksi (dipasang otomatis oleh `gcp.sh config`); `off` untuk mematikan |
| `--telemetry-wait` | `300` | Batas tunggu (detik) data Ops Agent masuk ke Cloud Monitoring |

Hasil tersimpan di `data/runs/<RUN_ID>/`: `meta.json` (konfigurasi, versi, observation window), `k6-summary.json`, `k6-raw.json.gz`, `baseline-verify.json`, `postrun-verify.json`, `generator-telemetry.json` (hanya di VM GCP), log setiap tahap, dan `result.json`.

Jumlah instance Cloud Run dibaca dengan `node runner/cloudrun-instances.js [--service backend] [--region asia-southeast1] [--window 300]`, yang mencetak nilai maksimum metrik `run.googleapis.com/container/instance_count` (state `active` + `idle`) selama 300 detik terakhir dan mencetak `0` bila tidak ada data instance pada rentang tersebut. Isi `deployments.cloudrun.instance_count_cmd` dengan `node runner/cloudrun-instances.js`. Syaratnya sama dengan telemetri generator: service account `roles/monitoring.viewer` dan scope `cloud-platform`.

Kejenuhan load generator (Subbab 3.3.4) dibaca dari metrik Ops Agent `agent.googleapis.com/cpu/utilization` (100 − idle) dan `agent.googleapis.com/memory/percent_used` (state `used`), rata-rata per menit selama observation window. Syarat VM load generator: Ops Agent terpasang, service account memiliki peran `roles/monitoring.viewer`, dan access scope `cloud-platform`.

Status run:
- `INVALID`: reset/verifikasi baseline gagal, health check gagal, cart checkout kurang, instance tidak kembali ke nol, k6 berhenti tidak normal, atau generator jenuh (CPU > 80% atau memori > 90% pada salah satu menit).
- `VALID` dengan verdict `FAIL`: ada `dropped_iterations` tanpa kejenuhan generator (berasal dari backend).
- `REVIEW`: telemetri generator tidak lengkap di VM GCP, atau ada `dropped_iterations` saat runner tidak berjalan di VM GCP; putuskan dengan `decide`.
- `VALID`: lainnya. Verdict PASS/FAIL memakai Tabel 3.9 (p95 ≤ 800 ms, error rate ≤ 0,1%, STR ≥ 99,9%).

## Ops Agent pada VM (Subbab 3.3.4, Subbab Metrik dan Sumber Data)

Dipasang pada VM-S, VM-M, VM-L, dan VM load generator:

```bash
bash deploy/vm/setup-ops-agent.sh
```

Skrip memasang Ops Agent bila belum ada, menyalin `deploy/vm/ops-agent-config.yaml` ke `/etc/google-cloud-ops-agent/config.yaml`, lalu me-restart agent. Konfigurasi menambahkan pipeline `backend` yang membaca log container Docker (`/var/lib/docker/containers/*/*-json.log`) dan mengirimkannya ke Cloud Logging; metrik CPU dan memori dikumpulkan oleh konfigurasi bawaan agent.

Container backend di VM dijalankan dengan logging driver `json-file` (bawaan Docker) dan rotasi file:

```bash
docker run -d --name backend --restart unless-stopped \
  --log-driver json-file --log-opt max-size=50m --log-opt max-file=5 \
  -p 8080:8080 -e DATABASE_URL=... -e WORKERS=<1|2|4> -e DB_POOL_MAX=5 -e LOG_REQUESTS=1 <IMAGE>
```

Di Cloud Logging, baris application log dari VM berada pada `jsonPayload.log` (dibungkus format Docker), sedangkan dari Cloud Run langsung pada `jsonPayload`. Isi baris JSON-nya sama, termasuk `ts`, `type`, `route`, `status`, dan `run_id`.

## Notifikasi ke HP (ntfy)

1. Buat nama topik acak: `echo "skripsi-$(openssl rand -hex 8)"`.
2. Pasang aplikasi ntfy di HP, lalu subscribe ke topik tersebut.
3. Isi `"notify_topic"` di `experiment.json` dengan nama topik itu.
4. Uji: `npm run notify-test`.

Runner mengirim notifikasi saat run INVALID atau REVIEW (runner berhenti), kondisi UNRESOLVED, satu blok selesai, satu fase selesai, serta saat kalibrasi selesai atau dihentikan. Isi notifikasi hanya Run ID dan status, tanpa alamat atau kredensial. Kosongkan `notify_topic` untuk mematikan notifikasi.

## Kalibrasi pendahuluan (Subbab 3.5, Gambar 3.5)

Isi bagian `calibration` di `experiment.json` beserta `deployments.vm-s.base_url` dan `deployments.vm-l.base_url`:

| Kunci | Default | Keterangan |
|---|---|---|
| `start_rps` | `10` | Kandidat awal R0 |
| `factor` | `2` | Faktor geometris q |
| `min_rps` | `1.25` | Batas minimum downward fallback |
| `duration` | `3m` | Durasi setiap run kalibrasi |
| `max_rps` | `null` | Batas atas opsional; melewatinya dicatat sebagai keterbatasan pengukuran |

```bash
npm run calibrate -- start
npm run calibrate -- run
npm run calibrate -- status
npm run calibrate -- decide --as FAIL --reason "dropped_iterations berasal dari backend"
npm run calibrate -- delete
npm run calibrate -- delete --force
```

Alur otomatis:
- Initial search: 10, 20, 40, 80, ... RPS dengan workload Heavy selama 3 menit, diuji berurutan pada VM-S lalu VM-L dengan reset baseline sebelum setiap run.
- VM-L PASS: kandidat layak, lanjut ke RPS × 2.
- VM-L FAIL valid sebelum ada kandidat layak: downward fallback (RPS ÷ 2) sampai 1,25 RPS; FAIL pada 1,25 RPS menghentikan kalibrasi.
- VM-L FAIL valid setelah ada kandidat layak: confirmation run pada VM-L sampai terkumpul 5 run VALID. PASS ≤ 3 menjadi confirmed first-failure boundary; PASS ≥ 4 berarti kandidat lolos dan pencarian berlanjut.
- Run INVALID menghentikan runner untuk investigasi; `run` berikutnya mengulang uji yang sama. Tiga INVALID berturut-turut menjadi UNRESOLVED: pada VM-L sebelum ada kandidat layak kalibrasi dihentikan, setelahnya dicatat sebagai keterbatasan pengukuran. UNRESOLVED pada VM-S hanya dicatat.
- Run REVIEW diputuskan dengan `decide`: `VALID` memakai verdict hasil pengukuran, `FAIL` untuk keterbatasan backend, `INVALID` untuk keterbatasan generator.
- Himpunan F berisi kandidat yang lolos pada VM-L di bawah boundary. Bila kurang dari tiga, local grid refinement menguji titik tengah geometris √(Ra × Rb) dibulatkan 0,01 RPS pada interval terlebar.
- RPS Light, Medium, Heavy dipilih dengan Persamaan 3.4–3.9 dan ditampilkan pada akhir `status`; salin ke `rps` di `experiment.json`.

Hasil: `data/calibration/state.json`, `data/calibration/calibration-log.csv` (calibration log), dan folder setiap run di `data/runs/cal-*`.

## Runner blok acak (Subbab 3.6.2, 3.6.4, 3.7.3, Gambar 3.6)

Salin konfigurasi lalu isi alamat setiap deployment dan RPS hasil kalibrasi:

```bash
cp experiment.example.json experiment.json
```

| Kunci | Keterangan |
|---|---|
| `duration` | Durasi tiap run (`10m`) |
| `dataset_seed` | Seed dataset |
| `zero_wait_timeout_s` | Batas tunggu instance Cloud Run kembali ke nol |
| `rps.light/medium/heavy` | Target RPS per workload hasil kalibrasi |
| `deployments.<nama>.base_url` | Alamat `vm-s`, `vm-m`, `vm-l`, `cloudrun` |
| `deployments.cloudrun.instance_count_cmd` | Perintah yang mencetak jumlah instance Cloud Run |

Membuat rencana (urutan diacak dengan seed dan disimpan; rencana tidak bisa dibuat ulang):

```bash
npm run block -- plan --phase steady
npm run block -- plan --phase dynamic --vm vm-s
npm run block -- plan --phase escalation --vm vm-m
```

| Fase | Isi |
|---|---|
| `steady` | 5 blok × 12 kondisi (4 deployment × 3 workload) |
| `dynamic` | 5 blok × 4 kondisi (ramp-up/spike Heavy pada VM pembanding dan Cloud Run) |
| `escalation-<vm>` | 5 blok × 2 kondisi (ramp-up/spike Heavy pada VM tambahan) |

Menjalankan, melihat progres, dan memutuskan REVIEW:

```bash
npm run block -- run --phase steady
npm run block -- run --phase steady --until-block 1
npm run block -- status --phase steady
npm run block -- status --phase steady --block 2
npm run block -- decide --phase steady --as FAIL --reason "dropped_iterations berasal dari backend"
```

Menghapus rencana (seed wajib diisi sebagai konfirmasi):

```bash
npm run block -- delete --phase steady --seed 1
npm run block -- delete --phase steady --seed 1 --force
```

Tanpa `--force`, penghapusan hanya diizinkan bila rencana belum memiliki run sama sekali. Dengan `--force`, rencana dihapus beserta seluruh folder run miliknya. Penghapusan ditolak bila runner fase tersebut sedang berjalan.

Perilaku runner:
- Slot dijalankan berurutan sesuai rencana; setiap slot memanggil `runner/run.js`.
- Run `INVALID`: runner berhenti agar penyebab diinvestigasi dan diperbaiki; perintah `run` berikutnya mengulang slot yang sama dengan Run ID baru.
- Tiga percobaan INVALID berturut-turut pada satu slot: slot menjadi `UNRESOLVED` dan slot kondisi yang sama pada blok berikutnya menjadi `SKIPPED`.
- Run `REVIEW`: runner berhenti sampai diputuskan dengan `decide`: `VALID` (verdict hasil pengukuran), `FAIL` (valid, keterbatasan backend), atau `INVALID` (keterbatasan generator); keputusan disimpan di `data/runs/<RUN_ID>/decision.json`.
- Run yang terputus (laptop mati, Ctrl+C) dicatat INVALID `run_terputus` saat runner dijalankan lagi.
- `RPS`, durasi, VU = ⌈2 × RPS Heavy × 10⌉ (Persamaan 3.1), serta dataset final (R = 2 × RPS Heavy, cart = kebutuhan maksimum seluruh workload) dibekukan saat rencana dibuat; alamat deployment dibaca dari `experiment.json` setiap run.

Status setiap fase tersimpan di `data/blocks/<fase>/state.json`. Folder `data/` tidak masuk git, jadi cadangkan secara berkala.

Langkah selanjutnya ditambahkan bertahap.

## Lingkungan Google Cloud (`deploy/gcp/gcp.sh`)

Seluruh resource dibuat dan dihapus dari Cloud Shell dengan satu skrip. Konfigurasi dan nilai yang dihasilkan (zona, IP, password database, image) disimpan di `~/skripsi.env`, tidak pernah di-commit.

Isi minimal `~/skripsi.env`:

```bash
export PROJECT_ID=<project-id>
export REGION=asia-southeast1
export NTFY_TOPIC=<topik-ntfy>
```

| Resource | Spesifikasi |
|---|---|
| Generator | `c2d-standard-4` (4 vCPU, 16 GB), Debian 12, Node sesuai `docker/Dockerfile`, k6 2.4.0, Ops Agent, service account `k6-generator` |
| VM-S / VM-M / VM-L | `n1-custom-1-2048` / `n1-custom-2-4096` / `n1-custom-4-8192`, worker 1 / 2 / 4, Docker + Ops Agent, service account `backend-vm` |
| Cloud Run | 1 vCPU, 2 GiB, min 0, max 20, concurrency 80, billing berbasis request, Direct VPC egress |
| Cloud SQL | PostgreSQL 18 Enterprise, `db-custom-2-8192`, SSD 50 GB, zonal, hanya IP privat, di zona yang sama dengan VM |
| Mock server | `e2-standard-2`, port 8090, tanpa database |

Semua VM dan Cloud SQL ditempatkan di satu zona. Zona dipilih saat generator dibuat: bila kapasitas zona habis, skrip mencoba zona berikutnya di region yang sama.

Urutan penelitian:

```bash
deploy/gcp/gcp.sh infra
deploy/gcp/gcp.sh generator
deploy/gcp/gcp.sh sql
deploy/gcp/gcp.sh image
deploy/gcp/gcp.sh mock
deploy/gcp/gcp.sh config

deploy/gcp/gcp.sh backends vm-s vm-l cloudrun
deploy/gcp/gcp.sh config

deploy/gcp/gcp.sh mock-set --delay 800

deploy/gcp/gcp.sh mock-delete
deploy/gcp/gcp.sh backends vm-m
deploy/gcp/gcp.sh config
```

| Tahap | Perintah |
|---|---|
| Readiness check (mock, tanpa penundaan) | setelah `mock` dan `config` |
| Kalibrasi pendahuluan (VM-S, VM-L) | setelah `backends vm-s vm-l cloudrun` dan `config` |
| Pilot generator check (penundaan 800 ms) | setelah `mock-set --delay 800` |
| Pengujian utama | setelah `mock-delete`, `backends vm-m`, dan `config` |

VM-M dibuat setelah mock dihapus karena kuota proyek 12 vCPU (1 + 2 + 4 + 4 = 11 vCPU tanpa mock).

`config` menyalin repo pada commit yang sama dengan Cloud Shell ke generator, membuat `.env` (koneksi Cloud SQL), dan menulis `experiment.json` dari `experiment.example.json` dengan alamat deployment yang ada. Nilai `rps` yang sudah diisi di generator tidak ditimpa. Jalankan ulang `config` setelah menambah deployment atau setelah `git pull` di Cloud Shell.

Readiness check dan pilot generator check dijalankan di generator dengan runner yang sama terhadap mock server:

```bash
npm run bench -- --deployment mock --workload heavy --pattern steady --rps 10 --duration 3m --base-url http://<IP_mock>:8090
npm run bench -- --deployment mock --workload heavy --pattern spike --rps <RPS_HEAVY> --duration 10m --base-url http://<IP_mock>:8090
```

Pada run terhadap mock, hanya `metrics.achieved_rps`, `metrics.dropped_iterations`, `metrics.vus_max`, dan `generator` yang dinilai. Mock tidak menulis ke database sehingga STR bernilai 0 dan verdict FAIL tidak bermakna. Generator dinyatakan siap bila status `VALID`, `dropped_iterations` = 0, target RPS tercapai, dan `generator.saturated` = `false`.

`config` juga memasang `GOGC=off` dan `GOMEMLIMIT=12GiB` (ubah lewat `K6_GOMEMLIMIT`) untuk proses k6 di generator. Garbage collector Go hanya bekerja saat heap mendekati batas tersebut, sehingga CPU generator tidak habis untuk memindai ribuan VU yang dialokasikan sesuai Persamaan 3.1. Beban yang dikirim tidak berubah.

`image` hanya berjalan bila tidak ada perubahan yang belum di-commit; tag image adalah hash commit dan digest disimpan sebagai `IMAGE_DIGEST` untuk freeze register.

Lainnya:

```bash
deploy/gcp/gcp.sh status
deploy/gcp/gcp.sh endpoints
deploy/gcp/gcp.sh stop
deploy/gcp/gcp.sh start
deploy/gcp/gcp.sh down
```

Jejak bukti di sisi Google:

```bash
deploy/gcp/gcp.sh logsink
deploy/gcp/gcp.sh runner-logs
```

`logsink` membuat dataset BigQuery `research_logs` (lokasi US) dan log sink `research-logs` yang menyalin log aplikasi VM (`backend_container`), log Cloud Run `backend`, dan log runner generator (`runner_logs`) sejak sink dibuat. `runner-logs` memasang `deploy/gcp/generator-ops-agent.yaml` di generator sehingga setiap file `~/*.log` (misalnya `kalibrasi.log`, log blok) dikirim ke Cloud Logging; perintah ini menolak berjalan bila ada run karena Ops Agent di-restart. Generator yang dibuat setelah perubahan ini memasang konfigurasi tersebut otomatis. Baris `selesai` pada log runner memuat `metrics`, `checks`, dan `generator` sehingga hasil setiap run tercatat di Cloud Logging dengan cap waktu Google.

`stop` menghentikan semua VM dan Cloud SQL di antara sesi pengujian; IP internal tetap sama setelah `start`. `down` menghapus semua resource berbiaya dan meminta konfirmasi; jaringan, service account, dan budget tetap ada. Nama instance Cloud SQL dibuat baru setiap kali (`umkm-db-<waktu>`) karena nama yang sudah dihapus tidak dapat langsung dipakai ulang.

## Pricing snapshot (Subbab 3.8.3)

Tarif resmi diambil dari Cloud Billing Catalog API dan disimpan beserta waktu pengambilan, region, mata uang, satuan, dan SKU. Jalankan di Cloud Shell pada hari pengujian:

```bash
gcloud services enable cloudbilling.googleapis.com
GOOGLE_ACCESS_TOKEN=$(gcloud auth print-access-token) PROJECT_ID=$PROJECT_ID npm run pricing
GOOGLE_ACCESS_TOKEN=$(gcloud auth print-access-token) PROJECT_ID=$PROJECT_ID npm run pricing -- --currency IDR
```

| Opsi | Default | Keterangan |
|---|---|---|
| `--region` | `asia-southeast1` | Region SKU |
| `--currency` | `USD` | Mata uang harga |
| `--out` | `data/pricing` | Folder hasil |
| `--timeout` | `300` | Batas waktu (detik) setiap permintaan ke Catalog API |

Hasil `data/pricing/pricing-snapshot-<tanggal>-<mata uang>.json` berisi:
- `selected`: tarif N1 custom (vCPU-jam dan GiB-jam), Cloud Run request-based (vCPU-detik, GiB-detik, request), serta Cloud SQL Enterprise zonal (vCPU, RAM, storage SSD). Untuk SKU bertingkat dipakai tingkat berbayar pertama sehingga free tier tidak ikut.
- `vm_rates`: tarif per jam dan per 10 menit VM-S, VM-M, VM-L (Persamaan 3.11).
- `review`: SKU yang tidak ditemukan atau memiliki lebih dari satu kandidat; periksa sebelum dipakai.
- `skus`: seluruh SKU ketiga layanan pada region tersebut sebagai arsip.
