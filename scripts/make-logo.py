"""Generuje wszystkie rozmiary logo z build/logo.svg.

Uzycie: python3 scripts/make-logo.py   (wymaga: pip install pillow cairosvg)
build/logo-source.png to oryginal 64x64, z ktorego przerysowano logo.svg.
"""
import io
from pathlib import Path

import cairosvg
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
BG = (21, 25, 37)


def logo(size):
    png = cairosvg.svg2png(url=str(ROOT / "build/logo.svg"), output_width=size, output_height=size)
    return Image.open(io.BytesIO(png)).convert("RGBA")


def tile(size):
    mask = Image.new("L", (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size * 4 - 1, size * 4 - 1), radius=int(size * 0.88), fill=255)
    im = Image.new("RGBA", (size, size), BG + (255,))
    im.putalpha(mask.resize((size, size), Image.LANCZOS))
    n = round(size * 0.74)
    im.alpha_composite(logo(n), ((size - n) // 2, (size - n) // 2))
    return im


logo(512).save(ROOT / "src/renderer/logo.png")
tile(512).save(ROOT / "build/icon.png")
tile(256).save(ROOT / "src/renderer/icon.png")
sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
tiles = [tile(s) for s in sizes]
tiles[-1].save(ROOT / "build/icon.ico", sizes=[(s, s) for s in sizes], append_images=tiles[:-1])
