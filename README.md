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

Langkah selanjutnya ditambahkan bertahap.
