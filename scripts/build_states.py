#!/usr/bin/env python3
"""Build data/states.json: the 50 states and DC, each with its outline,
bounding box and 2020 Census population, for the State view.

Sources:
  * Outlines: US Census cartographic boundaries via the us-atlas package
    (scripts/node_modules, installed with `npm ci --prefix scripts`).
  * Population: 2020 Census block group centers of population, the same
    file build_population.py uses (downloaded there and cached in .cache/census).

Usage: python3 scripts/build_population.py && python3 scripts/build_states.py
"""

import csv
import json
import subprocess
from collections import Counter
from pathlib import Path

from build_data import STATE_ABBR  # noqa: E402  (same folder)

ROOT = Path(__file__).resolve().parent.parent
NM = ROOT / "scripts" / "node_modules"
CENSUS = ROOT / ".cache" / "census" / "CenPop2020_Mean_BG.txt"
OUT = ROOT / "data" / "states.json"
KEEP = {name for name, ab in STATE_ABBR.items() if len(ab) == 2 and ab not in ("PR", "AS", "GU", "MP", "VI")}


def rnd(coords):
    if isinstance(coords[0], (int, float)):
        return [round(coords[0], 4), round(coords[1], 4)]
    return [rnd(c) for c in coords]


def bbox(geom):
    xs, ys = [], []

    def walk(c):
        if isinstance(c[0], (int, float)):
            xs.append(c[0])
            ys.append(c[1])
        else:
            for x in c:
                walk(x)

    walk(geom["coordinates"])
    # Alaska's Aleutians cross the antimeridian; keep the box on the mainland side.
    if max(xs) - min(xs) > 180:
        xs = [x for x in xs if x < 0]
    return [round(min(xs), 3), round(min(ys), 3), round(max(xs), 3), round(max(ys), 3)]


def main():
    if not CENSUS.exists():
        raise SystemExit("Run scripts/build_population.py first (it downloads the Census file).")
    pop = Counter()
    with open(CENSUS, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            pop[r["STATEFP"]] += int(r["POPULATION"])

    with open(NM / "us-atlas" / "states-10m.json", "rb") as f:
        geo = json.loads(subprocess.run([str(NM / ".bin" / "topo2geo"), "states=-"], stdin=f,
                                        capture_output=True, check=True).stdout)
    states = []
    for feat in geo["features"]:
        name = feat["properties"]["name"]
        if name not in KEEP:
            continue
        fips = feat["id"]
        states.append({
            "abbr": STATE_ABBR[name], "name": name, "pop": pop[fips], "bbox": bbox(feat["geometry"]),
            "geometry": {"type": feat["geometry"]["type"], "coordinates": rnd(feat["geometry"]["coordinates"])},
        })
    states.sort(key=lambda s: s["name"])
    OUT.write_text(json.dumps({
        "source": "US Census Bureau: 2020 Census population and cartographic boundaries",
        "states": states,
    }, separators=(",", ":")))
    print(f"{len(states)} states, {sum(s['pop'] for s in states):,} people -> {OUT} ({OUT.stat().st_size / 1e3:.0f} kB)")


if __name__ == "__main__":
    main()
