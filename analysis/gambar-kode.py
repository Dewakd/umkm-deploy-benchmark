import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageFilter
from pygments import lex
from pygments.lexers import TextLexer, get_lexer_for_filename
from pygments.styles import get_style_by_name

ap = argparse.ArgumentParser()
ap.add_argument("--repo", default=".")
ap.add_argument("--out", default="analysis/output/kode")
ap.add_argument("--only", default="")
ap.add_argument("--arsip", default="")
a = ap.parse_args()
REPO = Path(a.repo)
ARSIP = Path(a.arsip) if a.arsip else None
OUT = Path(a.out)
OUT.mkdir(parents=True, exist_ok=True)

SPECS = {
    "k01-dockerfile": ("docker/Dockerfile", [(1, 16)]),
    "k02-skema-db": ("database/schema.sql", [(30, 43), (54, 61)]),
    "k02a-skema-master": ("database/schema.sql", [(1, 35)]),
    "k02b-skema-transaksi": ("database/schema.sql", [(37, 82)]),
    "k03-checkout": ("backend/src/checkout.js", [(45, 49), (64, 66), (94, 106)]),
    "k04-deploy-gcp": ("deploy/gcp/gcp.sh", [(15, 16), (18, 20), (115, 115), (178, 178), (183, 187)]),
    "k05-workload": ("loadtest/workloads.js", [(12, 28)]),
    "k06-skenario-k6": ("loadtest/main.js", [(14, 16), (42, 68)]),
    "k07-kelayakan": ("runner/run.js", [(15, 15), (203, 204), (237, 245)]),
    "k08-biaya": ("analysis/cost.js", [(27, 33), (55, 63), (66, 68), (71, 73), (77, 77)]),
    "l01-log-kalibrasi": ("arsip:kalibrasi.log", [(2, 10), (352, 356)]),
    "l02-log-steady": ("arsip:steady.log", [(2, 10), (1230, 1245)]),
    "l03-log-dinamis-medium": ("arsip:dynamic-medium.log", [(2, 10), (606, 613)]),
    "l04-log-steady-ulang": ("arsip:steady-ulang.log", [(131, 140), (874, 885)]),
    "l05-log-dinamis-ulang": ("arsip:dinamis-ulang.log", [(6, 15), (612, 619)]),
    "l06-log-kalibrasi-ulang": ("arsip:kalibrasi-ulang.log", [(108, 117), (190, 193)]),
    "l07-result-json": ("arsip:data/runs/steady-ulang-b1-cloudrun-heavy-steady-a1/result.json", [(1, 38)]),
}

STYLE = get_style_by_name("one-dark")
BG = "#282c34"
PAGE = "#e9ebee"
SCALE = 2
FONT_SIZE = 15 * SCALE
LINE_H = int(FONT_SIZE * 1.55)
PAD = 28 * SCALE
BAR = 44 * SCALE
MARGIN = 10 * SCALE
FONT = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", FONT_SIZE)
FONT_B = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf", FONT_SIZE)
TITLE = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 13 * SCALE)
GUTTER_COL = "#5c6370"
DOTS = ["#ff5f56", "#ffbd2e", "#27c93f"]
CHAR_W = FONT.getlength("M")
WRAP = 96


def color(ttype):
    while ttype not in STYLE.styles or not STYLE.style_for_token(ttype)["color"]:
        if ttype.parent is None:
            return "#abb2bf", False
        ttype = ttype.parent
    s = STYLE.style_for_token(ttype)
    return "#" + s["color"], s["bold"]


def source(path):
    return ARSIP / path[6:] if path.startswith("arsip:") else REPO / path


def shown(path):
    return f"{ARSIP.name}/{path[6:]}" if path.startswith("arsip:") else path


def excerpt(path, ranges):
    src = source(path).read_text().splitlines()
    rows = []
    for i, (s, e) in enumerate(ranges):
        if i:
            rows.append((None, "..."))
        block = [src[n - 1] for n in range(s, e + 1)]
        indent = min((len(t) - len(t.lstrip()) for t in block if t.strip()), default=0)
        rows += [(n, t[indent:]) for n, t in zip(range(s, e + 1), block)]
    return rows


