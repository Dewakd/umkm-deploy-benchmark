# Arsip data penelitian

Arsip ini berisi seluruh data mentah pengujian yang dipakai dalam skripsi. Hash SHA-256 di bawah dicatat di repositori ini sebagai bukti bahwa isi arsip tidak berubah sejak tanggal commit file ini.

| Atribut | Nilai |
|---|---|
| Nama file | `arsip-data-20261218T0408Z.tar.gz` |
| SHA-256 | `ded90aeb5be9ea440efc6e1b3d57d717fa9041d63cc877757e2e6a328df9deff` |
| Ukuran | 94 MB |
| Jumlah file di dalam arsip | 1.173, ditambah `MANIFEST.sha256` |
| Waktu pembuatan | 18 Desember 2026, 04:08 UTC |
| Dibuat di | VM load generator (`generator`, project `thesis-517217`, zona `asia-southeast1-b`) |

## Isi arsip

- `data/runs/`: hasil setiap run (metadata, ringkasan metrik k6, telemetri generator, log reset dan verifikasi baseline) untuk readiness check, pilot generator check, kalibrasi, run verifikasi, fase steady, fase dynamic (Heavy), diagnosis generator, dan fase dynamic-medium.
- `data/blocks/`: rencana dan status setiap fase berblok (steady, dynamic, dynamic-medium), termasuk random seed.
- `data/manifest/`: manifest dataset baseline.
- `experiment.json`: konfigurasi pengujian yang dibekukan (SHA-256 `516ff3d00fc1af7a2e11482b2ae6421ac32a8cc51bd66ce597a88f56136d587e`).
- Log runner: `kalibrasi.log`, `steady.log`, `dynamic.log`, `dynamic-medium.log`, dan log diagnosis.
- `git-log.txt` dan `git-head.txt`: riwayat commit kode yang dipakai.
- `MANIFEST.sha256`: hash SHA-256 setiap file di dalam arsip.

File `.env` yang memuat kredensial database tidak disertakan.

## Cara memverifikasi

Hash arsip:

```
shasum -a 256 arsip-data-20261218T0408Z.tar.gz
```

Hasilnya harus sama dengan nilai SHA-256 di tabel atas.

Hash setiap file di dalam arsip:

```
tar xzf arsip-data-20261218T0408Z.tar.gz
shasum -a 256 -c arsip-data-20261218T0408Z/MANIFEST.sha256
```

Kedua perintah dijalankan dari folder yang sama.

Setiap baris harus berstatus `OK`.

## Sumber bukti lain

Data dalam arsip dapat dicocokkan dengan catatan yang tersimpan di luar arsip: log aplikasi dan log runner di Cloud Logging dan dataset BigQuery `research_logs`, metrik Cloud Monitoring, audit log Compute Engine, ekspor Cloud Billing di dataset BigQuery `billing_export`, serta riwayat commit repositori ini.
