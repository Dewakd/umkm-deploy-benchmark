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

Langkah selanjutnya ditambahkan bertahap.
