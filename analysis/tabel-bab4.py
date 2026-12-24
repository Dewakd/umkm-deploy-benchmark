import argparse
import csv
import json
import re
import statistics as st
from collections import Counter, defaultdict
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--arsip", required=True, action="append")
ap.add_argument("--final", action="store_true")
ap.add_argument("--hasil", required=True)
ap.add_argument("--out", required=True)
a = ap.parse_args()
ARSIPS = [Path(x) for x in a.arsip]
ARSIP = ARSIPS[-1]
FINAL = a.final
HASIL = Path(a.hasil)
OUT = Path(a.out)
OUT.mkdir(parents=True, exist_ok=True)

DEPS = ["vm-s", "vm-m", "vm-l", "cloudrun"]
NAME = {"vm-s": "VM-S", "vm-m": "VM-M", "vm-l": "VM-L", "cloudrun": "Cloud Run"}
WLS = ["light", "medium", "heavy"]
WNAME = {"light": "Light", "medium": "Medium", "heavy": "Heavy"}
PATS = ["steady", "rampup", "spike"]
PNAME = {"steady": "Steady", "rampup": "Ramp-up", "spike": "Spike"}
FASE = {
    "cal": "Kalibrasi",
    "steady": "Steady (pengujian awal)" if FINAL else "Steady",
    "steady-ulang": "Steady Medium dan Heavy (pengujian ulang)",
    "dynamic": "Dinamis Heavy (rancangan awal)",
    "dynamic-medium": "Dinamis Medium (pengujian awal)" if FINAL else "Dinamis Medium (workload referensi)",
    "dynamic-ulang": "Dinamis Heavy (pengujian ulang)",
}
INSTRUMEN = ("readiness", "pilot", "verif", "diag")


def num(x, d=2):
    if x is None:
        return "–"
    s = f"{x:,.{d}f}"
    return s.replace(",", "§").replace(".", ",").replace("§", ".")


def jload(p):
    try:
        return json.loads(p.read_text())
    except FileNotFoundError:
        return None


def fase_of(run_id):
    if run_id.startswith("cal-"):
        return "cal"
    if run_id.startswith(INSTRUMEN):
        return "instrumen"
    for ulang in ("steady-ulang", "dynamic-ulang"):
        if run_id.startswith(f"{ulang}-"):
            return ulang
    if run_id.startswith("dynamic-medium-"):
        return "dynamic-medium"
    if run_id.startswith("dynamic-"):
        return "dynamic"
    if run_id.startswith("steady-"):
        return "steady"
    return "lain"


def parse(run_id):
    m = re.match(r"^(?:steady-ulang|steady|dynamic-ulang|dynamic-medium|dynamic)-b(\d)-(vm-s|vm-m|vm-l|cloudrun)-(light|medium|heavy)-(steady|rampup|spike)-a(\d+)$", run_id)
    return dict(block=int(m[1]), deployment=m[2], workload=m[3], pattern=m[4], attempt=int(m[5])) if m else {}


runs = []
for arsip in ARSIPS:
    for d in sorted(p for p in (arsip / "data" / "runs").iterdir() if p.is_dir()):
        res = jload(d / "result.json")
        summ = jload(d / "k6-summary.json")
        runs.append({"run_id": d.name, "sumber": fase_of(d.name), **parse(d.name), "result": res, "summary": summ})
ulangi = {r["workload"] for r in runs if r["sumber"] == "steady-ulang"}
if FINAL and not ulangi:
    raise SystemExit("--final membutuhkan arsip yang berisi fase steady-ulang")
for r in runs:
    f = r["sumber"]
    if FINAL:
        if f == "steady" and r.get("workload") in ulangi or f in ("dynamic", "dynamic-medium"):
            f = f"{f} (tidak dipakai)"
        elif f.endswith("-ulang"):
            f = f.removesuffix("-ulang")
    r["fase"] = f


