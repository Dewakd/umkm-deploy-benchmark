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

| Kelompok | Default | Dipakai oleh |
|---|---|---|
| Produk / SKU | 1.000 | semua endpoint |
| Pesanan historis | 2.000 | `GET /orders/:id` |
| Cart baca | 500 | `GET /carts/:id` |
| Cart mixed | 500 | `POST/PATCH /carts/...` |
| Cart checkout (transaction-ready) | 5.000 | `POST /checkout`, satu cart sekali pakai |

Jumlah cart checkout dari kandidat RPS: `npm run db:reset -- --rps 80 --duration 180`
(N = ⌈R × durasi × 0,50 × 1,5⌉). Stok tiap produk = permintaan seluruh cart checkout × 2 + 100.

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
| `PRE_VUS` / `MAX_VUS` | `50` / `500` | Kapasitas eksekusi k6 |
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
MOCK_WORKERS=2 MOCK_DELAY_MS=200 MOCK_DELAY_JITTER_MS=100 npm run mock
k6 run -e BASE_URL=http://localhost:8090 -e WORKLOAD=heavy -e PATTERN=spike -e RPS=<RPS_HEAVY> -e DURATION=10m -e PRE_VUS=<n> -e MAX_VUS=<n> -e RUN_ID=PILOT loadtest/main.js
```

Generator dinyatakan siap bila target beban tercapai, `dropped_iterations` = 0, `vus_max` di bawah `MAX_VUS`, serta CPU dan memori generator tidak jenuh. Bila ada `dropped_iterations`, naikkan `PRE_VUS`/`MAX_VUS` lalu ulangi.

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
| `--checkout-carts` | `5000` | Jumlah cart checkout pada dataset |
| `--pre-vus` / `--max-vus` | `50` / `500` | Kapasitas eksekusi k6 |
| `--instance-count-cmd` | kosong | Perintah yang mencetak jumlah instance Cloud Run |
| `--raw-metrics` | `1` | `0` untuk tidak menyimpan metrik mentah k6 |

Hasil tersimpan di `data/runs/<RUN_ID>/`: `meta.json` (konfigurasi, versi, observation window), `k6-summary.json`, `k6-raw.json.gz`, `baseline-verify.json`, `postrun-verify.json`, log setiap tahap, dan `result.json`.

Status run:
- `INVALID`: reset/verifikasi baseline gagal, health check gagal, cart checkout kurang, instance tidak kembali ke nol, atau k6 berhenti tidak normal.
- `REVIEW`: ada `dropped_iterations` atau `vus_max` mencapai `MAX_VUS`; perlu diperiksa apakah berasal dari generator atau backend.
- `VALID`: lainnya. Verdict PASS/FAIL memakai Tabel 3.8 (p95 ≤ 800 ms, error rate ≤ 0,1%, STR ≥ 99,9%).

## Runner blok acak (Subbab 3.6.2, 3.6.4, 3.7.3, Gambar 3.6)

Salin konfigurasi lalu isi alamat setiap deployment dan RPS hasil kalibrasi:

```bash
cp experiment.example.json experiment.json
```

| Kunci | Keterangan |
|---|---|
| `duration` | Durasi tiap run (`10m`) |
| `checkout_carts` | Jumlah cart checkout pada dataset beku, harus cukup untuk RPS tertinggi |
| `dataset_seed` | Seed dataset |
| `pre_vus` / `max_vus` | Kapasitas eksekusi k6 hasil pilot generator check |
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
npm run block -- decide --phase steady --as VALID --reason "dropped_iterations berasal dari backend"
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
- Run `REVIEW`: runner berhenti sampai diputuskan `VALID` atau `INVALID` dengan `decide`; keputusan disimpan di `data/runs/<RUN_ID>/decision.json`.
- Run yang terputus (laptop mati, Ctrl+C) dicatat INVALID `run_terputus` saat runner dijalankan lagi.
- `RPS`, durasi, cart, dan kapasitas k6 dibekukan saat rencana dibuat; alamat deployment dibaca dari `experiment.json` setiap run.

Status setiap fase tersimpan di `data/blocks/<fase>/state.json`. Folder `data/` tidak masuk git, jadi cadangkan secara berkala.

Langkah selanjutnya ditambahkan bertahap.
