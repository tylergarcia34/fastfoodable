#!/usr/bin/env python3
"""Build the per-chain location files the map loads.

Sources:
  * All the Places (https://www.alltheplaces.xyz): scraped from each chain's
    official store locator. Used for most chains.
  * OpenStreetMap via the Overpass API: used for chains that All the Places
    covers poorly (its count is well under OpenStreetMap's).

Every location is then tagged with its country (and US state) by
point-in-polygon against Natural Earth / US Census boundaries.

Usage:
  npm ci --prefix scripts           # boundary files (world-atlas, us-atlas)
  python3 scripts/build_data.py     # writes data/manifest.json + data/chains/*.json
  python3 scripts/build_data.py --only dunkin,cava   # rebuild some chains
"""

import argparse
import datetime as dt
import json
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path

from shapely import STRtree
from shapely.geometry import Point, shape

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
CACHE = ROOT / ".cache"
OUT = ROOT / "data"
UA = "fastfoodable-builder/1.0"

ATP_HISTORY = "https://data.alltheplaces.xyz/runs/history.json"
OVERPASS = "https://overpass-api.de/api/interpreter"

# Use OpenStreetMap when All the Places has fewer than this share of OSM's count.
ATP_MIN_SHARE = 0.75

US_NAME = "United States of America"
STATE_ABBR = {
    "Alabama": "AL", "Alaska": "AK", "Arizona": "AZ", "Arkansas": "AR", "California": "CA",
    "Colorado": "CO", "Connecticut": "CT", "Delaware": "DE", "District of Columbia": "DC",
    "Florida": "FL", "Georgia": "GA", "Hawaii": "HI", "Idaho": "ID", "Illinois": "IL",
    "Indiana": "IN", "Iowa": "IA", "Kansas": "KS", "Kentucky": "KY", "Louisiana": "LA",
    "Maine": "ME", "Maryland": "MD", "Massachusetts": "MA", "Michigan": "MI", "Minnesota": "MN",
    "Mississippi": "MS", "Missouri": "MO", "Montana": "MT", "Nebraska": "NE", "Nevada": "NV",
    "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY",
    "North Carolina": "NC", "North Dakota": "ND", "Ohio": "OH", "Oklahoma": "OK", "Oregon": "OR",
    "Pennsylvania": "PA", "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD",
    "Tennessee": "TN", "Texas": "TX", "Utah": "UT", "Vermont": "VT", "Virginia": "VA",
    "Washington": "WA", "West Virginia": "WV", "Wisconsin": "WI", "Wyoming": "WY",
    "Puerto Rico": "PR", "American Samoa": "AS", "Guam": "GU",
    "Commonwealth of the Northern Mariana Islands": "MP", "United States Virgin Islands": "VI",
}
# Friendlier names for a few Natural Earth country labels.
COUNTRY_RENAME = {
    US_NAME: "United States", "Dem. Rep. Congo": "DR Congo", "Dominican Rep.": "Dominican Republic",
    "Bosnia and Herz.": "Bosnia and Herzegovina", "Czechia": "Czech Republic",
    "United Arab Emirates": "UAE", "N. Cyprus": "Cyprus", "Côte d'Ivoire": "Ivory Coast",
    "S. Sudan": "South Sudan", "Central African Rep.": "Central African Republic",
    "Eq. Guinea": "Equatorial Guinea", "Solomon Is.": "Solomon Islands",
    "Marshall Is.": "Marshall Islands", "Cayman Is.": "Cayman Islands",
    "Turks and Caicos Is.": "Turks and Caicos", "U.S. Virgin Is.": "US Virgin Islands",
    "British Virgin Is.": "British Virgin Islands", "N. Mariana Is.": "Northern Mariana Islands",
    "Fr. Polynesia": "French Polynesia", "St. Kitts and Nevis": "Saint Kitts and Nevis",
    "St. Vin. and Gren.": "Saint Vincent and the Grenadines", "Antigua and Barb.": "Antigua and Barbuda",
}


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def fetch(url, dest=None, data=None, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=600) as r:
                body = r.read()
            if dest:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(body)
            return body
        except Exception as e:  # noqa: BLE001
            if i == tries - 1:
                raise
            wait = 10 * (i + 1)
            log(f"  retry {url[:80]} in {wait}s ({e})")
            time.sleep(wait)


def cached_json(url, path):
    if not path.exists():
        fetch(url, path)
    return json.loads(path.read_bytes())


# ---------------------------------------------------------------- boundaries

def load_boundaries():
    geo = CACHE / "geo"
    geo.mkdir(parents=True, exist_ok=True)
    nm = SCRIPTS / "node_modules"
    if not nm.exists():
        sys.exit("Run `npm ci --prefix scripts` first (needs world-atlas, us-atlas, topojson-client).")
    topo2geo = nm / ".bin" / "topo2geo"
    for name, src in [("countries", "world-atlas/countries-50m.json"), ("states", "us-atlas/states-10m.json")]:
        out = geo / f"{name}.json"
        if not out.exists():
            with open(nm / src, "rb") as f:
                subprocess.run([str(topo2geo), f"{name}={out}"], stdin=f, check=True)

    def index(path):
        feats = json.loads(path.read_text())["features"]
        geoms = [shape(f["geometry"]) for f in feats]
        names = [f["properties"]["name"] for f in feats]
        return STRtree(geoms), geoms, names

    return index(geo / "countries.json"), index(geo / "states.json")


