/* Fast Food Map
 * Each chain is one GeoJSON source + circle layer, loaded the first time it is
 * switched on. State (view + chains on) lives in the URL hash so any view can be shared.
 */
(() => {
  "use strict";

  const STYLES = {
    dark: "https://tiles.openfreemap.org/styles/dark",
    light: "https://tiles.openfreemap.org/styles/positron",
  };
  const FALLBACK_BG = { dark: "#0b0d12", light: "#eef0f3" };
  const US_BOUNDS = [[-124.8, 24.4], [-66.9, 49.4]];
  const DEFAULT_ON = ["mcdonalds", "chick-fil-a", "dunkin", "whataburger", "in-n-out", "culvers"];
  const fmt = new Intl.NumberFormat("en-US");
  const isPhone = () => window.matchMedia("(max-width: 720px)").matches;

  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, html) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const state = {
    manifest: null,
    chains: new Map(), // id -> manifest entry
    data: new Map(), // id -> {lon, lat, addr, fc}
    loading: new Map(), // id -> Promise
    on: [], // enabled ids, in draw order (last = top)
    sort: "group",
    query: "",
    theme: localStorage.getItem("ffm-theme") || "dark",
    detail: null,
    hoverChain: null,
  };

  // ------------------------------------------------------------ URL hash
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    const out = {};
    const v = p.get("view");
    if (v) {
      const [z, lat, lon] = v.split("/").map(Number);
      if ([z, lat, lon].every(Number.isFinite)) out.view = { zoom: z, center: [lon, lat] };
    }
    if (p.has("on")) out.on = p.get("on").split(",").filter(Boolean);
    return out;
  }
  let hashTimer;
  function writeHash() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      const c = map.getCenter();
      const view = `${map.getZoom().toFixed(2)}/${c.lat.toFixed(2)}/${c.lng.toFixed(2)}`;
      history.replaceState(null, "", `#view=${view}&on=${state.on.join(",")}`);
    }, 250);
  }

  // ------------------------------------------------------------ map
  const initial = readHash();
  if (state.theme === "light") document.body.classList.add("light");

  const map = new maplibregl.Map({
    container: "map",
    style: { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": FALLBACK_BG[state.theme] } }] },
    center: initial.view ? initial.view.center : [-96, 38.5],
    zoom: initial.view ? initial.view.zoom : 3.5,
    attributionControl: { compact: true, customAttribution: '<a href="https://www.alltheplaces.xyz" target="_blank">All the Places</a>' },
    dragRotate: false,
    pitchWithRotate: false,
    maxPitch: 0,
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");

  const panelPad = () => (isPhone() ? { top: 60, bottom: 110, left: 20, right: 20 } : { top: 40, bottom: 60, left: 360, right: 70 });
  function fitUS(animate = true) {
    map.fitBounds(US_BOUNDS, { padding: panelPad(), animate, duration: 900 });
  }
  if (!initial.view) fitUS(false);

  async function loadStyle(theme) {
    let style;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const r = await fetch(STYLES[theme], { signal: ctrl.signal });
      clearTimeout(t);
      if (!r.ok) throw new Error(r.status);
      style = await r.json();
    } catch (e) {
      console.warn("Basemap unavailable, using a plain background.", e);
      style = { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": FALLBACK_BG[theme] } }] };
    }
    map.setStyle(style, { diff: false });
  }

  map.on("style.load", () => {
    try { map.setProjection({ type: "globe" }); } catch (_) { /* older engines: stay flat */ }
    // Quiet the basemap labels so the dots carry the map.
    for (const l of map.getStyle().layers) {
      if (l.type === "symbol") {
        try { map.setPaintProperty(l.id, "text-opacity", 0.55); map.setPaintProperty(l.id, "icon-opacity", 0.4); } catch (_) {}
      }
    }
    for (const id of state.on) if (state.data.has(id)) addLayer(id);
    applyHighlight();
  });

  const layerId = (id) => `chain-${id}`;
  function addLayer(id) {
    const d = state.data.get(id);
    const c = state.chains.get(id);
    if (!d) return;
    // While a basemap style is swapping in, adding throws; the style.load handler adds it after.
    try {
      if (!map.getSource(layerId(id))) map.addSource(layerId(id), { type: "geojson", data: d.fc, buffer: 32, maxzoom: 14 });
      if (!map.getLayer(layerId(id))) addCircleLayer(id, c);
    } catch (e) {
      /* style not ready */
    }
  }
  function addCircleLayer(id, c) {
    const light = state.theme === "light";
    map.addLayer({
      id: layerId(id),
      type: "circle",
      source: layerId(id),
      paint: {
        "circle-color": c.color,
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 1, 1.1, 3, 1.7, 5, 2.4, 8, 3.6, 11, 5, 15, 7.5],
        "circle-stroke-color": light ? "rgba(20,22,30,0.7)" : "rgba(0,0,0,0.7)",
        "circle-stroke-width": light
          ? ["interpolate", ["linear"], ["zoom"], 1, 0.3, 8, 0.8, 13, 1.3]
          : ["interpolate", ["linear"], ["zoom"], 3, 0, 7, 0.6, 13, 1.3],
        "circle-opacity": 0.92,
        "circle-stroke-opacity": 0.92,
        "circle-pitch-alignment": "map",
      },
    });
  }
  function removeLayer(id) {
    if (map.getLayer(layerId(id))) map.removeLayer(layerId(id));
  }
  function raiseLayer(id) {
    if (map.getLayer(layerId(id))) map.moveLayer(layerId(id));
  }

  // Dim every other chain while hovering a row, so similar colors can be told apart.
  function applyHighlight() {
    for (const id of state.on) {
      if (!map.getLayer(layerId(id))) continue;
      const dim = state.hoverChain && state.hoverChain !== id && state.on.includes(state.hoverChain);
      map.setPaintProperty(layerId(id), "circle-opacity", dim ? 0.12 : 0.92);
      map.setPaintProperty(layerId(id), "circle-stroke-opacity", dim ? 0.08 : 0.92);
    }
  }

  // ------------------------------------------------------------ data
  function loadChain(id) {
    if (state.data.has(id)) return Promise.resolve(state.data.get(id));
    if (state.loading.has(id)) return state.loading.get(id);
    const p = fetch(`data/chains/${id}.json`)
      .then((r) => {
        if (!r.ok) throw new Error(`${id}: HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        const features = new Array(d.lon.length);
        for (let i = 0; i < d.lon.length; i++) {
          features[i] = { type: "Feature", properties: { i }, geometry: { type: "Point", coordinates: [d.lon[i], d.lat[i]] } };
        }
        d.fc = { type: "FeatureCollection", features };
        state.data.set(id, d);
        state.loading.delete(id);
        return d;
      })
      .catch((e) => {
        state.loading.delete(id);
        throw e;
      });
    state.loading.set(id, p);
    return p;
  }

  async function setOn(id, on) {
    const idx = state.on.indexOf(id);
    if (on && idx === -1) {
      state.on.push(id);
      renderRow(id);
      try {
        await loadChain(id);
      } catch (e) {
        console.error(e);
        state.on = state.on.filter((x) => x !== id);
      }
      if (state.on.includes(id)) {
        addLayer(id);
        raiseLayer(id);
      }
    } else if (!on && idx !== -1) {
      state.on.splice(idx, 1);
      removeLayer(id);
    }
    renderRow(id);
    renderGroupHeads();
    updateStatus();
    writeHash();
  }
  function setMany(ids, on) {
    return Promise.all(ids.map((id) => setOn(id, on)));
  }
  function solo(id) {
    setMany(state.on.filter((x) => x !== id), false);
    setOn(id, true);
  }

  // ------------------------------------------------------------ panel
  const list = $("#chain-list");
  const rows = new Map();

  function chainRow(c) {
    const row = el("div", "chain");
    row.style.setProperty("--c", c.color);
    row.dataset.id = c.id;
    const toggle = el("button", "toggle",
      `<span class="dot"></span><span class="name">${esc(c.name)}</span><span class="count">${fmt.format(c.total)}</span>`);
    toggle.title = `${c.name}: ${fmt.format(c.total)} locations (${fmt.format(c.us)} in the US). Shift-click to show only this one.`;
    toggle.addEventListener("click", (e) => {
      if (e.shiftKey || e.altKey) solo(c.id);
      else setOn(c.id, !state.on.includes(c.id));
    });
    const more = el("button", "more",
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13V8M8 13V3M13 13V6"/></svg>');
    more.title = `${c.name} stats`;
    more.setAttribute("aria-label", `${c.name} stats`);
    more.addEventListener("click", () => openDetail(state.detail === c.id ? null : c.id));
    row.append(toggle, more);
    row.addEventListener("mouseenter", () => { state.hoverChain = c.id; applyHighlight(); });
    row.addEventListener("mouseleave", () => { state.hoverChain = null; applyHighlight(); });
    rows.set(c.id, row);
    return row;
  }
  function renderRow(id) {
    const row = rows.get(id);
    if (!row) return;
    row.classList.toggle("on", state.on.includes(id));
    row.classList.toggle("loading", state.loading.has(id));
    row.classList.toggle("detail-open", state.detail === id);
    row.querySelector(".toggle").setAttribute("aria-pressed", state.on.includes(id));
  }

  const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
  function renderList() {
    list.innerHTML = "";
    const q = norm(state.query);
    let chains = state.manifest.chains.filter((c) => !q || norm(c.name).includes(q));
    if (!chains.length) {
      list.append(el("div", "empty", "No chain by that name"));
      return;
    }
    if (state.sort === "group") {
      for (const g of state.manifest.groups) {
        const members = chains.filter((c) => c.group === g.id).sort((a, b) => b.total - a.total);
        if (!members.length) continue;
        const head = el("div", "group-head", `<span>${esc(g.name)}</span>`);
        const btn = el("button");
        btn.dataset.group = g.id;
        btn.addEventListener("click", () => {
          const ids = members.map((c) => c.id);
          setMany(ids, !ids.every((id) => state.on.includes(id)));
        });
        head.append(btn);
        list.append(head);
        for (const c of members) list.append(rows.get(c.id) || chainRow(c));
      }
    } else {
      chains = [...chains].sort(state.sort === "count" ? (a, b) => b.total - a.total : (a, b) => a.name.localeCompare(b.name));
      for (const c of chains) list.append(rows.get(c.id) || chainRow(c));
    }
    for (const c of state.manifest.chains) renderRow(c.id);
    renderGroupHeads();
  }
  function renderGroupHeads() {
    for (const btn of list.querySelectorAll(".group-head button")) {
      const ids = state.manifest.chains.filter((c) => c.group === btn.dataset.group).map((c) => c.id);
      btn.textContent = ids.every((id) => state.on.includes(id)) ? "hide all" : "show all";
    }
  }

  $("#search").addEventListener("input", (e) => {
    state.query = e.target.value;
    renderList();
  });
  $("#search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = list.querySelector(".chain");
      if (first) setOn(first.dataset.id, !state.on.includes(first.dataset.id));
    }
  });
  for (const b of document.querySelectorAll(".seg button")) {
    b.addEventListener("click", () => {
      state.sort = b.dataset.sort;
      document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === b));
      renderList();
    });
  }
  $("#all-on").addEventListener("click", () => setMany(state.manifest.chains.map((c) => c.id), true));
  $("#all-off").addEventListener("click", () => setMany([...state.on], false));
  $("#panel-handle").addEventListener("click", () => $("#panel").classList.toggle("collapsed"));

  // ------------------------------------------------------------ detail card
  function bars(entries, max, color) {
    return `<div class="bars">${entries.map(([k, v]) => `
      <div class="bar" style="--c:${color}"><span class="lbl" title="${esc(k)}">${esc(k)}</span>
      <span class="track"><span class="fill" style="width:${Math.max(2, (v / max) * 100)}%"></span></span>
      <span class="val">${fmt.format(v)}</span></div>`).join("")}</div>`;
  }
  function openDetail(id) {
    const prev = state.detail;
    state.detail = id;
    if (prev) renderRow(prev);
    const box = $("#detail");
    if (!id) {
      box.hidden = true;
      return;
    }
    renderRow(id);
    const c = state.chains.get(id);
    const states = Object.entries(c.byState).slice(0, 10);
    const countries = Object.entries(c.byCountry).filter(([k]) => k !== "Unknown").slice(0, 8);
    const date = new Date(c.source.date + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    box.style.setProperty("--c", c.color);
    box.innerHTML = `
      <div class="d-head"><span class="dot"></span><h2>${esc(c.name)}</h2><button class="close" aria-label="Close">×</button></div>
      <div class="stats">
        <div class="stat"><b>${fmt.format(c.total)}</b><span>locations</span></div>
        <div class="stat"><b>${fmt.format(c.us)}</b><span>in the US</span></div>
        <div class="stat"><b>${fmt.format(c.countries)}</b><span>${c.countries === 1 ? "country" : "countries"}</span></div>
      </div>
      ${states.length ? `<h3>Most locations by state</h3>${bars(states, states[0][1], c.color)}` : ""}
      ${countries.length > 1 ? `<h3>Most locations by country</h3>${bars(countries, countries[0][1], c.color)}` : ""}
      <div class="actions"><button data-act="solo">Show only this</button><button data-act="fit">Zoom to it</button></div>
      <div class="src">Source: ${esc(c.source.name)}, ${date}. Counts are what the source lists, so they can trail the chain's official number.</div>`;
    box.hidden = false;
    box.querySelector(".close").addEventListener("click", () => openDetail(null));
    box.querySelector('[data-act="solo"]').addEventListener("click", () => solo(id));
    box.querySelector('[data-act="fit"]').addEventListener("click", async () => {
      await setOn(id, true);
      fitChain(id);
    });
  }
  // Fit to where most of a chain is (1st–99th percentile), so a few far-flung stores don't zoom out to the world.
  function fitChain(id) {
    const d = state.data.get(id);
    if (!d || !d.lon.length) return;
    const q = (arr) => {
      const s = Float64Array.from(arr).sort();
      const k = (p) => s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
      return [k(0.01), k(0.99)];
    };
    const [w, e] = q(d.lon);
    const [s, n] = q(d.lat);
    map.fitBounds([[w, s], [e, n]], { padding: panelPad(), maxZoom: 11, duration: 900 });
  }

  // ------------------------------------------------------------ status line
  function boundsTest() {
    const b = map.getBounds();
    let w = b.getWest(), e = b.getEast();
    const s = b.getSouth(), n = b.getNorth();
    if (e - w >= 360) return (lon, lat) => lat >= s && lat <= n;
    w = ((w + 540) % 360) - 180;
    e = ((e + 540) % 360) - 180;
    return w <= e
      ? (lon, lat) => lat >= s && lat <= n && lon >= w && lon <= e
      : (lon, lat) => lat >= s && lat <= n && (lon >= w || lon <= e);
  }
  function updateStatus() {
    const status = $("#status");
    const shown = state.on.filter((id) => state.data.has(id));
    if (!state.on.length) {
      status.innerHTML = "Pick a chain to see its locations";
      return;
    }
    if (!shown.length) {
      status.innerHTML = "Loading…";
      return;
    }
    const inView = boundsTest();
    let n = 0;
    for (const id of shown) {
      const d = state.data.get(id);
      for (let i = 0; i < d.lon.length; i++) if (inView(d.lon[i], d.lat[i])) n++;
    }
    const k = state.on.length;
    status.innerHTML = `<b>${fmt.format(n)}</b> locations in view · <b>${k}</b> ${k === 1 ? "chain" : "chains"}`;
  }
  map.on("moveend", () => {
    updateStatus();
    writeHash();
  });

  // ------------------------------------------------------------ hover + click
  const tip = $("#tooltip");
  const hitBox = (pt, r) => [[pt.x - r, pt.y - r], [pt.x + r, pt.y + r]];
  function featuresAt(pt, r) {
    const layers = state.on.map(layerId).filter((l) => map.getLayer(l));
    if (!layers.length) return [];
    const seen = new Set();
    const out = [];
    // Topmost layers first, matching what is drawn on top.
    for (const f of map.queryRenderedFeatures(hitBox(pt, r), { layers })) {
      const id = f.layer.id.slice(6);
      const key = `${id}:${f.properties.i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id, i: f.properties.i });
    }
    return out;
  }
  const label = ({ id, i }) => {
    const c = state.chains.get(id);
    return { c, addr: state.data.get(id).addr[i] || "Address not listed", lon: state.data.get(id).lon[i], lat: state.data.get(id).lat[i] };
  };

  map.on("mousemove", (e) => {
    if (isPhone()) return;
    const hits = featuresAt(e.point, 5);
    map.getCanvas().style.cursor = hits.length ? "pointer" : "";
    if (!hits.length) {
      tip.hidden = true;
      return;
    }
    const { c, addr } = label(hits[0]);
    tip.innerHTML = `<div class="t-name" style="--c:${c.color}"><i></i>${esc(c.name)}</div><div class="t-addr">${esc(addr)}</div>${
      hits.length > 1 ? `<div class="t-more">+${hits.length - 1} more nearby, click to see all</div>` : ""}`;
    tip.hidden = false;
    const x = e.originalEvent.clientX, y = e.originalEvent.clientY;
    const r = tip.getBoundingClientRect();
    tip.style.left = `${Math.min(x + 14, innerWidth - r.width - 8)}px`;
    tip.style.top = `${y + 14 + r.height > innerHeight ? y - r.height - 10 : y + 14}px`;
  });
  map.getCanvas().addEventListener("mouseleave", () => { tip.hidden = true; });

  let popup;
  map.on("click", (e) => {
    const hits = featuresAt(e.point, isPhone() ? 12 : 5).slice(0, 8);
    if (!hits.length) return;
    tip.hidden = true;
    const items = hits.map((h) => {
      const { c, addr, lon, lat } = label(h);
      const q = encodeURIComponent(`${c.name}, ${addr}`);
      return `<div class="item"><div class="p-name" style="--c:${c.color}"><i></i>${esc(c.name)}</div>
        <div class="p-addr">${esc(addr)}</div>
        <div class="p-links"><a href="https://www.google.com/maps/search/?api=1&query=${q}" target="_blank" rel="noopener">Google Maps</a>
        <a href="https://maps.apple.com/?q=${encodeURIComponent(c.name)}&ll=${lat},${lon}" target="_blank" rel="noopener">Apple Maps</a></div></div>`;
    });
    const first = label(hits[0]);
    if (popup) popup.remove();
    popup = new maplibregl.Popup({ maxWidth: "300px", offset: 8 })
      .setLngLat([first.lon, first.lat])
      .setHTML(`<div class="popup">${items.join("")}</div>`)
      .addTo(map);
  });

  // ------------------------------------------------------------ buttons
  $("#usa-btn").addEventListener("click", () => fitUS());
  $("#world-btn").addEventListener("click", () => map.flyTo({ center: [-40, 25], zoom: isPhone() ? 0.6 : 1.4, duration: 1100 }));
  $("#theme-btn").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    localStorage.setItem("ffm-theme", state.theme);
    document.body.classList.toggle("light", state.theme === "light");
    for (const id of state.on) removeLayer(id);
    loadStyle(state.theme);
  });
  addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      openDetail(null);
      if (popup) popup.remove();
    }
    if (e.key === "/" && document.activeElement !== $("#search")) {
      e.preventDefault();
      $("#search").focus();
    }
  });

  // ------------------------------------------------------------ boot
  async function boot() {
    loadStyle(state.theme);
    const r = await fetch("data/manifest.json");
    state.manifest = await r.json();
    for (const c of state.manifest.chains) state.chains.set(c.id, c);
    const total = state.manifest.chains.reduce((s, c) => s + c.total, 0);
    $("#total-count").textContent = fmt.format(total);
    $("#chain-count").textContent = state.manifest.chains.length;
    $("#built").textContent = `${new Date(state.manifest.built + "T12:00:00").toLocaleDateString("en-US", { month: "short", year: "numeric" })}`;
    renderList();
    if (isPhone()) $("#panel").classList.add("collapsed");
    const start = (initial.on || DEFAULT_ON).filter((id) => state.chains.has(id));
    updateStatus();
    await setMany(start, true);
  }
  boot().catch((e) => {
    console.error(e);
    $("#status").textContent = "Couldn't load the chain list. Try reloading.";
  });

  // Exposed for debugging in the console.
  window.ffm = { map, state };
})();
