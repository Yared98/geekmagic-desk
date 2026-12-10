#!/usr/bin/env python3
"""Generate data/pet/pet.bin from the FRAMES of the Pet block in the simulator.

Reads <script type="text/plain" id="scr-pet"> in tools/screen-sim/index.html,
takes the frames idle, blink, tired, sleep (in that order) and writes the
2-bit-per-pixel sprite file the firmware reads from LittleFS (docs/FASE6-PET.md).

Format:
  header 8 B: "PET1", u8 width (32), u8 height (32), u8 frame count (4), u8 0
  each frame: width * height / 4 bytes, 2 bits per pixel, row by row, the
  leftmost pixel in the two highest bits of each byte.
  Indices: '.' = 0 (background), 'o' = 1 (shadow), 'b' = 2 (body), 'w' = 3 (light).

Usage: py tools/genpet.py   (from any directory; stdlib only)
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SIM = os.path.join(ROOT, "tools", "screen-sim", "index.html")
PETS = [
    ("FRAMES",      os.path.join(ROOT, "data", "pet", "pet.bin"),         ["idle", "blink", "tired", "sleep"]),
    ("DEV",         os.path.join(ROOT, "data", "pet", "dev.bin"),         ["type1", "stretch1", "yawn", "arms", "type2", "type3", "tired", "sleep"]),
]

W = 32
H = 32
INDEX = {".": 0, "o": 1, "b": 2, "w": 3}


def fail(msg):
    sys.stderr.write("genpet: " + msg + "\n")
    sys.exit(1)


def read_block():
    with open(SIM, encoding="utf-8") as f:
        text = f.read()
    m = re.search(r'<script type="text/plain" id="scr-pet"[^>]*>(.*?)</script>', text, re.S)
    if not m:
        fail("bloco scr-pet nao encontrado em " + SIM)
    return m.group(1)


def read_frames(block, var_name, frame_names):
    m = re.search(r"const\s+" + var_name + r"\s*=\s*\{(.*?)\n\};", block, re.S)
    if not m:
        fail("objeto " + var_name + " nao encontrado no bloco scr-pet")
    body = m.group(1)
    frames = {}
    for name in frame_names:
        fm = re.search(r"\b" + name + r"\s*:\s*\[(.*?)\]", body, re.S)
        if not fm:
            fail("quadro '%s' nao encontrado em %s" % (name, var_name))
        rows = re.findall(r'"([^"]*)"', fm.group(1))
        if len(rows) != H:
            fail("%s.%s tem %d linhas, esperado %d" % (var_name, name, len(rows), H))
        for i, row in enumerate(rows):
            if len(row) != W:
                fail("%s.%s linha %d tem %d colunas, esperado %d"
                     % (var_name, name, i, len(row), W))
            bad = set(row) - set(INDEX)
            if bad:
                fail("%s.%s linha %d tem caracteres invalidos: %s"
                     % (var_name, name, i, "".join(sorted(bad))))
        frames[name] = rows
    return frames


def pack_frame(rows):
    out = bytearray()
    for row in rows:
        for x in range(0, W, 4):
            b = 0
            for k in range(4):
                b = (b << 2) | INDEX[row[x + k]]
            out.append(b)
    assert len(out) == W * H // 4
    return bytes(out)


def main():
    block = read_block()
    for var_name, out_path, frame_names in PETS:
        frames = read_frames(block, var_name, frame_names)
        data = bytearray(b"PET1")
        data += bytes([W, H, len(frame_names), 0])
        for name in frame_names:
            data += pack_frame(frames[name])
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        with open(out_path, "wb") as f:
            f.write(bytes(data))
        print("genpet: %s (%d bytes, %d quadros)" % (out_path, len(data), len(frame_names)))


if __name__ == "__main__":
    main()