def locate(tree_idx, lon, lat, max_dist):
    tree, geoms, names = tree_idx
    p = Point(lon, lat)
    for i in tree.query(p, predicate="intersects"):
        return names[i]
    # Coastal points can fall just outside simplified borders: snap to nearest.
    i = tree.nearest(p)
    if i is not None and geoms[i].distance(p) <= max_dist:
        return names[i]
    return None


# ---------------------------------------------------------------- sources

def read_features(path):
    """ATP files hold one feature per line; some runs leave a file truncated,
    so fall back to reading it line by line and keep every complete feature."""
    raw = path.read_bytes()
    try:
        return json.loads(raw).get("features", [])
    except json.JSONDecodeError:
        feats = []
        for line in raw.decode("utf-8", "replace").splitlines():
            line = line.strip().rstrip(",")
            if line.startswith('{"type": "Feature"'):
                try:
                    feats.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
        log(f"  {path.name} is truncated; recovered {len(feats)} features")
        return feats


class ATP:
    """All the Places publishes a full run every week, but individual spiders
    (one per chain and country) break from week to week. For each spider we use
    the most recent run whose output is close to that spider's best recent count."""

    WINDOW = 12  # weeks of runs to consider (a chain can raise this with "lookback")
    HEALTHY = 0.9  # share of the spider's best recent count

    def __init__(self, max_weeks=WINDOW):
        history = json.loads(fetch(ATP_HISTORY))[-max_weeks:]
        self.runs = history
        self.counts = {}  # spider -> {run_id: features}
        for run in history:
            stats = cached_json(run["stats_url"], CACHE / "atp" / "stats" / f"{run['run_id']}.json")
            for r in stats["results"]:
                self.counts.setdefault(r["spider"], {})[run["run_id"]] = r.get("features") or 0
        self.latest = history[-1]

    def best(self, spider, weeks=WINDOW):
        runs = self.runs[-weeks:]
        counts = {r["run_id"]: self.counts.get(spider, {}).get(r["run_id"], 0) for r in runs}
        top = max(counts.values(), default=0)
        for run in reversed(runs):
            n = counts.get(run["run_id"], 0)
            if n > 0 and n >= self.HEALTHY * top:
                return run, n
        return None, 0

    def points(self, spiders, codes, trusted=(), weeks=WINDOW):
        """trusted: spiders listed by hand in chains.json; keep all their features."""
        pts, used = [], []
        for sp in sorted(spiders):
            run, n = self.best(sp, weeks)
            if not run:
                log(f"  {sp}: no usable run")
                continue
            path = CACHE / "atp" / run["run_id"] / f"{sp}.geojson"
            if not path.exists():
                base = run["output_url"].rsplit("/", 1)[0]
                log(f"  download {sp} ({run['run_id'][:10]}, {n})")
                fetch(f"{base}/output/{sp}.geojson", path)
            before = len(pts)
            for f in read_features(path):
                p = f.get("properties") or {}
                g = f.get("geometry") or {}
                if g.get("type") != "Point" or (sp not in trusted and p.get("brand:wikidata") not in codes):
                    continue
                lon, lat = g["coordinates"][:2]
                street = p.get("addr:street_address") or " ".join(
                    x for x in (p.get("addr:housenumber"), p.get("addr:street")) if x)
                pts.append((lon, lat, street, p.get("addr:city"), p.get("addr:state")))
            if len(pts) > before:
                used.append(run["run_id"][:10])
        return pts, used


def osm_points(chain):
    path = CACHE / "osm" / f"{chain['id']}.json"
    if not path.exists():
        regex = "^(" + "|".join(chain["wikidata"]) + ")$"
        q = f'[out:json][timeout:600];nwr["brand:wikidata"~"{regex}"];out center tags;'
        log(f"  overpass {chain['name']}")
        fetch(OVERPASS, path, data=urllib.parse.urlencode({"data": q}).encode())
        time.sleep(5)  # be polite to the public Overpass server
    pts = []
    for e in json.loads(path.read_bytes())["elements"]:
        t = e.get("tags", {})
        lat = e.get("lat", e.get("center", {}).get("lat"))
        lon = e.get("lon", e.get("center", {}).get("lon"))
        if lat is None:
            continue
        street = " ".join(x for x in (t.get("addr:housenumber"), t.get("addr:street")) if x)
        pts.append((lon, lat, street, t.get("addr:city"), t.get("addr:state")))
    return pts


