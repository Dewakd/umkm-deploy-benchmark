import argparse
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
from matplotlib.lines import Line2D
from matplotlib.patches import Patch
from matplotlib.ticker import FuncFormatter, FixedLocator, NullLocator

ap = argparse.ArgumentParser()
ap.add_argument("--data", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--final", action="store_true")
ap.add_argument("--kurs", type=float, default=18448)
a = ap.parse_args()
D = Path(a.data)
O = Path(a.out)
O.mkdir(parents=True, exist_ok=True)
FINAL = a.final
KURS = a.kurs
DYN = "dynamic" if FINAL else "dynamic-medium"
DYN_W = "heavy" if FINAL else "medium"
DYN_VM = "vm-l" if FINAL else "vm-s"

TEXT = "#191919"
TEXT2 = "#666666"
GRID = "#e6e6e6"
REF = "#666666"
COL = {"vm-s": "#519ced", "vm-m": "#1b64be", "vm-l": "#0e3d7e", "cloudrun": "#f47230"}
NAME = {"vm-s": "VM-S", "vm-m": "VM-M", "vm-l": "VM-L", "cloudrun": "Cloud Run"}
WNAME = {"light": "Light", "medium": "Medium", "heavy": "Heavy"}
DEPS = ["vm-s", "vm-m", "vm-l", "cloudrun"]
WL = ["light", "medium", "heavy"]
COMP = {"request": "#00b894", "cpu": "#6a4ce2", "mem": "#ee7fac"}
W = 6.3

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Arial", "Liberation Sans", "DejaVu Sans"],
    "font.size": 9,
    "axes.edgecolor": GRID,
    "axes.labelcolor": TEXT2,
    "axes.titlesize": 9.5,
    "axes.titleweight": "bold",
    "axes.titlecolor": TEXT,
    "axes.titlelocation": "left",
    "xtick.color": TEXT2,
    "ytick.color": TEXT2,
    "xtick.labelcolor": TEXT2,
    "ytick.labelcolor": TEXT2,
    "text.color": TEXT,
    "legend.frameon": False,
    "legend.fontsize": 8.5,
    "savefig.dpi": 300,
    "savefig.bbox": "tight",
    "savefig.pad_inches": 0.08,
})


def num(x, d=0):
    s = f"{x:,.{d}f}"
    return s.replace(",", "§").replace(".", ",").replace("§", ".")


def tidy(ax, grid="y"):
    for s in ["top", "right"]:
        ax.spines[s].set_visible(False)
    ax.spines["left"].set_color(GRID)
    ax.spines["bottom"].set_color(GRID)
    ax.tick_params(length=0)
    if grid:
        ax.grid(axis=grid, color=GRID, linewidth=0.8)
        ax.set_axisbelow(True)


def save(fig, name):
    fig.savefig(O / name)
    plt.close(fig)
    print(O / name)


runs = pd.read_csv(D / "runs.csv")
kel = pd.read_csv(D / "kelayakan.csv")
cost = pd.read_csv(D / "biaya-per-kondisi.csv")
crun = pd.read_csv(D / "biaya-per-run.csv")
be = pd.read_csv(D / "titik-impas.csv")
for df in (cost, crun, be):
    kolom = [c for c in df.columns if c.endswith("_usd")]
    df[kolom] = df[kolom] * KURS
    df.rename(columns={c: c[:-4] + "_rp" for c in kolom}, inplace=True)
LAYAK_W = [w for w in WL if FINAL or w != "heavy"]
be = be[be.workload.isin(LAYAK_W)]
RPS = pd.read_csv(D / "runs.csv").query("phase == 'steady'").groupby("workload").rps.first().astype(int).to_dict()
res = pd.read_csv(D / "sumber-daya-per-kondisi.csv")
tl = pd.read_csv(D / "timeline-per-kondisi.csv")
bill = pd.read_csv(D / "validasi-billing-per-jam.csv")

