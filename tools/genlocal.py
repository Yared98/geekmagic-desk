#!/usr/bin/env python3
"""Converte imagens e fontes de uso pessoal para data-local/ (fora do git).

data-local/ espelha data/: o que estiver lá entra no LittleFS só nas
gravações feitas nesta máquina (flash com PLATFORMIO_DATA_DIR montado a
partir de data/ + data-local/). O firmware e o simulador funcionam sem
esses arquivos (voltam ao pet e aos ícones próprios).

Uso:
  py tools/genlocal.py --src <pasta com as imagens> [--out data-local]

A pasta de origem precisa ter, com estes nomes (os que faltarem são pulados):
  gif/spaceman.gif         animação do canto da Home Relógio (80x80, borda preta cortada)
  01d.jpg ... 50d.jpg      ícones do clima 60x60 (códigos do OpenWeatherMap) -> gm/w.dimg
  n01d.jpg ... n50d.jpg    os mesmos em 86x86, reduzidos a 30x30 -> gm/w30.dimg
  t.jpg, h.jpg             termômetro e gota 30x30 -> gm/th.dimg (quadros 0 e 1)
  AF80.vlw, AF40.vlw       fontes do relógio (copiadas como estão)

Os ícones vão um por quadro, na ordem de ICONS (HomeClock::owmFrame no
firmware): o LittleFS usa blocos de 8 KB, e um arquivo por ícone gastava um
bloco inteiro para cada 1-4 KB. Cada conjunto só é gerado se estiver completo.

Formato .dimg (little-endian), lido por src/ui/dimg.cpp:
  0  'DIMG'
  4  u16 largura, u16 altura
  8  u16 quadros, u16 atraso em ms
  12 u8 bits por pixel (4 ou 8), u8 0, u16 número de cores
  16 paleta: cores x u16 RGB565
  .. quadros: altura linhas de ceil(largura*bpp/8) bytes; em 4 bpp o
     pixel da esquerda fica no nibble alto.
"""
import argparse
import os
import shutil
import struct
import sys

from PIL import Image

ICONS = ["01d", "02d", "03d", "04d", "09d", "10d", "11d", "13d", "50d"]
FONTS = ["AF80.vlw", "AF40.vlw"]


def rgb565(r, g, b):
    return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)


def write_dimg(path, frames, delay_ms, colors):
    """frames: imagens RGB do mesmo tamanho; colors: 16 (4 bpp) ou 256 (8 bpp)."""
    w, h = frames[0].size
    strip = Image.new("RGB", (w * len(frames), h))
    for i, f in enumerate(frames):
        strip.paste(f, (i * w, 0))
    q = strip.quantize(colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    pal = q.getpalette()[: 3 * colors]
    ncol = q.getextrema()[1] + 1
    bpp = 4 if colors <= 16 else 8
    out = bytearray(b"DIMG")
    out += struct.pack("<HHHHBBH", w, h, len(frames), delay_ms, bpp, 0, ncol)
    for i in range(ncol):
        out += struct.pack("<H", rgb565(pal[3 * i], pal[3 * i + 1], pal[3 * i + 2]))
    px = q.load()
    for n in range(len(frames)):
        for y in range(h):
            if bpp == 8:
                out += bytes(px[n * w + x, y] for x in range(w))
            else:
                row = bytearray((w + 1) // 2)
                for x in range(w):
                    v = px[n * w + x, y] & 0x0F
                    row[x // 2] |= v << 4 if x % 2 == 0 else v
                out += row
    with open(path, "wb") as fh:
        fh.write(out)
    return len(out)


def crop_black(frames, thr=12):
    """Corta a borda preta comum a todos os quadros (a animação fica menor
    e não cobre o que está em volta na tela)."""
    bb = None
    for f in frames:
        b = f.convert("L").point(lambda v: 255 if v > thr else 0).getbbox()
        if b:
            bb = b if bb is None else (min(bb[0], b[0]), min(bb[1], b[1]), max(bb[2], b[2]), max(bb[3], b[3]))
    return [f.crop(bb) for f in frames] if bb else frames


def frames_of(path):
    im = Image.open(path)
    fr, delay = [], 0
    for i in range(getattr(im, "n_frames", 1)):
        im.seek(i)
        fr.append(im.convert("RGB"))
        delay = delay or im.info.get("duration", 0)
    return fr, delay or 100


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "data-local"))
    a = ap.parse_args()
    src, out = os.path.abspath(a.src), os.path.abspath(a.out)
    os.makedirs(os.path.join(out, "gm"), exist_ok=True)
    os.makedirs(os.path.join(out, "fonts"), exist_ok=True)
    total = 0

    def report(name, n):
        nonlocal total
        total += n
        print(f"{name:28s} {n:7d} B")

    p = os.path.join(src, "gif", "spaceman.gif")
    if os.path.exists(p):
        fr, delay = frames_of(p)
        fr = crop_black(fr)
        report("gm/astro.dimg", write_dimg(os.path.join(out, "gm", "astro.dimg"), fr, delay, 16))
    big = [os.path.join(src, ic + ".jpg") for ic in ICONS]
    if all(os.path.exists(p) for p in big):
        fr = [frames_of(p)[0][0] for p in big]
        report("gm/w.dimg", write_dimg(os.path.join(out, "gm", "w.dimg"), fr, 0, 256))
    # 30x30 para linhas pequenas (Forecast, Home com pet): reduzido do 86x86
    # (n<código>.jpg) quando existe, que tem mais detalhe.
    small = [os.path.join(src, "n" + ic + ".jpg") for ic in ICONS]
    small = [n if os.path.exists(n) else b for n, b in zip(small, big)]
    if all(os.path.exists(p) for p in small):
        fr = [frames_of(p)[0][0].resize((30, 30), Image.Resampling.LANCZOS) for p in small]
        report("gm/w30.dimg", write_dimg(os.path.join(out, "gm", "w30.dimg"), fr, 0, 256))
    th = [os.path.join(src, ic + ".jpg") for ic in ("t", "h")]
    if all(os.path.exists(p) for p in th):
        fr = [frames_of(p)[0][0] for p in th]
        report("gm/th.dimg", write_dimg(os.path.join(out, "gm", "th.dimg"), fr, 0, 256))
    for f in FONTS:
        p = os.path.join(src, f)
        if os.path.exists(p):
            shutil.copyfile(p, os.path.join(out, "fonts", f))
            report("fonts/" + f, os.path.getsize(p))
    print(f"{'total':28s} {total:7d} B")
    return 0


if __name__ == "__main__":
    sys.exit(main())
