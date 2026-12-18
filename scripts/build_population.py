#!/usr/bin/env python3
"""Build data/population.json: a US dot-density layer, one dot per 1,000 people.

Source: US Census Bureau, 2020 Census centers of population by block group
(about 245,000 block groups of roughly 600-3,000 people each, Puerto Rico included):
https://www.census.gov/geographies/reference-files/time-series/geo/centers-population.html

Each block group gets round(population / 1000) dots, with stochastic rounding so
the national total stays right. The first dot sits on the block group's center
of population; extra dots are scattered a few hundred meters around it.

Output is compact: coordinates quantized to 1e-4 degrees (~10 m) and stored as
deltas from the previous dot, interleaved [dlon, dlat, dlon, dlat, ...].

Usage: python3 scripts/build_population.py
"""

import csv
import json
import math
import random
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache" / "census"
OUT = ROOT / "data" / "population.json"
BASE = "https://www2.census.gov/geo/docs/reference/cenpop2020/blkgrp/"
FILES = ["CenPop2020_Mean_BG.txt", "CenPop2020_Mean_BG72.txt"]  # 50 states + DC, Puerto Rico
PEOPLE_PER_DOT = 1000
Q = 10_000  # quantization: 1e-4 degrees
SPREAD_DEG = 0.0035  # scatter radius for extra dots, ~350 m


def main():
    rng = random.Random(2020)
    CACHE.mkdir(parents=True, exist_ok=True)
    pts, people = [], 0
    for name in FILES:
        path = CACHE / name
        if not path.exists():
            req = urllib.request.Request(BASE + name, headers={"User-Agent": "fastfoodable-builder/1.0"})
            path.write_bytes(urllib.request.urlopen(req, timeout=300).read())
        with open(path, encoding="utf-8-sig") as f:
            for r in csv.DictReader(f):
                pop = int(r["POPULATION"])
                people += pop
                exact = pop / PEOPLE_PER_DOT
                n = int(exact) + (rng.random() < exact - int(exact))
                lat, lon = float(r["LATITUDE"]), float(r["LONGITUDE"])
                for k in range(n):
                    if k == 0:
                        pts.append((lon, lat))
                        continue
                    a = rng.random() * 2 * math.pi
                    d = SPREAD_DEG * math.sqrt(rng.random()) * min(3, math.sqrt(n))
                    pts.append((lon + d * math.cos(a) / math.cos(math.radians(lat)), lat + d * math.sin(a)))

    deltas, px, py = [], 0, 0
    for lon, lat in pts:  # file order is state > county > tract, so neighbors stay close
        x, y = round(lon * Q), round(lat * Q)
        deltas += [x - px, y - py]
        px, py = x, y

    OUT.write_text(json.dumps({
        "source": "US Census Bureau, 2020 Census centers of population by block group",
        "peoplePerDot": PEOPLE_PER_DOT,
        "people": people,
        "q": Q,
        "d": deltas,
    }, separators=(",", ":")))
    print(f"{len(pts):,} dots for {people:,} people -> {OUT} ({OUT.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