steady = runs[(runs.phase == "steady") & (runs.status == "VALID")]
fig, axes = plt.subplots(3, 1, figsize=(W, 4.6), sharex=True)
for ax, w in zip(axes, WL):
    tidy(ax, "x")
    for i, d in enumerate(DEPS):
        r = steady[(steady.deployment == d) & (steady.workload == w)].sort_values("block")
        y = [i + (j - 2) * 0.09 for j in range(len(r))]
        ax.scatter(r.p95_ms, y, s=30, color=COL[d], edgecolor="white", linewidth=1, zorder=3)
    ax.axvline(800, color=REF, linewidth=1.2, linestyle=(0, (6, 4)), zorder=2)
    labels = []
    for d in DEPS:
        k = kel[(kel.phase == "steady") & (kel.deployment == d) & (kel.workload == w)].iloc[0]
        labels.append(f"{NAME[d]}  ({k.pass_per_valid} PASS)")
    ax.set_yticks(range(4), labels)
    ax.set_ylim(3.6, -0.6)
    ax.set_title(WNAME[w], pad=4)
    ax.set_xscale("log")
    ax.set_xlim(7, 20000)
ticks = [10, 30, 100, 300, 800, 3000, 10000]
axes[-1].xaxis.set_major_locator(FixedLocator(ticks))
axes[-1].xaxis.set_minor_locator(NullLocator())
axes[-1].xaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v)))
axes[-1].set_xlabel("p95 latency per run (ms, skala logaritmik)")
axes[0].text(800, -0.95, " ambang 800 ms", color=TEXT2, fontsize=8, va="bottom")
axes[2].text(10000, 3.55, "batas timeout 10.000 ms ", color=TEXT2, fontsize=8, ha="right", va="bottom")
fig.tight_layout(h_pad=0.8)
save(fig, "g01-p95-steady.png")

fig, ax = plt.subplots(figsize=(W, 2.9))
tidy(ax, "y")
bw = 0.19
sc = cost[(cost.phase == "steady") & (cost.workload.isin(LAYAK_W))]
top = sc.biaya_median_rp.max() * 1.18
beda = False
for wi, w in enumerate(LAYAK_W):
    for di, d in enumerate(DEPS):
        c = sc[(sc.deployment == d) & (sc.workload == w)].iloc[0]
        v = c.biaya_median_rp
        x = wi + (di - 1.5) * (bw + 0.02)
        if c.status_kelayakan == "LAYAK":
            ax.bar(x, v, width=bw, color=COL[d], zorder=3)
        else:
            beda = True
            ax.bar(x, v, width=bw, facecolor="white", edgecolor=COL[d], linewidth=1.2, hatch="////", zorder=3)
        ax.text(x, v + top * 0.015, num(v), ha="center", va="bottom", fontsize=7 if len(LAYAK_W) > 2 else 7.5, color=TEXT)
ax.set_xticks(range(len(LAYAK_W)), [f"{WNAME[w]} ({RPS[w]} RPS)" for w in LAYAK_W])
ax.yaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v)))
ax.set_ylabel("Biaya per run 10 menit (Rp)")
ax.set_ylim(0, top)
hs = [Patch(color=COL[d], label=NAME[d]) for d in DEPS]
if beda:
    hs.append(Patch(facecolor="white", edgecolor=TEXT2, hatch="////", label="Tidak layak"))
ax.legend(handles=hs, ncol=len(hs), loc="upper left", bbox_to_anchor=(0, 1.14), columnspacing=1.2)
fig.tight_layout()
save(fig, "g02-biaya-per-run.png")

