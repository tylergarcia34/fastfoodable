/* Fastfoodable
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
  const DEFAULT_ON = ["mcdonalds", "chick-fil-a", "dunkin", "whataburger", "waffle-house", "culvers"];
  // Swatches offered in each chain's card, picked to stay distinct on light and dark maps.
  const PALETTE = [
    "#E4002B", "#FF4D6D", "#F472B6", "#E879F9", "#A855F7", "#7C3AED", "#3B5BFF", "#2F8FEA",
    "#00B5E2", "#14B8A6", "#00A862", "#65A30D", "#A3D900", "#FACC15", "#FFB000", "#FF7A00",
    "#C2410C", "#8B5A2B", "#64748B", "#111827",
  ];
  const store = {
    get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
  };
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
    sort: "count",
    query: "",
    theme: store.get("ffb-theme", "light"),
    colors: store.get("ffb-colors", {}), // id -> color chosen by the visitor
    detail: null,
    hoverChain: null,
    expanded: store.get("ffb-expanded", false), // show ranks 51-100
    filter: null, // group id, or null for every type
    rank: new Map(), // id -> rank by US locations
    states: null, // abbr -> {abbr, name, pop, bbox, geometry}
    stateSel: null, // selected state abbr
    area: null, // drawn area: a closed ring of [lon, lat]
    pop: false, // population baseline on?
    popData: null,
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
    out.pop = p.get("pop") === "1";
    if (p.get("state")) out.state = p.get("state").toUpperCase();
    if (p.get("area")) {
      const ring = p.get("area").split(";").map((q) => q.split(",").map(Number));
      if (ring.length >= 3 && ring.every((q) => q.length === 2 && q.every(Number.isFinite))) out.area = [...ring, ring[0]];
    }
    return out;
  }
  const areaParam = () => state.area.slice(0, -1).map(([x, y]) => `${x.toFixed(3)},${y.toFixed(3)}`).join(";");
  let hashTimer;
  function writeHash() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      const c = map.getCenter();
      const view = `${map.getZoom().toFixed(2)}/${c.lat.toFixed(2)}/${c.lng.toFixed(2)}`;
      history.replaceState(null, "", `#view=${view}&on=${state.on.join(",")}${state.pop ? "&pop=1" : ""}${state.stateSel ? `&state=${state.stateSel}` : ""}${state.area ? `&area=${areaParam()}` : ""}`);
    }, 250);
  }

  // ------------------------------------------------------------ map
  const initial = readHash();
  const colorOf = (id) => state.colors[id] || state.chains.get(id).color;
  function applyTheme() {
    document.body.classList.toggle("light", state.theme === "light");
    document.querySelector('meta[name="theme-color"]').content = state.theme === "light" ? "#ffffff" : "#0b0d12";
    $("#theme-btn").title = state.theme === "light" ? "Switch to dark map" : "Switch to light map";
  }
  applyTheme();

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

  const panelPad = () => (isPhone()
    ? { top: 100, bottom: state.stateSel || state.area ? Math.round(innerHeight * 0.58) : 110, left: 20, right: 20 }
    : { top: 64, bottom: 60, left: 40, right: 70 });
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
    // Quiet the basemap labels so the dots carry the map.
    for (const l of map.getStyle().layers) {
      if (l.type === "symbol") {
        try { map.setPaintProperty(l.id, "text-opacity", 0.55); map.setPaintProperty(l.id, "icon-opacity", 0.4); } catch (_) {}
      }
    }
    if (state.stateSel || state.area) addStateLayers();
    if (state.pop && state.popData) addPopLayer();
    for (const id of state.on) if (state.data.has(id)) addLayer(id);
    applyHighlight();
  });

  // ------------------------------------------------------------ population baseline
  // US Census 2020, one dot per 1,000 people, drawn under every chain.
  const POP = "population";
  function addPopLayer() {
    try {
      if (!map.getSource(POP)) map.addSource(POP, { type: "geojson", data: state.popData, maxzoom: 12 });
      if (map.getLayer(POP)) return;
      const firstChain = [...state.on.map(layerId), MASK].find((l) => map.getLayer(l));
      const light = state.theme === "light";
      map.addLayer({
        id: POP,
        type: "circle",
        source: POP,
        paint: {
          "circle-color": light ? "#000000" : "#ffffff",
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 2, 0.7, 4, 0.8, 6, 0.95, 9, 1.4, 12, 2, 15, 2.8],
          "circle-opacity": light
            ? ["interpolate", ["linear"], ["zoom"], 2, 0.52, 6, 0.5, 10, 0.55]
            : ["interpolate", ["linear"], ["zoom"], 2, 0.42, 6, 0.42, 10, 0.5],
          "circle-pitch-alignment": "map",
        },
      }, firstChain);
    } catch (e) {
      /* style not ready; style.load adds it */
    }
  }
  let popRaw;
  function fetchPopulation() {
    popRaw ??= fetch("data/population.json").then((r) => {
      if (!r.ok) throw new Error(`population: HTTP ${r.status}`);
      return r.json();
    });
    popRaw.catch(() => { popRaw = null; });
    return popRaw;
  }
  async function loadPopulation() {
    if (state.popData) return state.popData;
    const j = await fetchPopulation();
    const features = new Array(j.d.length / 2);
    let x = 0, y = 0;
    for (let i = 0, k = 0; i < j.d.length; i += 2, k++) {
      x += j.d[i];
      y += j.d[i + 1];
      features[k] = { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [x / j.q, y / j.q] } };
    }
    state.popMeta = { perDot: j.peoplePerDot, people: j.people };
    state.popData = { type: "FeatureCollection", features };
    return state.popData;
  }
  async function setPopulation(on) {
    state.pop = on;
    const btn = $("#pop-btn");
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", on);
    if (on) {
      btn.classList.add("loading");
      try {
        await loadPopulation();
      } catch (e) {
        console.error(e);
        state.pop = false;
        btn.classList.remove("on");
      }
      btn.classList.remove("loading");
      if (state.pop) addPopLayer();
    } else if (map.getLayer(POP)) {
      map.removeLayer(POP);
    }
    writeHash();
  }

  const layerId = (id) => `chain-${id}`;
  const SEL = "state-sel", MASK = "state-mask";
  function addLayer(id) {
    const d = state.data.get(id);
    if (!d) return;
    // While a basemap style is swapping in, adding throws; the style.load handler adds it after.
    try {
      if (!map.getSource(layerId(id))) map.addSource(layerId(id), { type: "geojson", data: d.fc, buffer: 32, maxzoom: 14 });
      if (!map.getLayer(layerId(id))) addCircleLayer(id);
    } catch (e) {
      /* style not ready */
    }
  }
  function addCircleLayer(id) {
    const light = state.theme === "light";
    map.addLayer({
      id: layerId(id),
      type: "circle",
      source: layerId(id),
      paint: {
        "circle-color": colorOf(id),
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 1, 1.1, 3, 1.7, 5, 2.4, 8, 3.6, 11, 5, 15, 7.5],
        "circle-stroke-color": light ? "rgba(20,22,30,0.5)" : "rgba(0,0,0,0.7)",
        "circle-stroke-width": light
          ? ["interpolate", ["linear"], ["zoom"], 1, 0.2, 6, 0.35, 9, 0.7, 13, 1.1]
          : ["interpolate", ["linear"], ["zoom"], 3, 0, 7, 0.6, 13, 1.3],
        "circle-opacity": 0.92,
        "circle-stroke-opacity": 0.92,
        "circle-pitch-alignment": "map",
      },
    }, map.getLayer(MASK) ? MASK : undefined);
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
  const TOP = 50;
  const list = $("#chain-list");
  const rows = new Map();

  function chainRow(c) {
    const row = el("div", "chain");
    row.style.setProperty("--c", colorOf(c.id));
    row.dataset.id = c.id;
    const toggle = el("button", "toggle",
      `<span class="rank">${state.rank.get(c.id)}</span><span class="dot"></span><span class="name">${esc(c.name)}</span><span class="count">${fmt.format(c.us)}</span>`);
    toggle.title = `#${state.rank.get(c.id)} ${c.name}: ${fmt.format(c.us)} US locations, ${fmt.format(c.total)} worldwide. Shift-click to show only this one.`;
    toggle.addEventListener("click", (e) => {
      if (e.shiftKey || e.altKey) solo(c.id);
      // With another chain's card open, clicking a row moves the card to this chain
      // (and puts it on the map) rather than switching it off.
      else if (state.detail && state.detail !== c.id) {
        openDetail(c.id);
        setOn(c.id, true);
      } else setOn(c.id, !state.on.includes(c.id));
    });
    const more = el("button", "more",
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13V8M8 13V3M13 13V6"/></svg>');
    more.title = `${c.name}: stats and color`;
    more.setAttribute("aria-label", `${c.name} stats and color`);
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
    for (const r of document.querySelectorAll(`#state-panel .sp-row[data-id="${id}"]`)) r.classList.toggle("on", state.on.includes(id));
  }

  const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
  // The chains the list shows right now: search looks through all 100; otherwise the top 50 unless expanded.
  function visibleChains() {
    const q = norm(state.query);
    return state.manifest.chains.filter((c) =>
      (q ? norm(c.name).includes(q) : state.expanded || state.rank.get(c.id) <= TOP) &&
      (!state.filter || c.group === state.filter));
  }
  function renderList() {
    list.innerHTML = "";
    list.classList.toggle("ranked", state.sort === "count");
    const chains = visibleChains().sort(state.sort === "count"
      ? (a, b) => state.rank.get(a.id) - state.rank.get(b.id)
      : (a, b) => a.name.localeCompare(b.name));
    if (!chains.length) list.append(el("div", "empty", state.query ? "No chain by that name" : "No chains of this type in the top 50"));
    for (const c of chains) list.append(rows.get(c.id) || chainRow(c));
    if (!state.query) {
      const hidden = state.manifest.chains.filter((c) => state.rank.get(c.id) > TOP && (!state.filter || c.group === state.filter)).length;
      if (hidden) {
        const btn = el("button", "expand", state.expanded
          ? `Show the top ${TOP} only <span aria-hidden="true">↑</span>`
          : `Show ${TOP + 1}–${state.manifest.chains.length}${state.filter ? ` <span class="n">${hidden} more</span>` : ""} <span aria-hidden="true">↓</span>`);
        btn.addEventListener("click", () => {
          state.expanded = !state.expanded;
          store.set("ffb-expanded", state.expanded);
          renderList();
        });
        list.append(btn);
      }
    }
    for (const c of state.manifest.chains) renderRow(c.id);
  }

  // Filter menu: one type at a time, or every type.
  const filterBtn = $("#filter-btn");
  const filterMenu = $("#filter-menu");
  function renderFilter() {
    const groups = state.manifest.groups;
    const label = state.filter ? groups.find((g) => g.id === state.filter).name : "Type";
    $("#filter-label").textContent = label;
    filterBtn.classList.toggle("active", !!state.filter);
    const count = (gid) => state.manifest.chains.filter((c) => !gid || c.group === gid).length;
    filterMenu.innerHTML = [{ id: null, name: "All types" }, ...groups].map((g) =>
      `<button role="menuitemradio" aria-checked="${state.filter === g.id}" data-g="${g.id ?? ""}">
        <span>${esc(g.name)}</span><span class="n">${count(g.id)}</span></button>`).join("");
  }
  function setFilterMenu(open) {
    filterMenu.hidden = !open;
    filterBtn.setAttribute("aria-expanded", open);
    if (open) setStateMenu(false);
  }
  filterBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setFilterMenu(filterMenu.hidden);
  });
  filterMenu.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-g]");
    if (!b) return;
    state.filter = b.dataset.g || null;
    setFilterMenu(false);
    renderFilter();
    renderList();
  });
  document.addEventListener("click", (e) => {
    if (!filterMenu.hidden && !e.target.closest("#filter-btn, #filter-menu")) setFilterMenu(false);
    if (!stateMenu.hidden && !e.target.closest("#state-btn, #state-menu")) setStateMenu(false);
  });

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
  $("#all-on").addEventListener("click", () => setMany(visibleChains().map((c) => c.id), true));
  $("#all-off").addEventListener("click", () => setMany([...state.on], false));
  $("#panel-handle").addEventListener("click", () => $("#panel").classList.toggle("collapsed"));

  // ------------------------------------------------------------ state view
  // Pick a state: zoom to it, dim everything else, and open a second sidebar that compares
  // each chain's locations per person there with its rate across the whole US.
  const stateBtn = $("#state-btn");
  const stateMenu = $("#state-menu");

  async function loadStates() {
    if (state.states) return state.states;
    const r = await fetch("data/states.json");
    if (!r.ok) throw new Error(`states: HTTP ${r.status}`);
    state.states = new Map((await r.json()).states.map((st) => [st.abbr, st]));
    return state.states;
  }
  const stateTotal = (ab) => state.manifest.chains.reduce((n, c) => n + (c.byState[ab] || 0), 0);

  function setStateMenu(open) {
    stateMenu.hidden = !open;
    stateBtn.setAttribute("aria-expanded", open);
    if (open) {
      setFilterMenu(false);
      renderStateOptions();
      const input = $("#state-search");
      input.value = "";
      renderStateOptions();
      if (!isPhone()) input.focus();
    }
  }
  function renderStateOptions() {
    const q = norm($("#state-search").value);
    const items = [{ abbr: "", name: "All states" }, ...state.states.values()]
      .filter((st) => !q || !st.abbr || norm(st.name).includes(q) || norm(st.abbr) === q);
    $("#state-options").innerHTML = items.map((st) =>
      `<button role="menuitemradio" aria-checked="${(state.stateSel || "") === st.abbr}" data-st="${st.abbr}">
        <span>${esc(st.name)}</span>${st.abbr ? `<span class="n">${st.abbr}</span>` : ""}</button>`).join("");
  }
  stateBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!state.states) {
      stateBtn.classList.add("loading");
      try { await loadStates(); } finally { stateBtn.classList.remove("loading"); }
    }
    setStateMenu(stateMenu.hidden);
  });
  $("#state-search").addEventListener("input", renderStateOptions);
  $("#state-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = $("#state-options").querySelector("button[data-st]:not([data-st=''])");
      if (first) { selectState(first.dataset.st); setStateMenu(false); }
    }
  });
  $("#state-options").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-st]");
    if (!b) return;
    setStateMenu(false);
    selectState(b.dataset.st || null);
  });

  // The outline being compared: the selected state, or a drawn area.
  function currentGeometry() {
    if (state.stateSel && state.states) return state.states.get(state.stateSel)?.geometry;
    if (state.area) return { type: "Polygon", coordinates: [state.area] };
    return null;
  }
  function maskFor(geom) {
    // The whole world with the shape cut out of it.
    const polys = geom.type === "Polygon" ? [geom.coordinates] : geom.coordinates;
    const world = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]];
    return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [world, ...polys.map((p) => p[0])] } };
  }
  function addStateLayers() {
    const geom = currentGeometry();
    if (!geom) return;
    try {
      // The mask sits on top of everything, so dots outside the shape fade back too.
      const light = state.theme === "light";
      const feat = { type: "Feature", properties: {}, geometry: geom };
      if (map.getSource(SEL)) map.getSource(SEL).setData(feat);
      else map.addSource(SEL, { type: "geojson", data: feat });
      if (map.getSource(MASK)) map.getSource(MASK).setData(maskFor(geom));
      else map.addSource(MASK, { type: "geojson", data: maskFor(geom) });
      if (!map.getLayer(MASK)) map.addLayer({ id: MASK, type: "fill", source: MASK,
        paint: { "fill-color": light ? "#f4f5f7" : "#05070b", "fill-opacity": light ? 0.62 : 0.58 } });
      if (!map.getLayer(SEL)) map.addLayer({ id: SEL, type: "line", source: SEL,
        paint: { "line-color": light ? "#15171c" : "#e8eaf0", "line-width": 1.6, "line-opacity": 0.85 } });
    } catch (e) {
      /* style not ready; style.load adds them */
    }
  }
  function removeStateLayers() {
    for (const id of [SEL, MASK]) {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    }
  }
  function setCompareOpen(open) {
    document.body.classList.toggle("state-open", open);
    map.resize();
    if (open) addStateLayers();
    else {
      removeStateLayers();
      $("#state-panel").hidden = true;
    }
  }

  async function selectState(ab, { fly = true } = {}) {
    if (ab) await loadStates();
    if (ab && !state.states.has(ab)) ab = null;
    state.stateSel = ab;
    const st = ab && state.states.get(ab);
    $("#state-label").textContent = st ? st.name : "State";
    stateBtn.classList.toggle("active", !!st);
    if (st && state.area) clearArea();
    setCompareOpen(!!(st || state.area));
    if (st) {
      renderPanel(statsFor(ab));
      if (fly) {
        const [w, s2, e, n] = st.bbox;
        map.fitBounds([[w, s2], [e, n]], { padding: panelPad(), maxZoom: 9, duration: 900 });
      }
    }
    writeHash();
  }

  // Enough locations to mean something: at least 3, more in big places.
  const minCount = (pop) => Math.max(3, Math.round(pop / 2e6));

  function statsFor(ab) {
    const st = state.states.get(ab);
    const usPop = [...state.states.values()].reduce((n, x) => n + x.pop, 0);
    const rows = state.manifest.chains.map((c) => {
      const here = c.byState[ab] || 0;
      const nat = Object.entries(c.byState).reduce((n, [k, v]) => n + (state.states.has(k) ? v : 0), 0);
      const ratio = nat ? (here / st.pop) / (nat / usPop) : 0;
      return { c, here, nat, ratio };
    });
    const over = rows.filter((r) => r.here >= minCount(st.pop) && r.ratio >= 1.25).sort((a, b) => b.ratio - a.ratio).slice(0, 8);
    const missing = rows.filter((r) => r.here === 0).sort((a, b) => b.nat - a.nat);
    const present = rows.filter((r) => r.here > 0).sort((a, b) => b.here - a.here);
    const totals = [...state.states.keys()].map((k) => [k, stateTotal(k) / state.states.get(k).pop]).sort((a, b) => b[1] - a[1]);
    const total = stateTotal(ab);
    const ord = (n) => n + ([, "st", "nd", "rd"][(n % 100 >> 3) ^ 1 && n % 10] || "th");
    return {
      kind: "state", title: st.name, sub: `${fmt.format(st.pop)} people · 2020 Census`,
      tiles: [
        [fmt.format(total), "locations"],
        [((total / st.pop) * 1e5).toFixed(1), "per 100k people"],
        [ord(totals.findIndex(([k]) => k === ab) + 1), `of ${state.states.size} for density`],
      ],
      over, missing, present, comparable: true,
      missingNote: `The biggest chains with no locations in ${esc(st.name)}.`,
    };
  }

  function spRow(r, right, title) {
    return `<button class="sp-row${state.on.includes(r.c.id) ? " on" : ""}" data-id="${r.c.id}" style="--c:${colorOf(r.c.id)}" title="${esc(title)}">
      <span class="dot"></span><span class="name">${esc(r.c.name)}</span>${right}</button>`;
  }
  const ratioText = (x) => (x >= 10 ? Math.round(x) : x.toFixed(1)) + "×";
  function renderPanel(S) {
    const box = $("#state-panel");
    const head = `
      <div class="sp-head">
        <div><h2>${esc(S.title)}</h2><p>${S.sub}</p></div>
        <button class="close" aria-label="Close this comparison">×</button>
      </div>`;
    if (S.loading) {
      box.innerHTML = `${head}<p class="sp-empty sp-loading">${S.loading}</p>`;
    } else {
      const missShown = S.missing.slice(0, 10);
      const area = S.kind === "area";
      box.innerHTML = `${head}
      <div class="stats">${S.tiles.map(([b, s]) => `<div class="stat"><b>${b}</b><span>${s}</span></div>`).join("")}</div>
      ${S.comparable ? `
      <h3>Over-represented here</h3>
      <p class="sp-note">More locations per person than across the US as a whole.</p>
      ${S.over.length ? `<div class="sp-list">${S.over.map((r) => spRow(r,
        `<span class="badge">${ratioText(r.ratio)}</span><span class="count">${fmt.format(r.here)}</span>`,
        `${r.c.name}: ${fmt.format(r.here)} here, ${r.ratio.toFixed(1)}× the US rate per person`)).join("")}</div>
        <button class="sp-action" data-act="map-over">Show only these on the map</button>`
        : `<p class="sp-empty">No chain stands out here: every chain is close to its national rate.</p>`}

      <h3>Missing here</h3>
      <p class="sp-note">${S.missingNote}</p>
      ${missShown.length ? `<div class="sp-list">${missShown.map((r) => spRow(r,
        area ? `<span class="count">~${fmt.format(Math.round(r.expected))} expected</span>` : `<span class="count">#${state.rank.get(r.c.id)} US</span>`,
        area ? `${r.c.name}: none here, though ${r.expected.toFixed(1)} would match its US rate. Turn it on to see the nearest.`
          : `${r.c.name}: none here, ${fmt.format(r.nat)} elsewhere in the US. Turn it on to see the nearest.`)).join("")}</div>
        ${S.missing.length > missShown.length ? `<p class="sp-note">…and ${S.missing.length - missShown.length} more${area ? "" : " of the 100"}.</p>` : ""}`
        : `<p class="sp-empty">${area ? "No big chain is missing here." : "All 100 chains have at least one location here."}</p>`}`
      : `<p class="sp-empty">${S.why}</p>`}

      <h3>Every chain here <span class="h-n">${S.present.length}</span></h3>
      ${S.present.length ? `<div class="sp-list">${S.present.map((r) => spRow(r,
        `<span class="count">${fmt.format(r.here)}</span>`,
        `${r.c.name}: ${fmt.format(r.here)} locations here`)).join("")}</div>` : `<p class="sp-empty">None of the 100 chains has a location here.</p>`}
      ${S.foot ? `<p class="sp-note sp-foot">${S.foot}</p>` : ""}`;
    }
    box.hidden = false;
    box.scrollTop = 0;
    box.querySelector(".close").addEventListener("click", () => (state.area ? selectArea(null) : selectState(null)));
    box.querySelector('[data-act="map-over"]')?.addEventListener("click", () => {
      const ids = S.over.map((r) => r.c.id);
      setMany(state.on.filter((id) => !ids.includes(id)), false);
      setMany(ids, true);
    });
    for (const b of box.querySelectorAll(".sp-row")) {
      const id = b.dataset.id;
      b.addEventListener("click", (e) => {
        if (e.shiftKey || e.altKey) solo(id);
        else setOn(id, !state.on.includes(id));
      });
      b.addEventListener("mouseenter", () => { state.hoverChain = id; applyHighlight(); });
      b.addEventListener("mouseleave", () => { state.hoverChain = null; applyHighlight(); });
    }
  }

  // ------------------------------------------------------------ draw an area
  // Drag any shape on the map, Zillow-style, and compare the chains inside it with
  // the whole US, the same way the state view does.
  const drawBtn = $("#draw-btn");
  const DRAW = "draw-line";
  let drawMode = false;
  let drawing = null; // { id, pts: [[x, y], ...] } in screen pixels, while a shape is being drawn
  let areaToken = 0;
  let drewAt = 0; // the click that ends a drag shouldn't open a store popup

  let pointsRaw;
  function loadPoints() {
    // Every US location of every chain, for counting what falls inside a shape.
    pointsRaw ??= fetch("data/points.json")
      .then((r) => {
        if (!r.ok) throw new Error(`points: HTTP ${r.status}`);
        return r.json();
      })
      .then((j) => {
        const out = new Map();
        for (const [id, d] of Object.entries(j.chains)) {
          const n = d.length / 2;
          const lon = new Float64Array(n), lat = new Float64Array(n);
          let x = 0, y = 0;
          for (let i = 0; i < n; i++) {
            x += d[2 * i];
            y += d[2 * i + 1];
            lon[i] = x / j.q;
            lat[i] = y / j.q;
          }
          out.set(id, { lon, lat });
        }
        return out;
      });
    pointsRaw.catch(() => { pointsRaw = null; });
    return pointsRaw;
  }
  let peopleXY;
  function loadPeople() {
    // Population dots in the 50 states and DC (Puerto Rico dropped, to match the chain counts).
    peopleXY ??= fetchPopulation().then((j) => {
      const lon = [], lat = [];
      let x = 0, y = 0;
      for (let i = 0; i < j.d.length; i += 2) {
        x += j.d[i];
        y += j.d[i + 1];
        const X = x / j.q, Y = y / j.q;
        if (Y < 18.7 && X > -67.5 && X < -65) continue;
        lon.push(X);
        lat.push(Y);
      }
      return { lon: Float64Array.from(lon), lat: Float64Array.from(lat), perDot: j.peoplePerDot };
    });
    peopleXY.catch(() => { peopleXY = null; });
    return peopleXY;
  }

  function insideTest(ring) {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const [x, y] of ring) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
    const len = ring.length;
    return (x, y) => {
      if (x < w || x > e || y < s || y > n) return false;
      let c = false;
      for (let i = 0, j = len - 1; i < len; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
  }
  function squareMiles(ring) {
    const lat0 = (ring.reduce((n, p) => n + p[1], 0) / ring.length) * Math.PI / 180;
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      a += (ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1]);
    }
    return Math.abs(a / 2) * 69.17 * 69.17 * Math.cos(lat0);
  }
  const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

  async function areaStats(ring) {
    const [pts, ppl] = await Promise.all([loadPoints(), loadPeople()]);
    const inside = insideTest(ring);
    let dots = 0;
    for (let i = 0; i < ppl.lon.length; i++) if (inside(ppl.lon[i], ppl.lat[i])) dots++;
    const pop = dots * ppl.perDot;
    const usPop = ppl.lon.length * ppl.perDot;
    let total = 0, usTotal = 0;
    const rows = state.manifest.chains.map((c) => {
      const d = pts.get(c.id) || { lon: [], lat: [] };
      let here = 0;
      for (let i = 0; i < d.lon.length; i++) if (inside(d.lon[i], d.lat[i])) here++;
      const nat = d.lon.length;
      total += here;
      usTotal += nat;
      const expected = (nat * pop) / usPop;
      return { c, here, nat, expected, ratio: expected ? here / expected : 0 };
    });
    const sqmi = squareMiles(ring);
    // Below ~5,000 people a single store swings the rate wildly, so skip the per-person lists.
    const comparable = pop >= 5000;
    return {
      kind: "area", title: "Your area",
      sub: `${pop ? `About ${compact.format(pop)} people` : "No one lives here"} · ${sqmi >= 10 ? fmt.format(Math.round(sqmi)) : sqmi.toFixed(1)} sq mi`,
      tiles: [
        [fmt.format(total), "locations"],
        [pop ? ((total / pop) * 1e5).toFixed(1) : "–", "per 100k people"],
        [pop ? ratioText((total / pop) / (usTotal / usPop)) : "–", "the US rate per person"],
      ],
      comparable,
      why: pop ? "Too few people live in this area to compare chains per person. Draw a bigger area to see which chains stand out."
        : "No one lives in this area, so there's nothing to compare per person.",
      over: rows.filter((r) => r.here >= minCount(pop) && r.ratio >= 1.25).sort((a, b) => b.ratio - a.ratio).slice(0, 8),
      missing: rows.filter((r) => r.here === 0 && r.expected >= 2).sort((a, b) => b.expected - a.expected),
      missingNote: "Chains with none here, though their US rate per person says there should be at least 2.",
      present: rows.filter((r) => r.here > 0).sort((a, b) => b.here - a.here),
      foot: "Counts only locations and people in the 50 states and DC. Population is from the 2020 Census, rounded to the nearest 1,000.",
    };
  }

  function clearArea() {
    state.area = null;
    areaToken++;
    drawBtn.classList.remove("active");
  }
  async function selectArea(ring, { fly = false } = {}) {
    if (ring && state.stateSel) {
      state.stateSel = null;
      $("#state-label").textContent = "State";
      stateBtn.classList.remove("active");
    }
    if (!ring) {
      clearArea();
      setCompareOpen(false);
      writeHash();
      return;
    }
    state.area = ring;
    const token = ++areaToken;
    drawBtn.classList.add("active");
    setCompareOpen(true);
    writeHash();
    if (fly) {
      const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
      // After drawing, only zoom out if the shape no longer fits beside the new sidebar.
      map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]],
        { padding: panelPad(), maxZoom: fly === "keep" ? map.getZoom() : 12, duration: 700 });
    }
    renderPanel({ title: "Your area", sub: `${fmt.format(Math.round(squareMiles(ring)))} sq mi`, loading: "Counting every location inside…" });
    try {
      const S = await areaStats(ring);
      if (token === areaToken) renderPanel(S);
    } catch (e) {
      console.error(e);
      if (token === areaToken) renderPanel({ title: "Your area", sub: "", loading: "Couldn't load the data for this. Try again." });
    }
  }

  function setDrawMode(on) {
    if (on === drawMode) return;
    drawMode = on;
    drawing = null;
    drawBtn.classList.toggle("on", on);
    drawBtn.setAttribute("aria-pressed", on);
    drawBtn.querySelector(".pill-label").textContent = on ? (isPhone() ? "Drag to draw" : "Drag on the map to draw") : "Draw";
    document.body.classList.toggle("drawing", on);
    for (const h of [map.dragPan, map.boxZoom, map.doubleClickZoom]) on ? h.disable() : h.enable();
    setDrawLine(null);
    map.getCanvas().style.cursor = "";
    if (on) {
      tip.hidden = true;
      if (popup) popup.remove();
      // Start loading now so the numbers are ready by the time the shape is closed.
      loadPoints().catch(() => {});
      loadPeople().catch(() => {});
    }
  }
  function setDrawLine(coords) {
    try {
      const data = { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords || [] } };
      if (map.getSource(DRAW)) map.getSource(DRAW).setData(data);
      else if (coords) {
        map.addSource(DRAW, { type: "geojson", data });
        map.addLayer({ id: DRAW, type: "line", source: DRAW,
          paint: { "line-color": state.theme === "light" ? "#15171c" : "#e8eaf0", "line-width": 2.2, "line-dasharray": [2, 1.5] } });
      }
      if (!coords && map.getLayer(DRAW)) { map.removeLayer(DRAW); map.removeSource(DRAW); }
    } catch (_) {
      /* style swapping */
    }
  }
  // Douglas-Peucker, in screen pixels.
  function simplify(pts, tol) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      const [ax, ay] = pts[a], [bx, by] = pts[b];
      const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
      let max = 0, idx = -1;
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / L;
        if (d > max) { max = d; idx = i; }
      }
      if (max > tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }
  const canvasBox = map.getCanvasContainer();
  const localPt = (e) => {
    const r = canvasBox.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  canvasBox.addEventListener("pointerdown", (e) => {
    if (!drawMode) return;
    if (drawing) { drawing = null; setDrawLine(null); return; } // a second finger: let it pinch
    if (e.pointerType === "mouse" && e.button !== 0) return;
    drawing = { id: e.pointerId, pts: [localPt(e)] };
    canvasBox.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  canvasBox.addEventListener("pointermove", (e) => {
    if (!drawing || e.pointerId !== drawing.id) return;
    const p = localPt(e), last = drawing.pts[drawing.pts.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 3) return;
    drawing.pts.push(p);
    setDrawLine([...drawing.pts, drawing.pts[0]].map((q) => map.unproject(q).toArray()));
  });
  const endDraw = (e) => {
    if (!drawing || e.pointerId !== drawing.id) return;
    const pts = drawing.pts;
    drawing = null;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    if (pts.length < 6 || Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys) < 30) {
      setDrawLine(null); // too small to be a shape: keep drawing
      return;
    }
    // A loop starts and ends in the same place, so simplify its two halves on their own.
    let far = 0, best = 0;
    pts.forEach((p, i) => { const d = Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]); if (d > best) { best = d; far = i; } });
    const loop = (tol) => [...simplify(pts.slice(0, far + 1), tol).slice(0, -1), ...simplify(pts.slice(far), tol)];
    let tol = 1.5, simple = loop(tol);
    while (simple.length > 120) simple = loop((tol *= 1.6));
    if (simple.length < 3) simple = pts;
    const ring = simple.map((q) => map.unproject(q).toArray().map((v) => Math.round(v * 1e4) / 1e4));
    ring.push(ring[0]);
    drewAt = performance.now();
    setDrawMode(false);
    selectArea(ring, { fly: "keep" });
  };
  canvasBox.addEventListener("pointerup", endDraw);
  canvasBox.addEventListener("pointercancel", (e) => {
    if (drawing && e.pointerId === drawing.id) { drawing = null; setDrawLine(null); }
  });
  drawBtn.addEventListener("click", () => setDrawMode(!drawMode));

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
    const color = colorOf(id);
    const custom = !!state.colors[id];
    const swatches = [c.color, ...PALETTE.filter((x) => x.toLowerCase() !== c.color.toLowerCase())];
    box.style.setProperty("--c", color);
    box.innerHTML = `
      <div class="d-head"><span class="dot"></span><h2>${esc(c.name)}</h2><span class="d-rank" title="Rank by US locations">#${state.rank.get(id)}</span><button class="close" aria-label="Close">×</button></div>
      <h3>Color ${custom ? '<button class="reset" data-act="reset">reset</button>' : ""}</h3>
      <div class="swatches">
        ${swatches.map((x, i) => `<button class="sw${x.toLowerCase() === color.toLowerCase() ? " on" : ""}" style="--s:${x}" data-color="${x}"
          title="${i === 0 ? "Original color" : x}" aria-label="${i === 0 ? "Original color" : `Color ${x}`}"></button>`).join("")}
        <label class="sw custom" title="Pick any color" aria-label="Pick any color"><input type="color" value="${color}"></label>
      </div>
      <div class="stats">
        <div class="stat"><b>${fmt.format(c.us)}</b><span>in the US</span></div>
        <div class="stat"><b>${fmt.format(c.total)}</b><span>worldwide</span></div>
        <div class="stat"><b>${fmt.format(c.countries)}</b><span>${c.countries === 1 ? "country" : "countries"}</span></div>
      </div>
      ${states.length ? `<h3>Most locations by state</h3>${bars(states, states[0][1], color)}` : ""}
      ${countries.length > 1 ? `<h3>Most locations by country</h3>${bars(countries, countries[0][1], color)}` : ""}
      <div class="actions"><button data-act="solo">Show only this</button><button data-act="fit">Zoom to it</button></div>
      <div class="src">Source: ${esc(c.source.name)}, ${date}. Counts are what the source lists, so they can trail the chain's official number.</div>`;
    box.hidden = false;
    box.querySelector(".close").addEventListener("click", () => openDetail(null));
    for (const b of box.querySelectorAll("[data-color]")) b.addEventListener("click", () => setColor(id, b.dataset.color));
    box.querySelector('input[type="color"]').addEventListener("change", (e) => setColor(id, e.target.value));
    box.querySelector('[data-act="reset"]')?.addEventListener("click", () => setColor(id, null));
    box.querySelector('[data-act="solo"]').addEventListener("click", () => solo(id));
    box.querySelector('[data-act="fit"]').addEventListener("click", async () => {
      await setOn(id, true);
      fitChain(id);
    });
  }
  function setColor(id, color) {
    const c = state.chains.get(id);
    if (!color || color.toLowerCase() === c.color.toLowerCase()) delete state.colors[id];
    else state.colors[id] = color;
    store.set("ffb-colors", state.colors);
    rows.get(id)?.style.setProperty("--c", colorOf(id));
    if (map.getLayer(layerId(id))) map.setPaintProperty(layerId(id), "circle-color", colorOf(id));
    if (state.detail === id) openDetail(id);
    for (const r of document.querySelectorAll(`#state-panel .sp-row[data-id="${id}"]`)) r.style.setProperty("--c", colorOf(id));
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
    if (isPhone() || drawMode) return;
    const hits = featuresAt(e.point, 5);
    map.getCanvas().style.cursor = hits.length ? "pointer" : "";
    if (!hits.length) {
      tip.hidden = true;
      return;
    }
    const { c, addr } = label(hits[0]);
    tip.innerHTML = `<div class="t-name" style="--c:${colorOf(c.id)}"><i></i>${esc(c.name)}</div><div class="t-addr">${esc(addr)}</div>${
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
    if (drawMode || performance.now() - drewAt < 400) return;
    const hits = featuresAt(e.point, isPhone() ? 12 : 5).slice(0, 8);
    if (!hits.length) return;
    tip.hidden = true;
    const items = hits.map((h) => {
      const { c, addr, lon, lat } = label(h);
      const q = encodeURIComponent(`${c.name}, ${addr}`);
      return `<div class="item"><div class="p-name" style="--c:${colorOf(c.id)}"><i></i>${esc(c.name)}</div>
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
  $("#pop-btn").addEventListener("click", () => setPopulation(!state.pop));
  $("#theme-btn").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    store.set("ffb-theme", state.theme);
    applyTheme();
    for (const id of state.on) removeLayer(id);
    loadStyle(state.theme);
  });
  const about = $("#about");
  const setAbout = (open) => { about.hidden = !open; if (open) $(".about-card").focus(); };
  $("#info-btn").addEventListener("click", () => setAbout(about.hidden));
  $("#about-close").addEventListener("click", () => setAbout(false));
  about.addEventListener("click", (e) => { if (e.target === about) setAbout(false); });
  addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!about.hidden) return setAbout(false);
      if (!filterMenu.hidden) return setFilterMenu(false);
      if (!stateMenu.hidden) return setStateMenu(false);
      if (drawMode) return setDrawMode(false);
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
    [...state.manifest.chains].sort((a, b) => b.us - a.us || b.total - a.total).forEach((c, i) => state.rank.set(c.id, i + 1));
    const total = state.manifest.chains.reduce((s, c) => s + c.total, 0);
    $("#total-count").textContent = fmt.format(total);
    $("#chain-count").textContent = state.manifest.chains.length;
    const built = new Date(state.manifest.built + "T12:00:00");
    $("#built").textContent = built.toLocaleDateString("en-US", { month: "short", year: "numeric" });
    const osm = state.manifest.chains.filter((c) => c.source.name === "OpenStreetMap").map((c) => c.name);
    const fill = {
      chains: String(state.manifest.chains.length),
      total: fmt.format(total),
      osm: osm.length ? `${osm.length === 1 ? "one chain" : `${osm.length} chains`}: ${new Intl.ListFormat("en", { type: "conjunction" }).format(osm)}` : "none right now",
      built: built.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }),
    };
    for (const n of document.querySelectorAll("[data-fill]")) n.textContent = fill[n.dataset.fill];
    const start = (initial.on || DEFAULT_ON).filter((id) => state.chains.has(id));
    // A shared link can switch on a chain ranked past 50: open the full list so it can be seen.
    if (initial.on && start.some((id) => state.rank.get(id) > TOP)) state.expanded = true;
    renderFilter();
    renderList();
    if (isPhone()) $("#panel").classList.add("collapsed");
    updateStatus();
    await setMany(start, true);
    if (initial.pop) setPopulation(true);
    if (initial.state) selectState(initial.state, { fly: !initial.view });
    else if (initial.area) selectArea(initial.area, { fly: !initial.view });
  }
  boot().catch((e) => {
    console.error(e);
    $("#status").textContent = "Couldn't load the chain list. Try reloading.";
  });

  // Exposed for debugging in the console.
  window.ffm = { map, state };
})();
