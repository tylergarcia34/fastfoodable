# Fastfoodable

**Live site: https://tylergarcia34.github.io/fastfoodable/**

An interactive map of every location of America's 100 biggest fast food chains, worldwide.
Toggle chains on and off to see where each one is, and isn't.

- **100 chains**, ranked by US locations. The list shows the top 50, with one click to expand to all 100.
- A **Type** menu narrows the list to one kind of chain: burgers, chicken, Mexican, pizza, sandwiches, breakfast, coffee and donuts, dessert, or seafood/Asian/other.
- A **State** menu zooms to one state, fades out the rest of the map, and opens a second sidebar comparing that state with the whole US: the chains that are over-represented there per person, the biggest chains with no locations there, and every chain it has.
- A **Draw** button lets you sketch any shape on the map, Zillow-style, and gives the same comparison for whatever is inside it. A drawn shape is kept in the URL too.
- Each chain has its own color and toggles on its own. Shift-click a chain to show only that one, and hover a row to fade out the others.
- Hover a dot for its address, or click it for links to Google Maps and Apple Maps.
- The stats button on each row opens a card with counts by state and by country.
- The URL keeps your view and your selected chains, so any view can be shared as a link.
- A **Population** toggle draws one dot per 1,000 people (US, 2020 Census) under the chains, so you can see whether a chain follows people.
- Each chain's color can be changed from its card. The choice is saved in your browser.
- Light and dark basemaps, and a layout that works on phones.

It's a static site with no build step and no API keys.

## Run it locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Host it

Any static host works: GitHub Pages, Vercel, Netlify or Cloudflare Pages.
On GitHub Pages: **Settings → Pages → Deploy from a branch → `main` / root**.
Then point your own domain at it in that same page.

## Data

| Source | Used for |
|---|---|
| [All the Places](https://www.alltheplaces.xyz) | Most chains. It scrapes each chain's official store locator every week. |
| [OpenStreetMap](https://www.openstreetmap.org) via the Overpass API | Chains that All the Places covers poorly. |

Each chain's card shows which source it came from and how current it is.
Counts are what the source lists, so they can run slightly behind a chain's official store count.

The population layer comes from the [US Census Bureau's 2020 centers of population](https://www.census.gov/geographies/reference-files/time-series/geo/centers-population.html) by block group. Rebuild it with `python3 scripts/build_population.py`.
State outlines and populations (for the State view) come from the same Census files; rebuild them with `python3 scripts/build_states.py`.
The Draw tool counts from `data/points.json`, every US location of every chain in one compact file. Rebuild it after the chain data or the states change, with `python3 scripts/build_points.py`.

Locations are tagged with a country and US state by point-in-polygon against
[Natural Earth](https://www.naturalearthdata.com) (via `world-atlas`) and US Census (via `us-atlas`) boundaries.

### Refresh or change the data

```bash
npm ci --prefix scripts            # boundary files
pip install shapely
python3 scripts/build_data.py      # writes data/manifest.json and data/chains/*.json
```

To rebuild only some chains, pass their ids:

```bash
python3 scripts/build_data.py --only dunkin,cava
```

To add, remove or recolor a chain, edit `scripts/chains.json`. Each chain needs:

- `id`, `name` and `group`
- `color`
- `wikidata`: the brand's Wikidata ID, which both sources tag locations with

Two optional keys:

- `spiders`: extra All the Places spider names to pull from
- `source: "osm"`: always use OpenStreetMap for this chain

All the Places spiders sometimes break for a week. The build script uses each spider's most recent healthy run from the last 12 weeks.

## Credits

- Map rendering: [MapLibre GL JS](https://maplibre.org) (BSD-3), vendored in `vendor/`
- Basemap: [OpenFreeMap](https://openfreemap.org), © [OpenMapTiles](https://openmaptiles.org), data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)
- Locations: [All the Places](https://www.alltheplaces.xyz) (CC0) and [OpenStreetMap](https://www.openstreetmap.org/copyright) (ODbL)
- Inspired by [trains.theojaffee.net](https://trains.theojaffee.net) and [capital.theojaffee.net](https://capital.theojaffee.net)

Chain names belong to their owners. This project isn't affiliated with any of them.