cr = crun[(crun.phase == "steady") & (crun.deployment == "cloudrun") & (crun.workload.isin(LAYAK_W))]
comp = cr.groupby("workload")[["biaya_request_rp", "biaya_cpu_rp", "biaya_memori_rp", "biaya_rp"]].median()
top = comp.biaya_rp.max() * 1.17
fig, ax = plt.subplots(figsize=(W, 1.0 + 0.45 * len(LAYAK_W)))
tidy(ax, "x")
keys = [("biaya_request_rp", "request", "Request"), ("biaya_cpu_rp", "cpu", "CPU"), ("biaya_memori_rp", "mem", "Memori")]
for yi, w in enumerate(LAYAK_W):
    left = 0
    tot = comp.loc[w, "biaya_rp"]
    for c, k, lab in keys:
        v = comp.loc[w, c]
        ax.barh(yi, max(v - top * 0.004, 0), left=left, height=0.5, color=COMP[k], zorder=3)
        share = v / tot * 100
        if v > top * 0.047:
            ax.text(left + v / 2, yi, f"{num(share, 0)}%", ha="center", va="center", fontsize=8, color="#191919" if k != "cpu" else "white")
        left += v
    ax.text(left + top * 0.011, yi, f"Rp{num(tot)}", va="center", fontsize=8, color=TEXT)
ax.set_yticks(range(len(LAYAK_W)), [WNAME[w] for w in LAYAK_W])
ax.set_ylim(len(LAYAK_W) - 0.4, -0.6)
ax.set_xlim(0, top)
ax.xaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v)))
ax.set_xlabel("Biaya per run Cloud Run (Rp, median 5 run)")
ax.legend(handles=[Patch(color=COMP[k], label=lab) for _, k, lab in keys], ncol=3, loc="lower left", bbox_to_anchor=(0, 1.0))
fig.tight_layout()
save(fig, "g03-komposisi-biaya-cloudrun.png")

kelompok = list(be.groupby("vm_pembanding", sort=False))
fig, axes = plt.subplots(len(kelompok), 1, figsize=(W, 3.2 if len(kelompok) == 1 else 2.6 * len(kelompok)), sharex=True, squeeze=False)
style = {"light": (0, (5, 3)), "medium": "solid", "heavy": "solid"}
for ax, (v, g) in zip(axes[:, 0], kelompok):
    tidy(ax, "y")
    vm = g.biaya_vm_720_jam_rp.iloc[0]
    top = max(vm, (g.laju_cloudrun_median_per_jam_rp * 720).max()) * 1.12
    ax.plot([0, 720], [vm, vm], color=COL[v], linewidth=2, solid_capstyle="round", zorder=3)
    teks = [[vm, f" {NAME[v]}\n Rp{num(vm)}/720 jam"]]
    for _, r in g.iterrows():
        rate = r.laju_cloudrun_median_per_jam_rp
        ax.plot([0, 720], [0, rate * 720], color=COL["cloudrun"], linewidth=2, linestyle=style[r.workload], solid_capstyle="round", dash_capstyle="butt", zorder=3)
        h = r.titik_impas_jam
        if h <= 720:
            ax.scatter([h], [vm], s=40, color=TEXT, edgecolor="white", linewidth=1.5, zorder=4)
            off, ha, va = ((6, -6), "left", "top") if r.workload == "light" else ((-6, 6), "right", "bottom")
            if len(kelompok) > 1:
                off, ha, va = (6, -5), "left", "top"
            ax.annotate(f"{num(h, 1)} jam", (h, vm), xytext=off, textcoords="offset points", ha=ha, va=va, fontsize=8, color=TEXT, bbox=dict(facecolor="white", edgecolor="none", pad=0.6) if len(kelompok) > 1 else None)
        teks.append([rate * 720, f" Cloud Run {WNAME[r.workload]}\n Rp{num(rate)}/jam"])
    teks.sort(key=lambda t: t[0])
    jarak = top * (0.17 if len(kelompok) > 1 else 0)
    for i in range(1, len(teks)):
        teks[i][0] = max(teks[i][0], teks[i - 1][0] + jarak)
    for y, t in teks:
        ax.text(722, y, t, va="center", fontsize=8, color=TEXT)
    ax.set_xlim(0, 720)
    ax.set_ylim(0, top)
    ax.set_xticks([0, 120, 240, 360, 480, 600, 720])
    ax.yaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v / 1000)))
    ax.set_ylabel("Biaya kumulatif (ribu Rp)")
    if len(kelompok) > 1:
        ax.set_title(f"{' dan '.join(WNAME[w] for w in g.workload)}: {NAME[v]} dan Cloud Run", pad=4)
