#!/usr/bin/env python3
"""Render evenly spaced frames of a Telegram animated sticker (.tgs) to PNG files.

usage: tgs_frames.py INPUT.tgs OUTPUT_DIR FRAME_COUNT MAX_SIDE

Needs:  pip install rlottie-python Pillow
Writes: OUTPUT_DIR/frame_00.png, frame_01.png, ...
"""
import gzip
import os
import sys


def main() -> int:
    if len(sys.argv) != 5:
        print("usage: tgs_frames.py INPUT.tgs OUTPUT_DIR FRAME_COUNT MAX_SIDE", file=sys.stderr)
        return 2

    src, out_dir, count_s, side_s = sys.argv[1:5]
    count = max(1, int(count_s))
    max_side = max(64, int(side_s))

    try:
        from PIL import Image
        from rlottie_python import LottieAnimation
    except ImportError as e:  # pragma: no cover
        print(f"missing python package: {e}. Run: pip install rlottie-python Pillow", file=sys.stderr)
        return 3

    try:
        if hasattr(LottieAnimation, "from_tgs"):
            anim = LottieAnimation.from_tgs(src)
        else:
            with gzip.open(src, "rb") as f:
                anim = LottieAnimation.from_data(f.read().decode("utf-8"))
    except Exception as e:
        print(f"cannot open tgs: {e}", file=sys.stderr)
        return 4

    total = int(anim.lottie_animation_get_totalframe())
    if total <= 0:
        print("animation has no frames", file=sys.stderr)
        return 5

    width, height = anim.lottie_animation_get_size()
    scale = min(1.0, max_side / float(max(width, height, 1)))
    out_w = max(1, int(width * scale))
    out_h = max(1, int(height * scale))

    wanted = []
    for i in range(count):
        idx = min(total - 1, int(total * (i + 0.5) / count))
        if idx not in wanted:
            wanted.append(idx)

    written = 0
    for n, idx in enumerate(wanted):
        try:
            img = anim.render_pillow_frame(frame_num=idx, width=out_w, height=out_h)
        except TypeError:
            img = anim.render_pillow_frame(frame_num=idx)

        img = img.convert("RGBA")
        background = Image.new("RGB", img.size, (255, 255, 255))
        background.paste(img, mask=img.split()[3])
        background.save(os.path.join(out_dir, f"frame_{n:02d}.png"), "PNG")
        written += 1

    if written == 0:
        print("no frames rendered", file=sys.stderr)
        return 6

    return 0


if __name__ == "__main__":
    sys.exit(main())
