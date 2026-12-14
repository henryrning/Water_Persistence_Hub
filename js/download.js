/* Download page: one selection state drives the map, the list, the summary and the URL.
   Rebuilt per Design Feedback v1 (2026-10-07): the raster stores a continuous
   percentage, so there is no cutoff *selection* step any more — only
   counties, years and a planting window. 70/80/90% survive only as a
   *viewing* filter on the results-viewer map (D13).
   In Django the catalogue (COUNTIES) and package jobs come from the server;
   the selection logic and URL format stay the same. */
(function () {
  const HUB = window.HUB;
  if (!window.COUNTIES?.features) {
    document.querySelector(".dl-steps").innerHTML = '<div class="callout callout-warn" role="alert"><p><strong>County catalogue could not load.</strong> Reload this page to retry. <a href="docs.html">Read the documentation</a>.</p></div>';
    document.getElementById("summary-text").textContent = "County data is unavailable. Reload to retry.";
    return;
  }
  const STATE_NAMES = { ND: "North Dakota", SD: "South Dakota" };
  const README_BYTES = 24 * 1024, EXTRA_FILES = 3; // README.txt, manifest.csv, TERMS.txt

  const features = COUNTIES.features;
  const byFips = new Map(features.map(f => [f.properties.fips, f.properties]));
  const covered = features.filter(f => f.properties.years.length).map(f => f.properties);
  const coveredIn = st => covered.filter(c => c.state === st);

  const sel = { counties: new Set(), years: new Set(), window: null };
  const session = Session.get();

  // ---------- URL state (DL-12) ----------
  function readUrl() {
    const q = new URLSearchParams(location.search);
    (q.get("counties") || "").split(",").filter(f => byFips.has(f) && byFips.get(f).years.length).forEach(f => sel.counties.add(f));
    (q.get("state") || "").split(",").forEach(st => coveredIn(st).forEach(c => sel.counties.add(c.fips)));
    (q.get("years") || "").split(",").map(Number).filter(y => HUB.years.some(hy => hy.y === y && hy.status === "available")).forEach(y => sel.years.add(y));
    const w = q.get("window"); if (HUB.windows.some(x => x.id === w)) sel.window = w;
    if (HUB.backgrounds.some(b => b.id === q.get("bg"))) viewer.bg = q.get("bg");
    if (/^\d{4}-\d\d-\d\d$/.test(q.get("date"))) viewer.day = q.get("date");
    const at = (q.get("at") || "").split(",").map(Number);
    if (background().id !== "none" && at.length === 3 && at.every(Number.isFinite)) startAt = at;
  }
  function selectionQuery() {
    const q = new URLSearchParams();
    if (sel.counties.size) q.set("counties", [...sel.counties].join(","));
    if (sel.years.size) q.set("years", [...sel.years].sort().join(","));
    if (sel.window) q.set("window", sel.window);
    return q.toString();
  }
  // With a background on, the address also holds the date and map position, so a
  // link opens on the same spot. Kept out of selectionQuery(), which also feeds
  // sign-in and the download history.
  let startAt = null; // [lat, lng, zoom] from the address, used once on load
  function viewQuery() {
    const bg = background();
    if (!map || bg.id === "none") return "";
    const c = map.getCenter(), q = new URLSearchParams({ bg: bg.id });
    if (bg.byDate && viewer.day) q.set("date", viewer.day);
    return `&${q}&at=${c.lat.toFixed(5)},${c.lng.toFixed(5)},${+map.getZoom().toFixed(2)}`;
  }
  function writeUrl() { try { history.replaceState(null, "", "?" + selectionQuery() + viewQuery()); } catch { /* Local file URLs may restrict history updates. */ } }

  // ---------- Derived values ----------
  const isComplete = () => sel.counties.size && sel.years.size && sel.window;
  function estBytes() {
    // One percentage file per county per year (not one per cutoff). The 80%
    // sample size stands in for "the" file size until real per-year sizes exist.
    let b = README_BYTES;
    sel.counties.forEach(f => { b += byFips.get(f).size["80"] * Math.max(1, sel.years.size); });
    return b;
  }
  function regionWords() {
    const list = [...sel.counties].map(f => byFips.get(f));
    if (!list.length) return "";
    const states = [...new Set(list.map(c => c.state))];
    const whole = states.filter(st => list.filter(c => c.state === st).length === coveredIn(st).length);
    if (whole.length === states.length && list.length > 3)
      return whole.map(st => `All ${coveredIn(st).length} covered counties in ${STATE_NAMES[st]}`).join(" + ");
    if (list.length === 1) return `${list[0].name} County, ${list[0].state}`;
    if (list.length <= 3) {
      const names = list.map(c => c.name);
      const joined = names.length === 2 ? names.join(" and ") : names.slice(0, -1).join(", ") + " and " + names.at(-1);
      return `${joined} counties, ${states.join(" & ")}`;
    }
    return `${list.length} counties in ${states.join(" & ")}`;
  }
  function windowPhrase(id) {
    const w = HUB.windows.find(x => x.id === id);
    if (!w) return "";
    if (!w.varies) return `${w.label} window (${w.from} – ${w.to})`;
    return `${w.label} window (varies by county)`;
  }
  function selectedList() {
    return [...sel.counties].map(f => byFips.get(f)).sort((a, b) => a.state.localeCompare(b.state) || a.name.localeCompare(b.name));
  }

  // ---------- Map ----------
  // Past PICK_ZOOM the view is inside a county. There the map is for looking, so
  // counties stop reacting and a stray click cannot drop the one being checked.
  const PICK_ZOOM = 11;
  let map = null, fullBounds;
  let layer = { setStyle() {}, eachLayer() {} };
  const layerByFips = new Map();
  // The plain canvas until a county is picked, then the choice in the toolbar.
  const background = () => HUB.backgrounds.find(b => sel.counties.size && b.id === viewer.bg) || HUB.backgrounds[0];
  // What is on the map right now. It trails background() while a picture loads.
  let shown = HUB.backgrounds[0];
  const styleFor = p => {
    const on = sel.counties.has(p.fips);
    // Every selected county gets the same outline and light fill, so several
    // previews can sit side by side; the one in the toolbar is outlined heavier.
    const weight = !on ? 0.9 : sel.counties.size > 1 && p.fips === currentViewerFips() ? 3.5 : 2;
    // Over a picture, lines only. A tint on the other counties reads as "this part is not shown".
    if (shown.id !== "none") return { color: shown.dark ? "#fff" : "#13294b", weight, opacity: on ? 1 : 0.5, fillOpacity: 0 };
    if (!p.years.length) return { color: "#cfd5de", weight: 0.8, opacity: 1, fillColor: "url(#hatch)", fillOpacity: 1 };
    if (on) return { color: "#13294b", weight, opacity: 1, fillColor: "#13294b", fillOpacity: hasPreview(p.fips) ? 0.06 : 0.14 };
    return { color: "#7eb6e8", weight, opacity: 1, fillColor: "#cfe2f7", fillOpacity: 1 };
  };
  function styleCounties() {
    layer.setStyle(f => styleFor(f.properties));
    // Over a picture the county being checked ignores the mouse: no label in the
    // way, and a click or double click cannot drop it.
    layerByFips.forEach((l, fips) => l.getElement()?.classList.toggle("is-still", shown.id !== "none" && sel.counties.has(fips)));
  }
  if (window.L) {
  // Counties are drawn one view-width past every edge, so zooming out does not show a cut-off map.
  map = L.map("map", { zoomControl: false, attributionControl: false, zoomSnap: 0.25, minZoom: 5, maxZoom: 16, renderer: L.svg({ padding: 1 }) });
  const zoomBy = smoothZoom(map);
  L.control.attribution({ prefix: false }).addTo(map); // credits the background in use
  layer = L.geoJSON(COUNTIES, {
    style: f => styleFor(f.properties),
    onEachFeature: (f, lyr) => {
      const p = f.properties;
      layerByFips.set(p.fips, lyr);
      const status = p.years.length ? "2025 available" : "Not yet available";
      lyr.bindTooltip(`<strong>${p.name} County, ${p.state}</strong><span>${status}</span>`, { className: "county-tip", sticky: true, direction: "top", offset: [0, -8] });
      lyr.on("mouseover", () => { if (p.years.length) lyr.setStyle({ color: "#ff5f05", weight: 2.5, opacity: 1 }); lyr.bringToFront(); });
      lyr.on("mouseout", () => lyr.setStyle(styleFor(p)));
      let removal;
      lyr.on("click", e => {
        if (e.originalEvent.detail > 1) return; // second half of a double click, which zooms
        if (!p.years.length) { toast(`${p.name} County, ${p.state} is not published yet.`); return; }
        document.getElementById("map-hint").hidden = true;
        // Removing waits a moment, in case this is the first half of a double click.
        if (sel.counties.has(p.fips)) removal = setTimeout(() => { if (sel.counties.has(p.fips)) toggleCounty(p.fips); }, 300);
        else toggleCounty(p.fips);
      });
      lyr.on("dblclick", () => clearTimeout(removal));
    }
  }).addTo(map);
  fullBounds = layer.getBounds();
  map.fitBounds(fullBounds, { padding: [30, 30] });

  // Hatch pattern for unavailable counties (injected into Leaflet's SVG).
  const svg = map.getPanes().overlayPane.querySelector("svg");
  svg.insertAdjacentHTML("afterbegin", `<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <rect width="6" height="6" fill="#f3f4f6"/><rect width="3" height="6" fill="#e6e9ee"/></pattern></defs>`);
  // Leaflet writes fillColor straight into the fill attribute, so re-apply once the pattern exists.
  styleCounties();

  // State labels
  [["NORTH DAKOTA", [47.45, -100.4]], ["SOUTH DAKOTA", [44.4, -100.3]]].forEach(([t, ll]) =>
    L.marker(ll, { interactive: false, icon: L.divIcon({ className: "", html: `<div class="state-label" style="transform:translate(-50%,-50%)">${t}</div>` }) }).addTo(map));

  map.on("zoomend", () => {
    const el = map.getContainer(), inside = map.getZoom() > PICK_ZOOM;
    if (inside === el.classList.contains("is-inside")) return;
    el.classList.toggle("is-inside", inside);
    layer.eachLayer(l => l.closeTooltip()); styleCounties();
  });

  document.getElementById("zoom-in").onclick = () => zoomBy(1);
  document.getElementById("zoom-out").onclick = () => zoomBy(-1);
  document.getElementById("zoom-fit").onclick = () => {
    const f = currentViewerFips();
    f ? focusCounty(f) : map.fitBounds(fullBounds, { padding: [30, 30] });
  };
  } else {
    document.getElementById("map").removeAttribute("role");
    document.getElementById("map").innerHTML = '<div class="map-error" role="status"><h2>Map unavailable</h2><p>You can still select counties using the search panel. Reload the page to retry the map.</p></div>';
    document.querySelectorAll(".map-tools, .map-legend, .map-hint, .viewer-bar").forEach(el => el.hidden = true);
  }

  // ---------- Results viewer (D13) ----------
  // Lightweight previews: one downsampled PNG per county × year × view
  // threshold, listed in assets/previews/manifest.js and built by
  // tools/build_previews.py. A county-year missing from the manifest shows an
  // honest "not available yet" status instead of a fabricated preview.
  const previews = window.PREVIEWS?.items || {};
  function previewFor(fips, year) {
    const p = previews[`${fips}_${year}`];
    if (!p) return null;
    const b = p.bounds; // [west, south, east, north]
    return { bounds: [[b[1], b[0]], [b[3], b[2]]], res: p.preview_m, src: t => `assets/previews/${fips}_${year}_p${t}.png` };
  }
  // One overlay per selected county with a preview for the chosen year and
  // threshold, keyed `${fips}_${year}_${threshold}`.
  const overlays = new Map(), failed = new Set();
  let selKey = "";
  function hasPreview(fips) { return !!(map && previewFor(fips, viewer.year)); }
  const viewerBar = document.getElementById("viewer-bar");
  const imageStatus = document.getElementById("map-image-status");
  const legendWater = document.getElementById("legend-water");
  const viewer = { idx: 0, year: null, threshold: 80, want: null, bg: "none", day: null, water: true, opacity: 0.65 };
  function currentViewerFips() { const l = selectedList(); return l[viewer.idx]?.fips; }

  // D13: when the selection changes the map fits all selected counties; the
  // ‹ › stepper and the minimap zoom to one. Padding keeps neighbours in view,
  // clears the toolbar (taller when it wraps) and the minimap on the right.
  let viewedFips = null;
  const legendCard = document.querySelector(".map-legend");
  function fitTo(bounds, pad) {
    const over = getComputedStyle(viewerBar).position === "absolute"; // on phones it sits above the map
    const top = (over ? viewerBar.offsetHeight : 0) + 32, right = miniCard.offsetWidth ? miniCard.offsetWidth + 32 : 24;
    const area = bounds.pad(over ? pad : pad / 3);
    const ways = [{ paddingTopLeft: [24, top], paddingBottomRight: [right, 24] }];
    // While checking, the legend must not hide part of the county: fit beside it or
    // above it, whichever leaves the county larger.
    if (over && background().id !== "none") ways.splice(0, 1,
      { paddingTopLeft: [legendCard.offsetWidth + 32, top], paddingBottomRight: [right, 24] },
      { paddingTopLeft: [24, top], paddingBottomRight: [right, legendCard.offsetHeight + 32] });
    const zoomFor = w => map.getBoundsZoom(area, false, L.point(w.paddingTopLeft).add(w.paddingBottomRight));
    map.fitBounds(area, { ...ways.reduce((a, b) => zoomFor(b) > zoomFor(a) ? b : a), maxZoom: 11 });
  }
  // While checking against a picture the county fills the map; otherwise its neighbours stay in view.
  const roomAround = () => background().id === "none" ? 0.6 : 0.05;
  function focusCounty(fips) { const lyr = layerByFips.get(fips); if (lyr) fitTo(lyr.getBounds(), roomAround()); }
  function fitSelection() {
    const b = L.latLngBounds([]);
    sel.counties.forEach(f => { const l = layerByFips.get(f); if (l) b.extend(l.getBounds()); });
    if (b.isValid()) fitTo(b, sel.counties.size === 1 ? roomAround() : 0.25);
  }

  // Corner minimap (sketch, part 3): the selected counties plus a ring of
  // neighbours (the whole region would make each county ~10 px — too small to
  // click). Click a selected county to zoom to it, an available one to add it. Keyboard users have the
  // search box and the ‹ › stepper, so the minimap stays out of the a11y tree.
  const miniCard = document.getElementById("map-mini");
  let mini = null, miniLayer = null, miniFrame = null;
  const miniStyle = p => {
    if (p.fips === viewedFips) return { color: "#ff5f05", weight: 1.5, fillColor: "#ff5f05", fillOpacity: 1 };
    if (sel.counties.has(p.fips)) return { color: "#fff", weight: 0.6, fillColor: "#13294b", fillOpacity: 1 };
    return p.years.length ? { color: "#9cc4ea", weight: 0.5, fillColor: "#dbeaf8", fillOpacity: 1 }
                          : { color: "#d5dae2", weight: 0.5, fillColor: "#f1f3f6", fillOpacity: 1 };
  };
  function frameMini() {
    const main = map.getBounds(), small = mini.getBounds();
    const fits = main.getEast() - main.getWest() < small.getEast() - small.getWest() && main.getNorth() - main.getSouth() < small.getNorth() - small.getSouth();
    miniFrame.setBounds(main);
    miniFrame.setStyle({ opacity: fits ? 1 : 0 }); // larger than the minimap, only a stray line of it would show
  }
  function renderMini(show) {
    miniCard.hidden = !show || !map;
    if (!miniCard.offsetWidth) return; // also on phones, where the stylesheet leaves it out
    if (!mini) {
      mini = L.map("mini-map", { zoomControl: false, attributionControl: false, dragging: false, touchZoom: false,
        scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false, keyboard: false, zoomSnap: 0.1 });
      mini.fitBounds(fullBounds, { padding: [4, 4] }); // Leaflet needs a view before vector layers are added
      miniLayer = L.geoJSON(COUNTIES, {
        style: f => miniStyle(f.properties),
        onEachFeature: (f, lyr) => {
          const p = f.properties;
          if (!p.years.length) return;
          lyr.bindTooltip(`${p.name}, ${p.state}`, { className: "county-tip", direction: "top", offset: [0, -4] });
          lyr.on("click", () => {
            if (sel.counties.has(p.fips)) { viewer.idx = selectedList().findIndex(c => c.fips === p.fips); renderViewer(); }
            else toggleCounty(p.fips);
          });
        }
      }).addTo(mini);
      miniFrame = L.rectangle(map.getBounds(), { color: "#ff5f05", weight: 1.5, fill: false, interactive: false, dashArray: "3 3" }).addTo(mini);
      map.on("move", () => { if (miniCard.offsetWidth) frameMini(); });
    }
    mini.invalidateSize();
    const b = L.latLngBounds([]);
    sel.counties.forEach(f => { const l = layerByFips.get(f); if (l) b.extend(l.getBounds()); });
    mini.fitBounds(b.pad(0.8), { padding: [4, 4] });
    miniLayer.setStyle(f => miniStyle(f.properties));
    frameMini();
  }

  function renderViewer() {
    const list = selectedList();
    viewerBar.hidden = list.length === 0;
    if (!list.length) {
      overlays.forEach(o => map.removeLayer(o)); overlays.clear();
      imageStatus.hidden = true; legendWater.hidden = true; renderMini(false); renderBackground();
      if (selKey && map) map.fitBounds(fullBounds, { padding: [30, 30] });
      viewedFips = null; selKey = "";
      return;
    }
    // A county just added (search, map or minimap) becomes the one in the toolbar.
    if (viewer.want) { const i = list.findIndex(c => c.fips === viewer.want); if (i >= 0) viewer.idx = i; viewer.want = null; }
    viewer.idx = Math.min(viewer.idx, list.length - 1);
    if (!sel.years.has(viewer.year)) viewer.year = [...sel.years].sort().pop() || 2025;
    const c = list[viewer.idx];
    const moved = c.fips !== viewedFips, sig = list.map(x => x.fips).join();
    viewedFips = c.fips;
    renderMini(true);
    if (map && sig !== selKey) {
      selKey = sig;
      if (startAt) map.setView(startAt.slice(0, 2), startAt[2], { animate: false });
      else if (background().id === "none") fitSelection();
      else focusCounty(c.fips); // checking goes county by county
      startAt = null;
    }
    else if (map && moved) focusCounty(c.fips);

    document.getElementById("viewer-county").textContent = `${c.name} County, ${c.state}`;
    document.getElementById("viewer-county-n").textContent = list.length > 1 ? `(${viewer.idx + 1} of ${list.length})` : "";
    document.getElementById("county-prev").disabled = list.length < 2;
    document.getElementById("county-next").disabled = list.length < 2;

    const yearSel = document.getElementById("viewer-year");
    const years = sel.years.size ? [...sel.years].sort((a, b) => b - a) : [2025];
    yearSel.innerHTML = years.map(y => `<option value="${y}" ${y === viewer.year ? "selected" : ""}>${y}</option>`).join("");

    document.querySelectorAll("#viewer-threshold button").forEach(b => b.setAttribute("aria-pressed", +b.dataset.p === viewer.threshold));

    // Overlays: add what the selection needs, drop what it no longer does.
    const want = new Map();
    if (map) list.forEach(x => { const pv = previewFor(x.fips, viewer.year); if (pv) want.set(`${x.fips}_${viewer.year}_${viewer.threshold}`, pv); });
    const replaced = new Map(); // county -> the layer that stays until its new one has loaded, so water does not blink
    overlays.forEach((o, k) => {
      if (want.has(k)) return;
      const fips = k.split("_")[0];
      overlays.delete(k);
      if ([...want.keys()].some(w => w.startsWith(fips) && !overlays.has(w))) replaced.set(fips, o); else map.removeLayer(o);
    });
    want.forEach((pv, k) => {
      if (overlays.has(k)) return;
      const o = L.imageOverlay(pv.src(viewer.threshold), pv.bounds, { interactive: false, className: "water-layer" });
      const old = replaced.get(k.split("_")[0]);
      if (old) o.once("load error", () => map.removeLayer(old));
      o.on("error", () => { failed.add(k); renderStatus(); });
      overlays.set(k, o.addTo(map));
    });
    legendWater.hidden = want.size === 0;
    if (want.size) {
      document.getElementById("legend-t").textContent = viewer.threshold;
      document.getElementById("legend-res").textContent = [...want.values()][0].res;
    }
    renderBackground();
    renderStatus();
    styleCounties();
  }
  // Names the selected counties that have no preview for the year shown, and
  // says when a background could not be shown.
  function renderStatus() {
    const list = selectedList();
    const missing = map ? list.filter(c => !previewFor(c.fips, viewer.year)) : [];
    let text = "";
    if ([...overlays.keys()].some(k => failed.has(k))) text = "A preview image failed to load. Your selection is preserved.";
    else if (missing.length) {
      const who = missing.length > 3 ? `${missing.length} of the selected counties`
        : missing.length === 1 ? `${missing[0].name} County` : missing.map(c => c.name).join(", ") + " counties";
      text = `Preview not available yet for ${who}, ${viewer.year}. Your download will still include the full data.`;
    }
    text = [text, bgProblem].filter(Boolean).join(" ");
    imageStatus.hidden = !text;
    if (imageStatus.textContent !== text) imageStatus.textContent = text; // announce changes only
  }

  // ---------- Background maps ----------
  // Real imagery under the water layer, so the layer can be checked against it.
  // The choices are HUB.backgrounds; satellite dates come from js/imagery.js.
  const mapWrap = document.querySelector(".dl-map-wrap");
  const bgButtons = document.getElementById("viewer-bg");
  const daySelect = document.getElementById("viewer-day");
  const waterOn = document.getElementById("water-on"), waterRange = document.getElementById("water-opacity");
  const notes = [document.getElementById("legend-bg"), document.getElementById("viewer-note")]; // in the legend, or on phones in the toolbar
  bgButtons.innerHTML = HUB.backgrounds.map(b => `<button type="button" data-bg="${b.id}">${b.label}</button>`).join("");
  waterRange.value = viewer.opacity * 100;

  const daysAt = new Map(); // `${fips}_${year}` -> days with a usable satellite photo
  const photoOf = new Map(); // day -> tile address, so going back to a date is immediate
  let bgKey = "none", bgProblem = ""; // what was last asked for, and why it is not there
  let layers = [], leaving = [], drawnKey = "none"; // the tile layers in use, and the ones they replace
  const placeKey = () => `${currentViewerFips()}_${viewer.year}`;
  const wantedKey = bg => bg.byDate ? `${bg.id} ${placeKey()} ${viewer.day}` : bg.id;
  const setBusy = on => mapWrap.classList.toggle("is-loading", on);
  const setWater = () => overlays.forEach(o => o.setOpacity(shown.id === "none" ? 1 : viewer.water ? viewer.opacity : 0));

  // A rough picture that is already there when the view moves: coarse tiles, plus one
  // row beyond each edge. A handful of them covers any zoom step, so zooming out or
  // dragging does not uncover an empty border.
  const RoughTiles = window.L && L.TileLayer.extend({
    _getTiledPixelBounds(center) {
      const view = L.TileLayer.prototype._getTiledPixelBounds.call(this, center), row = this.getTileSize();
      return L.bounds(view.min.subtract(row), view.max.add(row));
    }
  });

  // Makes county lines, water and legend match the background now on the map.
  function show(bg) {
    const plain = bg.id === "none";
    shown = bg;
    mapWrap.classList.toggle("bg-on", !plain); mapWrap.classList.toggle("bg-dark", !!bg.dark);
    notes.forEach(el => { el.hidden = plain; el.textContent = bg.note || ""; });
    setWater(); styleCounties();
  }
  // A background is drawn from rough to sharp. The old one stays until the rough picture
  // of the new one is complete, so changing map or date never flashes an empty canvas.
  function drawBackground(bg, url, wideUrl) {
    const key = url ? `${bg.id} ${url}` : "none";
    if (key === drawnKey) return;
    drawnKey = key;
    leaving.push(...layers.splice(0));
    const swap = next => { leaving.splice(0).forEach(l => map.removeLayer(l)); show(next); };
    if (!url) { setBusy(false); swap(HUB.backgrounds[0]); return; }

    // `first - 0.5` matches how Leaflet rounds zoom levels. With a whole number it drops
    // the tiles whenever the map rests between two levels.
    const options = ([first, last], more) => ({ minZoom: first - 0.5, minNativeZoom: first, maxNativeZoom: last, maxZoom: map.getMaxZoom(), ...more });
    const coarser = bg.text ? 1 : 3; // levels; a photo can be very rough, but blown-up lettering is worse than a gap
    const rough = new RoughTiles(wideUrl || url, options(bg.wide.map(z => z + coarser), { minZoom: 0, tileSize: 256 * 2 ** coarser, zoomOffset: -coarser, className: wideUrl ? "tiles-rough tiles-wide" : "tiles-rough" }));
    const sharp = L.tileLayer(url, options(bg.zooms, { attribution: bg.credit.replace("{year}", viewer.year), bounds: bg.north && [[-85, -180], [bg.north, 180]] }));
    // The satellite's sharp photo is a strip. Around it, and zoomed far out, the wide photo shows at its own full detail.
    layers = wideUrl ? [rough, L.tileLayer(wideUrl, options(bg.wide, { className: "tiles-wide" })), sharp] : [rough, sharp];

    const current = () => layers.includes(sharp);
    layers.forEach(l => l.on("loading load", () => { if (current()) setBusy(layers.some(x => x.isLoading())); }));
    // "load" means downloaded; Leaflet then takes 200 ms to fade tiles in.
    rough.once("load", () => setTimeout(() => { if (current()) swap(bg); }, 250));
    let drawn = 0;
    sharp.on("tileload", () => { drawn += 1; });
    sharp.on("load", () => {
      if (!current()) return;
      bgProblem = drawn ? "" : bg.byDate ? "No sharp satellite photo came up here. Click “Satellite” again to retry, or pick another date."
        : `The ${bg.label.toLowerCase()} background did not load. Click it again to retry, or pick another.`;
      if (!drawn) { drawnKey = ""; photoOf.delete(viewer.day); }
      renderStatus();
    });
    // The service has blank paper north of the border: cut it off, the rough picture shows instead.
    if (bg.north) sharp.on("tileloadstart", ({ tile, coords }) => {
      const blank = map.project([bg.north, 0], coords.z).y / sharp.getTileSize().y - coords.y;
      if (blank > 0) tile.style.clipPath = `inset(${blank * 100}% 0 0)`;
    });
    layers.forEach(l => l.addTo(map));
  }

  // Finding a photo takes a second or two. If the reviewer has moved on to another
  // county, date or background by then, the late answer is dropped.
  const satellite = createLatestTask(({ phase, value }) => {
    setBusy(phase === "busy");
    if (phase === "busy" && !daysAt.has(placeKey())) { daySelect.innerHTML = "<option>Loading…</option>"; daySelect.disabled = true; }
    if (phase === "error") {
      if (!daysAt.has(placeKey())) daySelect.innerHTML = "<option>—</option>";
      drawBackground();
      bgProblem = "Satellite photos could not be loaded. Click “Satellite” again to retry, or pick another background.";
      renderStatus();
    }
    if (phase !== "ready") return;
    const bg = background(), days = daysAt.get(placeKey());
    viewer.day = value.day; bgKey = wantedKey(bg);
    daySelect.disabled = !days.length;
    daySelect.innerHTML = days.map(d => `<option value="${d.day}" ${d.day === value.day ? "selected" : ""}>${HUB.formatDate(d.day).split(",")[0]} · ${d.cloud}% cloud</option>`).join("") || "<option>None</option>";
    drawBackground(bg, value.url, value.day && Imagery.wideTiles(value.day));
    if (!days.length) bgProblem = `No satellite photo of this county is clear enough in the ${viewer.year} planting window.`;
    renderStatus(); writeUrl();
  });
  function renderBackground() {
    const bg = background();
    bgButtons.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", b.dataset.bg === bg.id));
    document.getElementById("viewer-day-group").hidden = !bg.byDate;
    document.getElementById("viewer-water-group").hidden = bg.id === "none";
    setWater();
    if (!map || bgKey === wantedKey(bg)) return;
    bgKey = wantedKey(bg); bgProblem = "";
    satellite.cancel();
    if (!bg.byDate) { drawBackground(bg, bg.url); return; }
    const place = placeKey(), county = layerByFips.get(currentViewerFips()).feature.geometry;
    const [from, to] = HUB.windows.find(w => w.id === "default").iso.map(d => `${viewer.year}-${d}`);
    satellite.run(async signal => {
      if (!daysAt.has(place)) daysAt.set(place, await Imagery.findDays(county, from, to, signal));
      const days = daysAt.get(place);
      const day = days.some(d => d.day === viewer.day) ? viewer.day : Imagery.bestDay(days, from, to);
      if (day && !photoOf.has(day)) photoOf.set(day, await Imagery.dayTiles(day, signal));
      return { day, url: photoOf.get(day) };
    });
  }
  bgButtons.addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    if (bgProblem) bgKey = ""; // clicking again retries
    viewer.bg = b.dataset.bg; renderViewer(); writeUrl();
  });
  daySelect.onchange = () => { viewer.day = daySelect.value; renderBackground(); };
  waterOn.onchange = () => { viewer.water = waterOn.checked; renderBackground(); };
  waterRange.oninput = () => { viewer.opacity = waterRange.value / 100; viewer.water = waterOn.checked = true; renderBackground(); };

  document.getElementById("county-prev").onclick = () => { viewer.idx = (viewer.idx - 1 + selectedList().length) % selectedList().length; renderViewer(); };
  document.getElementById("county-next").onclick = () => { viewer.idx = (viewer.idx + 1) % selectedList().length; renderViewer(); };
  document.getElementById("viewer-year").onchange = e => { viewer.year = +e.target.value; renderViewer(); };
  document.getElementById("viewer-threshold").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    viewer.threshold = +b.dataset.p; renderViewer();
  });

  // ---------- Combobox (DL-02) ----------
  const input = document.getElementById("county-search");
  const list = document.getElementById("county-list");
  const combo = document.getElementById("combo");
  let options = [], active = -1;

  // H15: rank "starts with" above "contains"; ND counties always listed before SD.
  function buildOptions(q) {
    q = q.trim().toLowerCase();
    const out = [];
    ["ND", "SD"].forEach(st => {
      const stateMatch = STATE_NAMES[st].toLowerCase().startsWith(q) || st.toLowerCase() === q;
      const scored = features.map(f => f.properties).filter(c => c.state === st).map(c => {
        const name = c.name.toLowerCase();
        let rank = -1;
        if (!q || stateMatch) rank = name.startsWith(q) ? 3 : 2;
        else if (name.startsWith(q)) rank = 3;
        else if (name.includes(q)) rank = 1;
        return { c, rank };
      }).filter(x => x.rank >= 0);
      if (!scored.length) return;
      scored.sort((a, b) => b.rank - a.rank || a.c.name.localeCompare(b.c.name));
      out.push({ group: STATE_NAMES[st] });
      scored.forEach(({ c }) => out.push({ fips: c.fips, label: `${c.name} County, ${c.state}`, disabled: !c.years.length }));
    });
    return out;
  }
  function renderList() {
    options = buildOptions(input.value);
    let i = 0;
    list.innerHTML = options.map(o => {
      if (o.group) return `<li class="group" role="presentation">${o.group}</li>`;
      const id = `opt-${i}`; o.idx = i++;
      const on = sel.counties.has(o.fips);
      const right = o.disabled ? '<span class="badge badge-muted">Not yet</span>' : (on ? '<span class="tick">✓</span>' : "");
      return `<li id="${id}" role="option" aria-selected="${on}" ${o.disabled ? 'aria-disabled="true"' : ""} data-i="${o.idx}">${o.label}${right}</li>`;
    }).join("") || `<li role="presentation" class="combo-empty">No matching county. Try a county name, ND or SD.</li>`;
    options = options.filter(o => !o.group);
    highlight(Math.min(active, options.length - 1));
  }
  function highlight(i) {
    active = i;
    list.querySelectorAll("[role=option]").forEach(li => li.classList.toggle("is-active", +li.dataset.i === i));
    const el = list.querySelector(`[data-i="${i}"]`);
    if (el) { el.scrollIntoView({ block: "nearest" }); input.setAttribute("aria-activedescendant", el.id); }
    else input.removeAttribute("aria-activedescendant");
  }
  function choose(o) {
    if (!o || o.disabled) return;
    toggleCounty(o.fips);
    renderList();
  }
  const openList = () => { combo.classList.add("open"); input.setAttribute("aria-expanded", "true"); renderList(); };
  const closeList = () => { combo.classList.remove("open"); input.setAttribute("aria-expanded", "false"); input.removeAttribute("aria-activedescendant"); active = -1; };
  combo.addEventListener("focusout", e => { if (!combo.contains(e.relatedTarget)) closeList(); });
  input.addEventListener("focus", openList);
  // The list can close while the input keeps focus (Esc, or a click that
  // re-rendered the list), so focus alone never fires again — reopen on click.
  input.addEventListener("click", () => { if (!combo.classList.contains("open")) openList(); });
  input.addEventListener("input", () => { active = 0; openList(); });
  input.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (!combo.classList.contains("open")) openList(); highlight(Math.min(active + 1, options.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (!combo.classList.contains("open")) openList(); highlight(Math.max(active - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); choose(options[active]); }
    else if (e.key === "Escape" || e.key === "Tab") { closeList(); }
  });
  list.addEventListener("pointerdown", e => {
    const li = e.target.closest("[role=option]"); if (!li) return;
    e.preventDefault(); choose(options[+li.dataset.i]);
  });
  // A click on an option re-renders the list, so its target may already be
  // detached — that is still a click inside the combo, not outside it.
  document.addEventListener("click", e => { if (e.target.isConnected && !combo.contains(e.target)) closeList(); });

  // ---------- Selection changes ----------
  function toggleCounty(f) {
    if (sel.counties.has(f)) sel.counties.delete(f); else { sel.counties.add(f); viewer.want = f; }
    onRegionChange();
  }
  function toggleState(st) {
    const all = coveredIn(st), allOn = all.every(c => sel.counties.has(c.fips));
    all.forEach(c => allOn ? sel.counties.delete(c.fips) : sel.counties.add(c.fips));
    onRegionChange();
  }
  function onRegionChange() {
    // One real published year today — pre-check it the first time a county is
    // picked, the way a single-option year used to auto-select (H17 keeps the
    // full 2022–2026 grid visible, but there is still only one real choice).
    if (sel.counties.size && sel.years.size === 0) sel.years.add(2025);
    if (sel.years.size && !sel.window) sel.window = "default";
    resetJob(); render();
  }
  document.querySelectorAll("[data-state]").forEach(b => b.addEventListener("click", () => toggleState(b.dataset.state)));
  document.getElementById("clear-counties").onclick = () => { sel.counties.clear(); viewer.idx = 0; onRegionChange(); };

  // ---------- Render ----------
  let showAllChips = false;
  function render() {
    const focused = document.activeElement;
    const removedId = focused?.dataset.rm;
    const wasMore = focused?.id === "more-chips";

    // Step 1: counties
    const n = sel.counties.size;
    document.querySelectorAll("[data-state]").forEach(b => b.setAttribute("aria-pressed", coveredIn(b.dataset.state).every(c => sel.counties.has(c.fips))));
    document.getElementById("selected-panel").hidden = n === 0;
    document.getElementById("selected-count").textContent = n === 1 ? "1 selected" : `${n} selected`;
    const chips = selectedList();
    const shown = showAllChips ? chips : chips.slice(0, 8);
    document.getElementById("chips").innerHTML = shown.map(c => `<span class="chip"><span class="chip-t" title="${c.name} County, ${c.state}">${c.name}, ${c.state}</span><button aria-label="Remove ${c.name} County" data-rm="${c.fips}">×</button></span>`).join("")
      + (chips.length > 8 ? `<button type="button" class="chips-more" id="more-chips">${showAllChips ? "Show less" : `+${chips.length - 8} more`}</button>` : "");
    document.querySelectorAll("[data-rm]").forEach(b => b.onclick = () => toggleCounty(b.dataset.rm));
    const more = document.getElementById("more-chips"); if (more) more.onclick = () => { showAllChips = !showAllChips; render(); };
    if (removedId) (document.querySelector(`[data-rm="${removedId}"]`) || document.querySelector("[data-rm]") || input).focus();
    if (wasMore) (more || input).focus();
    stepState("step-region", n > 0, false);

    // Step 2: years (multi-select checkboxes)
    const yearHost = document.getElementById("years");
    if (!yearHost.children.length) {
      yearHost.innerHTML = HUB.years.map(({ y, status }) => `
        <label class="year-opt ${status !== "available" ? "is-disabled" : ""}">
          <input type="checkbox" value="${y}" ${status !== "available" ? "disabled" : ""}>
          <span class="year-opt-y">${y}</span>
          <span class="year-opt-s">${status === "available" ? "Available" : "In progress"}</span>
        </label>`).join("");
      yearHost.querySelectorAll("input").forEach(cb => cb.onchange = () => {
        const y = +cb.value;
        cb.checked ? sel.years.add(y) : sel.years.delete(y);
        resetJob(); render();
      });
    }
    yearHost.querySelectorAll("input").forEach(cb => { cb.checked = sel.years.has(+cb.value); cb.disabled = !n || cb.disabled; });
    stepState("step-year", sel.years.size > 0, !n);

    // Step 3: planting window
    const winHost = document.getElementById("windows");
    if (!winHost.children.length) {
      winHost.innerHTML = HUB.windows.map(w => `
        <label class="window-opt">
          <input type="radio" name="window" value="${w.id}">
          <span class="window-opt-body">
            <span class="window-opt-t">${w.label}${w.id === "default" ? ` <span class="badge">${w.from} – ${w.to}</span>` : ""}</span>
            <span class="window-opt-d" id="win-hint-${w.id}"></span>
          </span>
        </label>`).join("");
      winHost.querySelectorAll("input").forEach(r => r.onchange = () => { sel.window = r.value; resetJob(); render(); });
    }
    winHost.querySelectorAll("input").forEach(r => { r.checked = sel.window === r.value; r.disabled = !sel.years.size; });
    const states = [...new Set(chips.map(c => c.state))];
    HUB.windows.forEach(w => {
      const hint = document.getElementById(`win-hint-${w.id}`);
      if (!w.varies) { hint.textContent = "Same dates for every county."; return; }
      hint.textContent = states.length
        ? states.map(st => `${st}: ${w.example[st]} (example)`).join(" · ") + " — exact dates by county in the README"
        : "Dates vary by county — shown once counties are selected";
    });
    stepState("step-window", !!sel.window, !sel.years.size);

    // Summary
    const st = document.getElementById("summary-text");
    if (!n) { st.textContent = "Pick at least one county to begin."; st.classList.add("empty"); }
    else {
      st.classList.remove("empty");
      const yearsTxt = sel.years.size ? [...sel.years].sort().join(", ") : "choose a year";
      st.textContent = [regionWords(), yearsTxt, sel.window ? windowPhrase(sel.window) : (sel.years.size ? "choose a planting window" : null), n ? HUB.formatBytes(estBytes()) : null].filter(Boolean).join(" · ");
    }
    document.getElementById("s-count").textContent = n;
    document.getElementById("s-years").textContent = sel.years.size ? [...sel.years].sort().join(", ") : "—";
    document.getElementById("s-size").textContent = n ? HUB.formatBytes(estBytes()) : "—";

    // Download button — active even when signed out (it routes to sign-in, D7).
    const btn = document.getElementById("dl-btn");
    const note = document.getElementById("route-note");
    const ready = isComplete();
    btn.disabled = jobRunning || (ready ? false : true);
    if (!session && ready) btn.disabled = false;
    btn.textContent = jobRunning ? "Building your package…" : !session ? "Sign in to download" : "Download ZIP";
    if (ready) {
      const big = estBytes() > 500 * 1024 * 1024;
      note.hidden = false;
      note.textContent = big
        ? "Large package: built on the server, usually within a few minutes. It stays in My downloads for 7 days."
        : "One ZIP with a GeoTIFF per county and year, plus README and manifest. Usually ready in under a minute.";
    } else note.hidden = true;

    renderViewer();
    writeUrl();
  }
  const STEP_NUM = { "step-region": 1, "step-year": 2, "step-window": 3 };
  function stepState(id, done, locked) {
    const el = document.getElementById(id);
    el.classList.toggle("done", !!done);
    el.classList.toggle("locked", !!locked);
    el.querySelector(".step-num").textContent = done ? "✓" : STEP_NUM[id];
    el.querySelectorAll("button, input, select").forEach(c => { if (locked) c.setAttribute("tabindex", "-1"); else c.removeAttribute("tabindex"); });
  }

  // Local preview lifecycle. A late result may never overwrite a new selection.
  let jobRunning = false;
  const jobEl = document.getElementById("job");
  const jobStatus = document.getElementById("job-status");
  const task = createLatestTask(state => {
    const activeControl = document.activeElement;
    const shouldMove = jobEl.contains(activeControl) || activeControl?.id === "dl-btn";
    jobRunning = state.phase === "busy";
    jobEl.setAttribute("aria-busy", jobRunning);
    const messages = { idle: "", busy: "Building your package…", ready: "Package ready.", error: "The package could not be built. Your selection is preserved; try again." };
    jobStatus.textContent = messages[state.phase];
    jobEl.innerHTML = state.phase === "idle" ? "" : `<div class="status-card">
      <strong>${state.phase === "busy" ? "Building package" : state.phase === "ready" ? "Package ready" : "Build failed"}</strong>
      ${state.phase === "busy" ? '<progress class="job-progress" aria-label="Building package"></progress><div class="job-actions"><button class="btn btn-secondary btn-sm" id="cancel-job">Cancel</button></div>' : ""}
      ${state.phase === "ready" ? '<button class="btn btn-primary btn-block" style="margin-top:10px" id="save-zip">Save README preview (.txt)</button><p class="prototype-note" style="margin:8px 0 0">Prototype build: this saves the README the ZIP will contain. The full package is produced by the server in the live hub.</p>' : ""}
      ${state.phase === "error" ? '<div class="job-actions"><button class="btn btn-primary btn-sm" id="retry-job">Try again</button></div>' : ""}
    </div>`;
    const cancel = document.getElementById("cancel-job");
    if (cancel) cancel.onclick = () => { resetJob(); render(); jobStatus.textContent = "Cancelled. Your selection is unchanged."; document.getElementById("dl-btn").focus(); };
    const retry = document.getElementById("retry-job"); if (retry) retry.onclick = startJob;
    const save = document.getElementById("save-zip");
    if (save) save.onclick = () => {
      try { saveReadme(state.value); jobStatus.textContent = "Saved README_preview.txt to your browser downloads."; }
      catch { jobStatus.textContent = "The save failed. Your package is still ready; try again."; }
    };
    if (state.phase === "ready") {
      try { recordHistory(state.value); }
      catch { jobStatus.textContent += " History could not be saved in this browser."; }
    }
    render();
    if (shouldMove && state.phase !== "idle") (save || retry || cancel)?.focus();
  });
  function resetJob() {
    const wasRunning = jobRunning;
    task.cancel();
    if (wasRunning) jobStatus.textContent = "Previous build cancelled.";
  }
  function startJob() {
    if (!isComplete() || jobRunning) return;
    const snap = { counties: [...sel.counties], years: [...sel.years].sort(), window: sel.window, words: regionWords(), bytes: estBytes(), query: selectionQuery() };
    task.run(signal => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(snap); }, 0);
      const abort = () => { clearTimeout(timer); reject(new DOMException("Cancelled", "AbortError")); };
      signal.addEventListener("abort", abort, { once: true });
    }));
  }

  function recordHistory(snap) {
    const h = JSON.parse(localStorage.getItem("wph.history") || "[]");
    if (!Array.isArray(h)) throw new Error("Invalid history");
    h.unshift({ at: new Date().toISOString(), ...snap });
    localStorage.setItem("wph.history", JSON.stringify(h.slice(0, 50)));
  }

  // Prototype only: the real ZIP is streamed by Nginx. Here we save the README it would contain.
  function saveReadme(snap) {
    const w = HUB.windows.find(x => x.id === snap.window);
    const names = [];
    snap.counties.map(f => byFips.get(f)).forEach(c => snap.years.forEach(y =>
      names.push(`  WPH_${c.state}_${c.name.replace(/\s+/g, "")}_${c.fips}_${y}_${w.code}_${HUB.version}.tif`)));
    const txt = [
      `${HUB.product} — ${HUB.version}`, `Package generated: ${new Date().toISOString().slice(0, 10)}`, "",
      "YOUR SELECTION", `  Region:   ${snap.words}`, `  Years:    ${snap.years.join(", ")}`,
      `  Window:   ${w.label}${w.varies ? " (dates vary by county — see per-county table below)" : ` (${w.from} – ${w.to})`}`, "",
      "FILES", "  README.txt       this file", "  manifest.csv     file list with SHA-256 checksums", "  TERMS.txt        Terms of Use v1.0", ...names, "",
      "RASTER", "  GeoTIFF, DEFLATE, uint8, 3 m, UTM (EPSG:32614 for Ramsey)",
      "  0–100 = percentage of usable days the pixel was labelled water · 255 = no data", "",
      "NOT A PREVENTED-PLANTING ELIGIBILITY DETERMINATION.", "",
      "Cite: Funded by USDA Risk Management Agency; produced by the University of Illinois Urbana-Champaign.",
      `Questions and data problems: ${HUB.contactEmail}`
    ].join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([txt], { type: "text/plain" }));
    a.download = "README_preview.txt"; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------- Actions ----------
  const termsModal = document.getElementById("terms-modal");
  document.getElementById("dl-btn").addEventListener("click", () => {
    if (!isComplete() || jobRunning) return;
    if (!session) { location.href = "signin.html?next=" + encodeURIComponent("download.html?" + selectionQuery()); return; }
    if (!session.termsAcceptedAt) { openModal(termsModal); return; }
    startJob();
  });
  const termsCb = document.getElementById("terms-cb"), termsOk = document.getElementById("terms-ok");
  termsCb.onchange = () => termsOk.disabled = !termsCb.checked;
  document.getElementById("terms-cancel").onclick = () => closeModal(termsModal);
  termsOk.onclick = () => {
    if (!termsCb.checked) return;
    session.termsAcceptedAt = new Date().toISOString(); session.termsVersion = HUB.termsVersion;
    try { Session.set(session); }
    catch { toast("Terms could not be saved in this browser. Please try again."); return; }
    closeModal(termsModal); startJob();
  };

  document.getElementById("share-btn").onclick = () => {
    const url = new URL(location.href); url.search = selectionQuery() + viewQuery();
    copyText(url.href, "Selection link copied.");
  };
  // Scripted access (API): marked "coming soon" and disabled (H13) — no handler needed.

  // ---------- Init ----------
  readUrl();
  if (sel.counties.size) {
    if (sel.years.size === 0) sel.years.add(2025);
    if (!sel.window) sel.window = "default";
    document.getElementById("map-hint").hidden = true;
    if (!startAt) setTimeout(() => document.getElementById("zoom-fit")?.click(), 50);
  }
  render();
  if (map) {
    map.on("moveend", () => { if (background().id !== "none") writeUrl(); });
    map.on("resize", () => renderMini(sel.counties.size > 0));
  }
})();
