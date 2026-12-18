#!/usr/bin/env python3
"""Build data/points.json: every US location of every chain in one compact file,
for the Draw tool, which counts the locations inside a shape you draw.

Only locations in the 50 states and DC are kept (the outlines in data/states.json),
so they compare like for like with the US population layer.
Coordinates are rounded to 1e-4 degrees (about 10 m) and delta-encoded, the
same way data/population.json is.

Usage: python3 scripts/build_data.py && python3 scripts/build_states.py && python3 scripts/build_points.py
"""

import json
from pathlib import Path

import numpy as np
import shapely
from shapely.geometry import shape

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT = DATA / "points.json"
Q = 10000


def main():
    states = json.loads((DATA / "states.json").read_text())["states"]
    us = shapely.union_all([shape(s["geometry"]) for s in states])
    shapely.prepare(us)
    manifest = json.loads((DATA / "manifest.json").read_text())

    chains = {}
    kept = 0
    for c in manifest["chains"]:
        d = json.loads((DATA / "chains" / f"{c['id']}.json").read_text())
        lon = np.asarray(d["lon"], dtype=float)
        lat = np.asarray(d["lat"], dtype=float)
        inside = shapely.contains_xy(us, lon, lat) if len(lon) else np.zeros(0, bool)
        x = np.round(lon[inside] * Q).astype(np.int64)
        y = np.round(lat[inside] * Q).astype(np.int64)
        # Sort into half-degree latitude bands, west to east, so the deltas stay small.
        order = np.lexsort((x, y // (Q // 2)))
        x, y = x[order], y[order]
        dx = np.diff(x, prepend=0)
        dy = np.diff(y, prepend=0)
        chains[c["id"]] = np.column_stack([dx, dy]).ravel().tolist()
        kept += len(x)

    OUT.write_text(json.dumps({
        "source": "Fastfoodable chain locations in the 50 states and DC",
        "q": Q,
        "chains": chains,
    }, separators=(",", ":")))
    print(f"{kept:,} US locations from {len(chains)} chains -> {OUT} ({OUT.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