axes[-1, 0].set_xlabel("Jam aktif dalam rentang 720 jam")
fig.tight_layout(h_pad=1.0)
save(fig, "g04-titik-impas.png")

m = tl[tl.phase == DYN]
m_rps = m.target_rps_jadwal.max() * 1.12
m_p95 = m[m.deployment.isin([DYN_VM, "cloudrun"])].app_p95_ms
m_inst = m.cloudrun_instance.max() * 1.2
fig, axes = plt.subplots(3, 2, figsize=(W, 5.4), sharex=True, gridspec_kw={"height_ratios": [1, 1.2, 0.8]})
for ci, (p, pname) in enumerate([("rampup", "Ramp-up"), ("spike", "Spike")]):
    sub = {d: m[(m.deployment == d) & (m.pattern == p)].sort_values("menit") for d in [DYN_VM, "cloudrun"]}
    a0, a1, a2 = axes[0, ci], axes[1, ci], axes[2, ci]
    for ax in (a0, a1, a2):
        tidy(ax, "y")
    t = sub[DYN_VM]
    a0.step(t.menit, t.target_rps_jadwal, where="mid", color=TEXT2, linewidth=1.5)
    a0.fill_between(t.menit, t.target_rps_jadwal, step="mid", color=TEXT2, alpha=0.08, linewidth=0)
    a0.set_title(pname, pad=4)
    a0.set_ylim(0, m_rps)
    for d in [DYN_VM, "cloudrun"]:
        s = sub[d]
        a1.plot(s.menit, s.app_p95_ms, color=COL[d], linewidth=2, marker="o", markersize=4, markeredgecolor="white", markeredgewidth=1, zorder=3)
    if FINAL:
        a1.set_yscale("log")
        a1.set_ylim(max(1, m_p95.min() * 0.6), m_p95.max() * 2)
        a1.yaxis.set_major_locator(FixedLocator([3, 10, 30, 100, 300, 1000, 3000, 10000, 30000]))
        a1.yaxis.set_minor_locator(NullLocator())
        a1.yaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v)))
        a1.axhline(800, color=REF, linewidth=1.2, linestyle=(0, (6, 4)), zorder=2)
    else:
        a1.set_ylim(0, 25)
    s = sub["cloudrun"]
    a2.step(s.menit, s.cloudrun_instance, where="mid", color=COL["cloudrun"], linewidth=2)
    a2.set_ylim(0, m_inst if FINAL else 6)
    a2.set_xticks(range(1, 11))
    a2.set_xlabel("Menit ke-")
    if ci == 0:
        a0.set_ylabel("Target RPS")
        a1.set_ylabel("p95 server (ms)")
        a2.set_ylabel("Instance\nCloud Run")
    else:
        for ax in (a0, a1, a2):
            ax.tick_params(labelleft=False)
hs = [Line2D([], [], color=COL[d], linewidth=2, marker="o", markersize=4, label=NAME[d]) for d in [DYN_VM, "cloudrun"]]
if FINAL:
    axes[0, 0].yaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v)))
    axes[1, 0].text(1, 900, "ambang 800 ms", color=TEXT2, fontsize=7.5, va="bottom")
    fig.legend(handles=hs, ncol=2, loc="upper left", bbox_to_anchor=(0.01, 1.0))
    fig.tight_layout(rect=(0, 0, 1, 0.95), h_pad=0.6, w_pad=1.2)
else:
    axes[1, 1].legend(handles=hs, loc="lower right")
    fig.tight_layout(h_pad=0.6, w_pad=1.2)
save(fig, f"g05-timeline-dinamis-{DYN_W}.png")