def write_csv(name, rows):
    if not rows:
        return
    cols = list(dict.fromkeys(k for r in rows for k in r))
    with open(OUT / name, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(rows)


ARSIP_TEKS = ", ".join(f"`{x.name}`" for x in ARSIPS)
md = ["# Tabel bahan BAB 4", "", f"Sumber: arsip {ARSIP_TEKS} dan folder hasil analisis. Dibuat oleh `analysis/tabel-bab4.py`. Desimal memakai koma.", ""]

METRICS = [
    ("p95_ms", "p95 latency (ms)", 2, lambda r: r["summary"]["latency_ms"]["p95"]),
    ("median_ms", "Median response time (ms)", 2, lambda r: r["summary"]["latency_ms"]["med"]),
    ("throughput_rps", "Throughput (request/detik)", 2, lambda r: r["summary"]["achieved_rps"]),
    ("error_rate_pct", "Error rate (%)", 3, lambda r: r["result"]["metrics"]["error_rate"] * 100),
    ("str_pct", "Successful transaction rate (%)", 2, lambda r: r["result"]["metrics"]["str"] * 100),
]
DINAMIS = "dynamic" if FINAL else "dynamic-medium"
conds = [(f, d, w, p) for f in ["steady", DINAMIS] for w in WLS for d in DEPS for p in PATS]
desc = []
for f, d, w, p in conds:
    rs = [r for r in runs if r["fase"] == f and r.get("deployment") == d and r.get("workload") == w and r.get("pattern") == p and r["result"] and r["result"]["status"] == "VALID"]
    if not rs:
        continue
    row = {"fase": f, "deployment": d, "workload": w, "pattern": p, "n": len(rs)}
    for key, _, _, get in METRICS:
        v = [get(r) for r in rs]
        row[f"{key}_mean"] = st.mean(v)
        row[f"{key}_median"] = st.median(v)
        row[f"{key}_sd"] = st.stdev(v) if len(v) > 1 else 0.0
        row[f"{key}_min"] = min(v)
        row[f"{key}_max"] = max(v)
    desc.append(row)
write_csv("t1-statistik-deskriptif.csv", desc)
md += ["## T1. Statistik deskriptif per kondisi (run VALID, n = 5 per kondisi)", "", f"Fase steady (12 kondisi) dan dinamis {'Heavy' if FINAL else 'Medium'} (4 kondisi). SD = simpangan baku sampel.", ""]
for key, label, dec, _ in METRICS:
    md += [f"### T1-{METRICS.index((key, label, dec, _)) + 1}. {label}", "", "| Kondisi | n | Mean | Median | SD | Min | Maks |", "|---|---|---|---|---|---|---|"]
    for r in desc:
        k = f"{NAME[r['deployment']]} · {WNAME[r['workload']]} · {PNAME[r['pattern']]}"
        md.append(f"| {k} | {r['n']} | " + " | ".join(num(r[f'{key}_{s}'], dec) for s in ["mean", "median", "sd", "min", "max"]) + " |")
    md.append("")

calrows = {r["run_id"]: r for r in csv.DictReader(open(ARSIP / "data" / "calibration" / "calibration-log.csv"))}
terputus = set()
for arsip in ARSIPS:
    for state in (arsip / "data" / "blocks").glob("*/state.json"):
        for e in jload(state)["entries"]:
            terputus |= {t["run_id"] for t in e["attempts"] if "run_terputus" in (t.get("invalid_reasons") or [])}
pel = []
for f in ["cal", "steady", "dynamic", "dynamic-medium", "steady-ulang", "dynamic-ulang", "instrumen"]:
    rs = [r for r in runs if r["sumber"] == f]
    if not rs:
        continue
    c = Counter()
    alasan = Counter()
    for r in rs:
        res = r["result"]
        if res is None:
            cr = calrows.get(r["run_id"])
            if cr and cr["status_run"] == "INVALID":
                c["INVALID"] += 1
                alasan[(cr["alasan"] or "run_terputus").split(":")[0]] += 1
            elif r["run_id"] in terputus:
                c["INVALID"] += 1
                alasan["run_terputus"] += 1
            else:
                c["dihentikan"] += 1
            continue
        c[res["status"]] += 1
        if res.get("verdict"):
            c[res["verdict"]] += 1
        for x in res.get("invalid_reasons", []):
            alasan[x.split(":")[0]] += 1
        for x in res.get("review_reasons", []):
            alasan["review: " + x.split(":")[0]] += 1
    pel.append({"fase": FASE.get(f, "Uji instrumen (mock, pilot, verifikasi, diagnosis)"), "percobaan": len(rs), "valid": c["VALID"], "invalid": c["INVALID"], "review": c["REVIEW"], "dihentikan": c["dihentikan"], "pass": c["PASS"], "fail": c["FAIL"], "alasan": "; ".join(f"{k} ({v})" for k, v in alasan.items())})
write_csv("t2-pelaksanaan-run.csv", pel)
md += ["## T2. Ringkasan pelaksanaan run", "", "| Fase | Percobaan | VALID | INVALID | REVIEW | Dihentikan | PASS | FAIL | Alasan INVALID/REVIEW |", "|---|---|---|---|---|---|---|---|---|"]
for r in pel:
    md.append(f"| {r['fase']} | {r['percobaan']} | {r['valid']} | {r['invalid']} | {r['review']} | {r['dihentikan']} | {r['pass']} | {r['fail']} | {r['alasan'] or '–'} |")
md += ["", "Catatan: kalibrasi menghitung setiap percobaan (termasuk ulangan a2/a3). Baris uji instrumen bukan bagian dari analisis dan hanya dicantumkan untuk transparansi.", ""]

gen = []
for f in ["cal", "steady", "dynamic-medium", "steady-ulang", "dynamic-ulang"]:
    rs = [r for r in runs if r["sumber"] == f and r["result"] and r["result"].get("generator", {}).get("available")]
    valid = [r for r in rs if r["result"]["status"] == "VALID"]
    if not rs:
        continue
    cpu_v = [r["result"]["generator"]["cpu_max_pct"] for r in valid]
    mem_v = [r["result"]["generator"]["memory_max_pct"] for r in valid]
    jenuh = sum(1 for r in rs if r["result"]["generator"].get("saturated"))
    gen.append({"fase": FASE[f], "run_bertelemetri": len(rs), "run_valid": len(valid), "cpu_maks_median_valid": st.median(cpu_v) if cpu_v else None, "cpu_maks_tertinggi_valid": max(cpu_v) if cpu_v else None, "memori_maks_tertinggi_valid": max(mem_v) if mem_v else None, "run_generator_jenuh": jenuh})
write_csv("t3-validasi-generator.csv", gen)
md += ["## T3. Validasi generator per fase", "", "Batas: CPU 80%, memori 90%. Run dengan generator jenuh otomatis INVALID dan tidak dianalisis.", "", "| Fase | Run bertelemetri | Run VALID | CPU maks (median, VALID) | CPU maks tertinggi (VALID) | Memori maks tertinggi (VALID) | Run generator jenuh |", "|---|---|---|---|---|---|---|"]
for r in gen:
    md.append(f"| {r['fase']} | {r['run_bertelemetri']} | {r['run_valid']} | {num(r['cpu_maks_median_valid'])}% | {num(r['cpu_maks_tertinggi_valid'])}% | {num(r['memori_maks_tertinggi_valid'])}% | {r['run_generator_jenuh']} |")
md.append("")

cal = list(csv.DictReader(open(ARSIP / "data" / "calibration" / "calibration-log.csv")))
final = {}
for r in cal:
    final[(int(r["rps"]), r["deployment"])] = r
tries = Counter((int(r["rps"]), r["deployment"]) for r in cal)
kal = []
for rps in sorted({k[0] for k in final}):
    row = {"rps": rps}
    for d in ["vm-s", "vm-l"]:
        r = final.get((rps, d))
        if not r:
            continue
        valid = r["status_run"] == "VALID"
        row[f"{d}_status"] = r["status_kalibrasi"] if valid else f"UNRESOLVED ({tries[(rps, d)]}× INVALID)"
        row[f"{d}_percobaan"] = tries[(rps, d)]
        row[f"{d}_p95_ms"] = float(r["p95_ms"]) if valid and r["p95_ms"] else None
        row[f"{d}_error_pct"] = float(r["error_rate"]) * 100 if valid and r["error_rate"] else (0.0 if valid else None)
        row[f"{d}_alasan"] = r["alasan"]
    kal.append(row)
write_csv("t4-kalibrasi.csv", kal)
log = next(ARSIP / n for n in ("kalibrasi-ulang.log", "kalibrasi.log") if (ARSIP / n).exists()).read_text().splitlines()
ringkas = [next(l for l in reversed(log) if l.startswith(p)) for p in ("Keterbatasan pengukuran", "Himpunan kandidat", "Indeks:", "RPS final") if any(l.startswith(p) for l in log)]
md += ["## T4. Hasil kalibrasi (percobaan terakhir per kandidat RPS)", "", "| RPS | VM-S status | VM-S p95 (ms) | VM-S error (%) | VM-L status | VM-L p95 (ms) | VM-L error (%) | Percobaan (S/L) |", "|---|---|---|---|---|---|---|---|"]
for r in kal:
    md.append(f"| {r['rps']} | {r.get('vm-s_status', '–')} | {num(r.get('vm-s_p95_ms'))} | {num(r.get('vm-s_error_pct'), 2)} | {r.get('vm-l_status', '–')} | {num(r.get('vm-l_p95_ms'))} | {num(r.get('vm-l_error_pct'), 2)} | {r.get('vm-s_percobaan', '–')}/{r.get('vm-l_percobaan', '–')} |")
md += ["", "Run INVALID (generator jenuh atau run terputus) tidak dipakai sebagai hasil ukur, sehingga p95 dan error rate-nya tidak dicantumkan. Pada 320 RPS VM-S, percobaan pertama terputus (run_terputus) lalu diulang.", "", "Ringkasan dari log kalibrasi:", ""] + [f"- {l}" for l in ringkas] + [""]
if FINAL:
    md += ["Kandidat 10 sampai 640 RPS diuji pada Cloud SQL 2 vCPU/8 GB, sedangkan hasil akhir 1.280 dan 2.560 RPS diperoleh pada Cloud SQL 8 vCPU/32 GB.", ""]

kel = {(r["phase"], r["deployment"], r["workload"], r["pattern"]): r for r in csv.DictReader(open(HASIL / "kelayakan.csv"))}
cost = {(r["phase"], r["deployment"], r["workload"], r["pattern"]): r for r in csv.DictReader(open(HASIL / "biaya-per-kondisi.csv"))}
dmap = {(r["fase"], r["deployment"], r["workload"], r["pattern"]): r for r in desc}
rq = []
for w in WLS:
    for d in DEPS:
        k = ("steady", d, w, "steady")
        kl = kel.get(k, {})
        c = cost.get(k, {})
        ds = dmap.get(k, {})
        laju = float(c["laju_median_per_jam_usd"]) if c.get("laju_median_per_jam_usd") else None
        rq.append({"workload": w, "deployment": d, "pass_valid": f"{kl.get('pass', '')}/{kl.get('valid', '')}", "status": kl.get("status"), "p95_median_ms": ds.get("p95_ms_median"), "biaya_per_run_usd": float(c["biaya_median_usd"]) if c.get("biaya_median_usd") else None, "biaya_720_jam_usd": laju * 720 if laju is not None and d != "cloudrun" else None})
write_csv("t5-kapasitas-terendah.csv", rq)
md += ["## T5. Kelayakan dan biaya per tingkat kapasitas (fase steady)", "", "Biaya 720 jam hanya untuk VM (biaya tetap). Cloud Run dicantumkan sebagai pembanding; biayanya bergantung pada jam aktif (lihat titik impas).", "", "| Workload | Deployment | PASS/VALID | Status | p95 median (ms) | Biaya per run (US$) | Biaya 720 jam (US$) |", "|---|---|---|---|---|---|---|"]
for r in rq:
    md.append(f"| {WNAME[r['workload']]} | {NAME[r['deployment']]} | {r['pass_valid']} | {r['status']} | {num(r['p95_median_ms'])} | {num(r['biaya_per_run_usd'], 5)} | {num(r['biaya_720_jam_usd'])} |")
md += ["", "p95 sekitar 10.000 ms berarti p95 mencapai batas timeout request k6 (10 detik).", "", "Kapasitas VM terendah yang layak:", ""]
for w in WLS:
    ok = [r for r in rq if r["workload"] == w and r["deployment"] != "cloudrun" and str(r["status"]).upper().startswith("LAYAK")]
    md.append(f"- {WNAME[w]}: {NAME[ok[0]['deployment']] if ok else 'tidak ada VM yang layak'}")
md.append("")

(OUT / "tabel-bab4.md").write_text("\n".join(md) + "\n")
print(OUT / "tabel-bab4.md")
