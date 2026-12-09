#!/usr/bin/env python3
"""Summarise interleaved paired Halo runs: per-arm fps / p50 / p99 / rasters, and the paired
difference of the per-run median frame interval with a bootstrap 95% CI."""
import glob
import random
import re
import statistics
import sys


def parse(path):
    ca = []
    rasters = []
    with open(path, errors="replace") as f:
        for line in f:
            m = re.search(r"native: page-present ca=([0-9.]+)", line)
            if m:
                ca.append(float(m.group(1)))
                continue
            m = re.search(r"gpu_raster_scene: fallbacks=(\d+) rasters=(\d+)", line)
            if m:
                rasters.append(int(m.group(2)))
    if len(ca) < 10:
        return None
    span = (ca[-1] - ca[0]) / 1000.0
    deltas = sorted(ca[i + 1] - ca[i] for i in range(len(ca) - 1))
    n = len(deltas)
    return {
        "fps": (len(ca) - 1) / span,
        "p50": statistics.median(deltas),
        "p99": deltas[max(0, int(n * 0.99) - 1)],
        "frames": len(ca),
        "raster": (sum(rasters) / len(rasters)) if rasters else float("nan"),
    }


def med(xs):
    return statistics.median(xs) if xs else float("nan")


def ci(xs, n=5000):
    if not xs:
        return (float("nan"), float("nan"))
    rng = random.Random(7)
    means = sorted(sum(rng.choice(xs) for _ in xs) / len(xs) for _ in range(n))
    return means[int(n * 0.025)], means[int(n * 0.975) - 1]


out = sys.argv[1]
prefix = sys.argv[2] if len(sys.argv) > 2 else "run"
pairs = []
for a in sorted(glob.glob(f"{out}/{prefix}-*-a.log")):
    b = a.replace("-a.log", "-b.log")
    pa, pb = parse(a), parse(b)
    if pa and pb:
        pairs.append((pa, pb))
if not pairs:
    print("no complete pairs")
    sys.exit(1)
A = [p[0] for p in pairs]
B = [p[1] for p in pairs]
print(f"pairs={len(pairs)}")
for name, arm in (("A", A), ("B", B)):
    print(f"{name}: fps={med([x['fps'] for x in arm]):.1f} "
          f"p50={med([x['p50'] for x in arm]):.2f}ms p99={med([x['p99'] for x in arm]):.2f}ms "
          f"rasters/frame={med([x['raster'] for x in arm]):.2f} frames={med([x['frames'] for x in arm]):.0f}")
diffs = [p[0]["p50"] - p[1]["p50"] for p in pairs]
lo, hi = ci(diffs)
print(f"paired p50 diff (A-B): median={med(diffs):.3f}ms CI95=[{lo:.3f}, {hi:.3f}]ms")
diffs_fps = [p[1]["fps"] - p[0]["fps"] for p in pairs]
print(f"paired fps diff (B-A): median={med(diffs_fps):.2f} CI95=[{ci(diffs_fps)[0]:.2f}, {ci(diffs_fps)[1]:.2f}]")