if FINAL:
    dasar = RPS[DYN_W]
    for p, nama, judul in [
        ("rampup", "g05a-p95-menit-rampup.png", f"Target naik bertahap dari {dasar * 0.5:.0f} RPS sampai {dasar * 1.5:.0f} RPS"),
        ("spike", "g05b-p95-menit-spike.png", f"Target {dasar * 0.75:.0f} RPS dengan lonjakan {dasar * 2} RPS pada menit ke-5 dan ke-6"),
    ]:
        fig, ax = plt.subplots(figsize=(W, 2.7))
        tidy(ax, "y")
        if p == "spike":
            ax.axvspan(4.5, 6.5, color=TEXT2, alpha=0.1, linewidth=0)
            ax.text(5.5, 7.4, f"lonjakan {dasar * 2} RPS", ha="center", va="bottom", fontsize=8, color=TEXT2)
        for d in [DYN_VM, "cloudrun"]:
            s = m[(m.deployment == d) & (m.pattern == p)].sort_values("menit")
            ax.plot(s.menit, s.app_p95_ms, color=COL[d], linewidth=2, marker="o", markersize=4.5, markeredgecolor="white", markeredgewidth=1, zorder=3, label=NAME[d])
        ax.axhline(800, color=REF, linewidth=1.2, linestyle=(0, (6, 4)), zorder=2)
        ax.text(1, 880, "ambang 800 ms", color=TEXT2, fontsize=7.5, va="bottom")
        ax.set_yscale("log")
        ax.set_ylim(7, 25000)
        ax.yaxis.set_major_locator(FixedLocator([10, 30, 100, 300, 1000, 3000, 10000]))
        ax.yaxis.set_minor_locator(NullLocator())
        ax.yaxis.set_major_formatter(FuncFormatter(lambda v, q: num(v)))
        ax.set_xticks(range(1, 11))
        ax.set_xlim(0.7, 10.3)
        ax.set_xlabel("Menit ke-")
        ax.set_ylabel("p95 sisi server (ms, skala log)")
        ax.set_title(judul, pad=6)
        ax.legend(ncol=2, loc="upper left", bbox_to_anchor=(0, 0.99))
        fig.tight_layout()
        save(fig, nama)

rs = res[res.phase == "steady"]
fig, axes = plt.subplots(1, 2, figsize=(W, 3.1))
bw = 0.19
for ax, col, lab, top, dec in [
    (axes[0], "sql_cpu_mean_median_pct", "CPU Cloud SQL rata-rata (%)", 100, 0),
    (axes[1], "sql_koneksi_max_median", "Koneksi database maksimum", 115, 0),
]:
    tidy(ax, "y")
    for wi, w in enumerate(WL):
        for di, d in enumerate(DEPS):
            v = rs[(rs.deployment == d) & (rs.workload == w)][col].iloc[0]
            x = wi + (di - 1.5) * (bw + 0.02)
            ax.bar(x, v, width=bw, color=COL[d], zorder=3)
            if w == "heavy":
                ax.text(x, v + top * 0.015, num(v, dec), ha="center", va="bottom", fontsize=7.5, color=TEXT)
    ax.set_xticks(range(3), [WNAME[w] for w in WL])
    ax.set_ylim(0, top)
    ax.set_title(lab, pad=4)
fig.legend(handles=[Patch(color=COL[d], label=NAME[d]) for d in DEPS], ncol=4, loc="upper left", bbox_to_anchor=(0.01, 1.0))
fig.tight_layout(rect=(0, 0, 1, 0.9), w_pad=2)
save(fig, "g06-sumber-daya-database.png")

if FINAL:
    bill = bill[(bill.run_cloudrun > 0) & (bill.billing_vcpu_s > 0)]