# ---------------------------------------------------------------- build

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", help="comma-separated chain ids to rebuild")
    args = ap.parse_args()

    cfg = json.loads((SCRIPTS / "chains.json").read_text())
    atp = ATP(max([ATP.WINDOW] + [c.get("lookback", 0) for c in cfg["chains"]]))
    run = atp.latest
    log(f"All the Places latest run {run['run_id']}")
    insights = cached_json(run["insights_url"], CACHE / "atp" / run["run_id"] / "_insights.json")
    by_code = {r["code"]: r for r in insights["data"]}
    countries, states = load_boundaries()

    (OUT / "chains").mkdir(parents=True, exist_ok=True)
    manifest_path = OUT / "manifest.json"
    old = {c["id"]: c for c in json.loads(manifest_path.read_text())["chains"]} if manifest_path.exists() else {}
    only = set(args.only.split(",")) if args.only else None
    today = dt.date.today().isoformat()

    out_chains = []
    for chain in cfg["chains"]:
        if only and chain["id"] not in only and chain["id"] in old:
            out_chains.append(old[chain["id"]])
            continue
        codes = set(chain["wikidata"])
        rows = [by_code.get(q, {}) for q in codes]
        spiders = set(chain.get("spiders", []))
        for r in rows:
            for sp in (r.get("atp_splits") or {}).values():
                spiders.update(sp)
        weeks = chain.get("lookback", ATP.WINDOW)
        atp_n = sum(atp.best(sp, weeks)[1] for sp in spiders)
        osm_n = sum(r.get("osm_count") or 0 for r in rows)
        use_osm = chain.get("source") == "osm" or atp_n < ATP_MIN_SHARE * osm_n
        log(f"{chain['name']}: ATP ~{atp_n} vs OSM {osm_n} -> {'OSM' if use_osm else 'ATP'}")
        raw = None
        if use_osm:
            try:
                raw = osm_points(chain)
                source = {"name": "OpenStreetMap", "date": today}
            except Exception as e:  # noqa: BLE001
                log(f"  Overpass failed ({e}); falling back to All the Places")
        if raw is None:
            raw, used = atp.points(spiders, codes, set(chain.get("spiders", [])), weeks)
            if not raw:
                log(f"  !! no data for {chain['name']}, keeping previous build if any")
                if chain["id"] in old:
                    out_chains.append(old[chain["id"]])
                continue
            source = {"name": "All the Places", "date": max(used)}

        seen, lon_l, lat_l, addr_l = set(), [], [], []
        country_c, state_c = Counter(), Counter()
        for lon, lat, street, city, region in raw:
            try:
                lon, lat = float(lon), float(lat)
            except (TypeError, ValueError):
                continue
            if not (-180 <= lon <= 180 and -85 <= lat <= 85) or (abs(lon) < 0.01 and abs(lat) < 0.01):
                continue
            key = (round(lon, 4), round(lat, 4))
            # Scrapes sometimes list a store twice with slightly different coordinates,
            # so a repeated street address within a chain counts as a duplicate too.
            addr_key = re.sub(r"[^a-z0-9]", "", f"{street or ''}{city or ''}".lower()) if street else None
            if key in seen or (addr_key and addr_key in seen):
                continue
            seen.add(key)
            if addr_key:
                seen.add(addr_key)
            country = locate(countries, lon, lat, 0.25) or "Unknown"
            state = None
            if country == US_NAME:
                state = locate(states, lon, lat, 0.25)
                if state:
                    state_c[state] += 1
            elif country in ("Puerto Rico",):
                state = country
            country_c[COUNTRY_RENAME.get(country, country)] += 1
            if country == US_NAME:
                tail = STATE_ABBR.get(state, region or "")
            else:
                tail = COUNTRY_RENAME.get(country, country)
            parts = [x.strip() for x in (street, city) if x and x.strip()]
            parts.append(tail)
            lon_l.append(round(lon, 5))
            lat_l.append(round(lat, 5))
            addr_l.append(", ".join(p for p in parts if p))

        (OUT / "chains" / f"{chain['id']}.json").write_text(
            json.dumps({"lon": lon_l, "lat": lat_l, "addr": addr_l}, separators=(",", ":"), ensure_ascii=False))
        out_chains.append({
            "id": chain["id"], "name": chain["name"], "group": chain["group"], "color": chain["color"],
            "total": len(lon_l), "us": country_c.get("United States", 0),
            "countries": len([c for c in country_c if c != "Unknown"]),
            "byCountry": dict(country_c.most_common()),
            "byState": {STATE_ABBR.get(s, s): n for s, n in state_c.most_common()},
            "source": source,
        })
        log(f"  -> {len(lon_l)} locations, {country_c.get('United States', 0)} in US, "
            f"{out_chains[-1]['countries']} countries")

    manifest = {
        "built": today,
        "groups": cfg["groups"],
        "chains": out_chains,
    }
    manifest_path.write_text(json.dumps(manifest, indent=1, ensure_ascii=False))
    log(f"wrote {manifest_path}")


if __name__ == "__main__":
    main()