def layout(rows, tokens, gutter):
    vis = []
    state = {"cur": None, "col": 0, "line": 0}

    def newrow(num):
        state["cur"] = []
        vis.append((num, state["cur"]))
        state["col"] = 0

    def lead():
        t = rows[state["line"]][1]
        return len(t) - len(t.lstrip()) + 2

    newrow(rows[0][0])
    for ttype, value in tokens:
        parts = value.split("\n")
        for k, part in enumerate(parts):
            if k:
                state["line"] += 1
                if state["line"] >= len(rows):
                    return vis
                newrow(rows[state["line"]][0])
            colr, bold = color(ttype)
            if rows[state["line"]][0] is None:
                colr = GUTTER_COL
            while part:
                room = WRAP - state["col"]
                if len(part) > room:
                    cut = part[:room].rfind(" ")
                    if cut <= 0 and len(part) <= WRAP - lead() and state["col"] > lead():
                        newrow(None)
                        state["col"] = lead()
                        continue
                    piece = part[: cut + 1] if cut > 0 else part[:room]
                else:
                    piece = part
                state["cur"].append((state["col"], piece, colr, bold))
                state["col"] += len(piece)
                part = part[len(piece):]
                if part:
                    newrow(None)
                    state["col"] = lead()
    return vis


def render(name, path, ranges):
    rows = excerpt(path, ranges)
    lexer = TextLexer() if path.endswith(".log") else get_lexer_for_filename(path)
    text = "\n".join(t for _, t in rows)
    tokens = list(lex(text, lexer))
    gutter = max(len(str(n)) for n, _ in rows if n) + 1
    vis = layout(rows, tokens, gutter)
    width_chars = max(max((c + len(t) for c, t, _, _ in segs), default=0) for _, segs in vis) + gutter + 1
    w = int(PAD * 2 + width_chars * CHAR_W)
    label = f"{shown(path)}  ·  baris " + ", ".join(f"{s}" if s == e else f"{s}–{e}" for s, e in ranges)
    w = max(w, int(TITLE.getlength(label) + 200 * SCALE))
    h = BAR + PAD + LINE_H * len(vis) + PAD
    win = Image.new("RGB", (w, h), BG)
    d = ImageDraw.Draw(win)
    for i, c in enumerate(DOTS):
        cx = PAD + i * 22 * SCALE + 6 * SCALE
        d.ellipse((cx - 6 * SCALE, BAR // 2 - 6 * SCALE, cx + 6 * SCALE, BAR // 2 + 6 * SCALE), fill=c)
    d.text((w / 2, BAR // 2), label, font=TITLE, fill="#9da5b4", anchor="mm")
    x0 = PAD + gutter * CHAR_W + CHAR_W
    for i, (num, segs) in enumerate(vis):
        y = BAR + PAD + i * LINE_H
        if num:
            d.text((PAD + (gutter - 1) * CHAR_W, y), str(num), font=FONT, fill=GUTTER_COL, anchor="ra")
        for c, t, colr, bold in segs:
            d.text((x0 + c * CHAR_W, y), t, font=FONT_B if bold else FONT, fill=colr)
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1), radius=10 * SCALE, fill=255)
    page = Image.new("RGB", (w + MARGIN * 2, h + MARGIN * 2), PAGE)
    shadow = Image.new("L", page.size, 0)
    ImageDraw.Draw(shadow).rounded_rectangle((MARGIN, MARGIN + 2 * SCALE, MARGIN + w, MARGIN + h + 2 * SCALE), radius=10 * SCALE, fill=70)
    shadow = shadow.filter(ImageFilter.GaussianBlur(4 * SCALE))
    page.paste(Image.new("RGB", page.size, "#9aa0a6"), (0, 0), shadow)
    page.paste(win, (MARGIN, MARGIN), mask)
    dest = OUT / f"{name}.png"
    page.save(dest, dpi=(300, 300))
    print(dest, page.size)


for name, (path, ranges) in SPECS.items():
    if a.only and name not in a.only.split(","):
        continue
    if path.startswith("arsip:") and (not ARSIP or not source(path).exists()):
        continue
    render(name, path, ranges)