dh = runs[(runs.phase == ("dynamic" if not FINAL else "tidak ada")) & (runs.deployment == "cloudrun")]
skip = set(dh.window_start.str[:13]) | set(dh.window_end.str[:13])
bill = bill[((bill.billing_vcpu_s > 50) | (bill.monitoring_vcpu_s > 50)) & ~bill.jam_utc.isin(skip)].sort_values("jam_utc").reset_index(drop=True)
reject = set() if FINAL else {"2026-12-16T18", "2026-12-16T19", "2026-12-16T20", "2026-12-17T01", "2026-12-17T03", "2026-12-17T07"}
bill["tolak"] = bill.jam_utc.isin(reject)
labels = [f"{int(j[8:10])} Des {j[11:13]}.00" for j in bill.jam_utc]
fig, axes = plt.subplots(2, 1, figsize=(W, 4.2), sharex=True)
for ax, col, lab, lim in [
    (axes[0], "selisih_vcpu_pct", "vCPU-detik", (-25, 10)),
    (axes[1], "selisih_request_pct", "Request", (-3, 14)),
]:
    tidy(ax, "y")
    ax.axhline(0, color=REF, linewidth=1.2, linestyle=(0, (6, 4)), zorder=2)
    n = bill[~bill.tolak]
    t = bill[bill.tolak]
    ax.scatter(n.index, n[col], s=30, color=COL["cloudrun"], edgecolor="white", linewidth=1, zorder=3)
    ax.scatter(t.index, t[col], s=30, facecolor="white", edgecolor=COL["cloudrun"], linewidth=1.5, zorder=3)
    if FINAL:
        b = max(2, bill[col].abs().max() * 1.2)
        lim = (-b, b)
    ax.set_ylim(*lim)
    ax.yaxis.set_major_formatter(FuncFormatter(lambda v, p: f"{num(v)}%"))
    ax.set_title(f"{lab}: selisih Cloud Monitoring terhadap Cloud Billing Export", pad=4)
axes[1].set_xticks(bill.index, labels, rotation=90, fontsize=7)
axes[1].set_xlabel("Jam (UTC)")
if not FINAL:
    fig.legend(handles=[
    Line2D([], [], linestyle="none", marker="o", markersize=6, color=COL["cloudrun"], markeredgecolor="white", label="Jam tanpa penolakan request"),
    Line2D([], [], linestyle="none", marker="o", markersize=6, markerfacecolor="white", markeredgecolor=COL["cloudrun"], label="Jam dengan penolakan 429"),
], loc="upper left", bbox_to_anchor=(0.01, 1.0), fontsize=8, ncol=2)
fig.tight_layout(rect=(0, 0, 1, 1 if FINAL else 0.94), h_pad=0.8)
save(fig, "g07-validasi-billing.png")

fm = D / "timeline-steady-heavy-per-kondisi.csv"
if fm.exists():
    h = pd.read_csv(fm)
    h["gagal_pct"] = (h.app_err5xx / (h.app_rps * 60) * 100).where(h.deployment != "cloudrun", h.frontend_err4xx / (h.frontend_rps * 60) * 100)
    fig, axes = plt.subplots(2, 2, figsize=(W, 4.9), sharex=True)
    panels = [
        (axes[0, 0], "sql_cpu_pct", "CPU Cloud SQL (%)", (0, 105), False),
        (axes[0, 1], "sql_koneksi", "Koneksi database", (0, 115), False),
        (axes[1, 0], "app_p95_ms", "p95 sisi server (ms, skala logaritmik)", (max(1, h.app_p95_ms.min() * 0.6), h.app_p95_ms.max() * 2) if FINAL else (100, 40000), True),
        (axes[1, 1], "gagal_pct", "Request gagal atau ditolak (%)", (0, 105 if FINAL else 40), False),
    ]
    for ax, col, lab, lim, logy in panels:
        tidy(ax, "y")
        for d in DEPS:
            s = h[h.deployment == d].sort_values("menit")
            ax.plot(s.menit, s[col], color=COL[d], linewidth=2, marker="o", markersize=3.5, markeredgecolor="white", markeredgewidth=0.8, zorder=3)
        ax.set_title(lab, pad=4)
        ax.set_ylim(*lim)
        if logy:
            ax.set_yscale("log")
            ax.yaxis.set_major_locator(FixedLocator([3, 10, 30, 100, 300, 1000, 3000, 10000, 30000] if FINAL else [100, 300, 1000, 3000, 10000, 30000]))
            ax.yaxis.set_minor_locator(NullLocator())
            ax.axhline(800, color=REF, linewidth=1.2, linestyle=(0, (6, 4)), zorder=2)
            ax.text(0.7, 860, "ambang 800 ms", color=TEXT2, fontsize=7.5, va="bottom")
        ax.yaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v)))
        ax.set_xlim(0.6, 10.4 if not logy else 10.4)
    last = h[h.menit == 10].set_index("deployment")
    nudge = {"vm-s": -3, "vm-m": 1, "vm-l": -1, "cloudrun": 3} if FINAL else {"vm-s": -3, "vm-m": 3, "vm-l": 0, "cloudrun": 0}
    for d in DEPS:
        axes[0, 1].text(10.3, last.loc[d, "sql_koneksi"] + nudge[d], f" {num(last.loc[d, 'sql_koneksi'])}", va="center", fontsize=7.5, color=TEXT)
    for ax in axes[1]:
        ax.set_xticks(range(1, 11))
        ax.set_xlabel("Menit ke-")
    fig.legend(handles=[Line2D([], [], color=COL[d], linewidth=2, marker="o", markersize=4, label=NAME[d]) for d in DEPS], ncol=4, loc="upper left", bbox_to_anchor=(0.01, 1.0))
    fig.tight_layout(rect=(0, 0, 1, 0.94), h_pad=1.0, w_pad=1.5)
    save(fig, "g08-timeline-steady-heavy.png")

