#!/usr/bin/env python3
"""Generate PNG app icons that match static/icon.svg.

Requires Pillow (only needed when regenerating icons, not at runtime).
Usage: python3 scripts/make-icons.py
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "static"

SIZE = 512
SCALE = 4
W = SIZE * SCALE

START = (0x4F, 0x8C, 0xFF)
END = (0x22, 0xD3, 0xEE)


def rounded_mask(size: int, inset: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((inset, inset, size - inset - 1, size - inset - 1), radius=radius, fill=255)
    return mask


def gradient(size: int) -> Image.Image:
    # Diagonal gradient: project each pixel onto the (1, 1) diagonal.
    image = Image.new("RGB", (size, size))
    pixels = image.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            r = round(START[0] + (END[0] - START[0]) * t)
            g = round(START[1] + (END[1] - START[1]) * t)
            b = round(START[2] + (END[2] - START[2]) * t)
            pixels[x, y] = (r, g, b)
    return image


def draw_thick_line(draw: ImageDraw.ImageDraw, points: list[tuple[float, float]], width: int, fill: tuple[int, ...]) -> None:
    draw.line(points, fill=fill, width=width, joint="curve")
    r = width / 2
    for px, py in points:
        draw.ellipse((px - r, py - r, px + r, py + r), fill=fill)


def draw_star(draw: ImageDraw.ImageDraw, cx: float, cy: float, outer: float, inner: float, fill: tuple[int, ...]) -> None:
    points: list[tuple[float, float]] = []
    for i in range(8):
        angle = -math.pi / 2 + i * math.pi / 4
        radius = outer if i % 2 == 0 else inner
        points.append((cx + math.cos(angle) * radius, cy + math.sin(angle) * radius))
    draw.polygon(points, fill=fill)


def render() -> Image.Image:
    s = SCALE
    base = gradient(W)
    mask = rounded_mask(W, 16 * s, 112 * s)
    canvas = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    canvas.paste(base, (0, 0), mask)
    draw = ImageDraw.Draw(canvas)

    # Subtle top shine.
    shine = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    shine_draw = ImageDraw.Draw(shine)
    for y in range(16 * s, 272 * s):
        t = (y - 16 * s) / (256 * s)
        alpha = int(52 * (1 - t))
        shine_draw.line([(0, y), (W, y)], fill=(255, 255, 255, alpha))
    canvas = Image.alpha_composite(canvas, Image.composite(shine, Image.new("RGBA", (W, W), (0, 0, 0, 0)), mask))
    draw = ImageDraw.Draw(canvas)

    stroke = 46 * s
    white = (255, 255, 255, 255)
    draw_thick_line(draw, [(150 * s, 192 * s), (258 * s, 256 * s), (150 * s, 320 * s)], stroke, white)
    draw_thick_line(draw, [(282 * s, 330 * s), (372 * s, 330 * s)], stroke, white)
    draw_star(draw, 382 * s, 148 * s, 38 * s, 15 * s, (255, 255, 255, 238))
    return canvas


def main() -> None:
    canvas = render()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for size in (512, 192, 180, 32):
        resized = canvas.resize((size, size), Image.LANCZOS)
        target = OUT_DIR / f"icon-{size}.png"
        resized.save(target, "PNG", optimize=True)
        print(f"wrote {target.relative_to(ROOT)} ({size}x{size})")


if __name__ == "__main__":
    main()
