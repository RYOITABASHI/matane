"""Generates the app identity PNGs: a white speech bubble with an "m" on purple, and a faint echo
of the bubble behind it. The m stands for matane, message and memory; the echo is the memory.

The letter is drawn as strokes (no font, so no font licence is involved). Drawn at 4x and
downsampled for anti-aliasing.

    python -I app/scripts/make-icons.py [--letter m|M] [--out DIR]
"""
import argparse
from pathlib import Path

from PIL import Image, ImageDraw

ASSETS = Path(__file__).resolve().parent.parent / 'assets'
TOP = (139, 92, 246)       # #8B5CF6
BOTTOM = (109, 40, 217)    # #6D28D9
INK = (109, 40, 217, 255)  # letter colour on the white bubble
WHITE = (255, 255, 255, 255)
SS = 4


def gradient(size):
    img = Image.new('RGBA', (size, size))
    d = ImageDraw.Draw(img)
    for y in range(size):
        t = y / (size - 1)
        d.line([(0, y), (size, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(TOP, BOTTOM)) + (255,))
    return img


def mark(size, scale, letter, bubble=WHITE, ink=INK, echo=(255, 255, 255, 92)):
    """The bubble and letter on a transparent layer; scale is the bubble's width share of the canvas."""
    n = size * SS
    layer = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    k = n * scale / 600            # designed on a 600 × 470 box (bubble 600 × 430 plus tail)
    ox, oy = n / 2 - 335 * k, n / 2 - 210 * k  # centre the bubble, echo and tail together

    def p(x, y):
        return (ox + x * k, oy + y * k)

    if echo:
        shadow = Image.new('RGBA', (n, n), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).rounded_rectangle([p(70, -70), p(670, 360)], radius=190 * k, fill=echo)
        layer.alpha_composite(shadow)
    d.rounded_rectangle([p(0, 0), p(600, 430)], radius=190 * k, fill=bubble)
    d.polygon([p(110, 360), p(250, 420), p(80, 490)], fill=bubble)

    t = 58 * k
    r = t / 2

    def cap(x, y):
        cx, cy = p(x, y)
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=ink)

    if letter == 'm':
        top, bottom = 140, 295
        stems = (170, 300, 430)
        w = stems[1] - stems[0]
        mid = top + w / 2              # where each arch meets its legs
        d.line([p(stems[0], top), p(stems[0], bottom)], fill=ink, width=round(t))
        cap(stems[0], top)
        for x in stems:
            if x != stems[0]:
                d.line([p(x, mid), p(x, bottom)], fill=ink, width=round(t))
            cap(x, bottom)
        for x in stems[:2]:
            # PIL strokes arcs inward from the box edge, so grow the box by half a stroke.
            (x0, y0), (x1, y1) = p(x, top), p(x + w, top + w)
            d.arc([x0 - r, y0 - r, x1 + r, y1 + r], 180, 360, fill=ink, width=round(t))
    else:
        pts = [(185, 290), (185, 140), (300, 250), (415, 140), (415, 290)]
        d.line([p(*q) for q in pts], fill=ink, width=round(t), joint='curve')
        cap(*pts[0])
        cap(*pts[-1])
    return layer.resize((size, size), Image.LANCZOS)


def full_icon(size, letter):
    img = gradient(size)
    img.alpha_composite(mark(size, 0.6, letter))
    return img


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--letter', choices=('m', 'M'), default='m')
    parser.add_argument('--out', type=Path, default=ASSETS)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    letter = args.letter
    outputs = {
        'icon.png': full_icon(1024, letter),
        'splash-icon.png': full_icon(1024, letter),
        'favicon.png': full_icon(48, letter),
        # Adaptive icon: 108dp canvas with a 66dp safe circle, so the bubble stays within ~58%.
        'android-icon-foreground.png': mark(512, 0.54, letter),
        'android-icon-background.png': gradient(512),
        # Themed icon: one opaque colour; the letter is knocked out (ImageDraw writes alpha 0).
        'android-icon-monochrome.png': mark(432, 0.54, letter, ink=(0, 0, 0, 0), echo=None),
    }
    for name, image in outputs.items():
        image.save(args.out / name, optimize=True)
    print(f'Wrote {len(outputs)} identity PNGs to {args.out}')


if __name__ == '__main__':
    main()