pm = runs[(runs.workload == DYN_W) & (runs.deployment.isin([DYN_VM, "cloudrun"])) & (runs.status == "VALID") & (runs.phase.isin(["steady", DYN]))]
cm = crun[(crun.workload == DYN_W) & (crun.deployment.isin([DYN_VM, "cloudrun"])) & (crun.phase.isin(["steady", DYN]))]
pats = [("steady", "Steady"), ("rampup", "Ramp-up"), ("spike", "Spike")]
fig, axes = plt.subplots(1, 2, figsize=(W, 2.8))
for ax, df, col, lab, top, dec in [
    (axes[0], pm, "p95_ms", "p95 latency per run (ms, skala logaritmik)" if FINAL else "p95 latency per run (ms)", 60000 if FINAL else 34, 0),
    (axes[1], cm, "biaya_rp", "Biaya per run (Rp)", cm.biaya_rp.max() * 1.2, 3),
]:
    tidy(ax, "y")
    log = FINAL and col == "p95_ms"
    for pi, (p, _) in enumerate(pats):
        for di, d in enumerate([DYN_VM, "cloudrun"]):
            v = df[(df.pattern == p) & (df.deployment == d)][col].sort_values().to_numpy()
            x = [pi + (di - 0.5) * 0.4 + (j - 2) * 0.045 for j in range(len(v))]
            ax.scatter(x, v, s=26, color=COL[d], edgecolor="white", linewidth=1, zorder=3)
            med = float(pd.Series(v).median())
            ax.text(pi + (di - 0.5) * 0.4, v.max() * 1.3 if log else v.max() + top * 0.035, num(med, 1 if dec == 0 else 0), ha="center", va="bottom", fontsize=7.5, color=TEXT)
    ax.set_xticks(range(3), [n for _, n in pats])
    ax.set_xlim(-0.6, 2.6)
    if log:
        ax.set_yscale("log")
        ax.set_ylim(8, top)
        ax.yaxis.set_major_locator(FixedLocator([10, 30, 100, 300, 1000, 3000, 10000]))
        ax.yaxis.set_minor_locator(NullLocator())
        ax.axhline(800, color=REF, linewidth=1.2, linestyle=(0, (6, 4)), zorder=2)
    else:
        ax.set_ylim(0, top)
    ax.set_title(lab, pad=4)
    ax.yaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v)))
fig.legend(handles=[Line2D([], [], linestyle="none", marker="o", markersize=6, color=COL[d], markeredgecolor="white", label=NAME[d]) for d in [DYN_VM, "cloudrun"]] + [Line2D([], [], linestyle="none", label="angka = median 5 run")], ncol=3, loc="upper left", bbox_to_anchor=(0.01, 1.0))
fig.tight_layout(rect=(0, 0, 1, 0.9), w_pad=2)
save(fig, f"g09-pola-trafik-{DYN_W}.png")
