/* "Satellite" background: which days have a usable photo of a county, and the
   map tiles for one day. Two public sources, no key:
   - Sentinel-2, 10 m, from Microsoft's Planetary Computer. Sharp, but each pass
     is a strip, so on many days it misses part of a county.
   - VIIRS, 375 m, from NASA GIBS. Coarse, but it covers the whole region every
     day; it fills the view around and beneath the strip.
   To change provider, change only this file. */
(function (root) {
  const API = "https://planetarycomputer.microsoft.com/api";
  const MAX_CLOUD = 60; // percent; cloudier days are left out of the list
  const MIN_COVER = 90; // percent of the county the photo must reach, or the day is left out

  async function getJSON(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
    return response.json();
  }

  /* `shape` is a GeoJSON Polygon or MultiPolygon; a hole counts as outside. */
  function contains(shape, [x, y]) {
    const polygons = shape.type === "Polygon" ? [shape.coordinates] : shape.coordinates;
    return polygons.some(rings => {
      let inside = false;
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i], [xj, yj] = ring[j];
          if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
        }
      }
      return inside;
    });
  }
  function boxOf(shape) {
    const points = shape.coordinates.flat(shape.type === "Polygon" ? 1 : 2);
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  /* Evenly spread points inside the county, to measure how much a photo reaches. */
  function pointsIn(shape, n = 20) {
    const [west, south, east, north] = boxOf(shape), points = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const p = [west + (east - west) * (i + 0.5) / n, south + (north - south) * (j + 0.5) / n];
      if (contains(shape, p)) points.push(p);
    }
    return points;
  }

  /* Several scenes touch one county on the same day: average their cloud, and add
     up how much of the county they reach together (`covers`, percent). */
  function summarizeDays(scenes, county) {
    const points = pointsIn(county), byDay = new Map();
    for (const scene of scenes) {
      const day = scene.properties.datetime.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(scene);
    }
    return [...byDay].map(([day, list]) => ({
      day,
      cloud: Math.round(list.reduce((sum, s) => sum + (s.properties["eo:cloud_cover"] || 0), 0) / list.length),
      covers: Math.round(100 * points.filter(p => list.some(s => contains(s.geometry, p))).length / points.length)
    })).filter(d => d.cloud <= MAX_CLOUD && d.covers >= MIN_COVER).sort((a, b) => a.day.localeCompare(b.day));
  }

  /* The day to open with: clear, complete and near mid-season. The last one matters
     because early-spring photos can be cloudless while the ponds are still white with ice. */
  function bestDay(days, from, to) {
    const middle = (Date.parse(from) + Date.parse(to)) / 2, DAY = 864e5;
    const score = d => d.cloud + (100 - d.covers) + Math.abs(Date.parse(d.day) - middle) / DAY / 2; // 2 days off = 1 point
    return days.length ? days.reduce((a, b) => score(b) < score(a) ? b : a).day : null;
  }

  async function findDays(county, from, to, signal) {
    const query = new URLSearchParams({
      collections: "sentinel-2-l2a", bbox: boxOf(county).map(v => v.toFixed(4)).join(","),
      datetime: `${from}T00:00:00Z/${to}T23:59:59Z`, limit: 1000,
      fields: "id,geometry,properties.datetime,properties.eo:cloud_cover,-links,-assets,-bbox"
    });
    return summarizeDays((await getJSON(`${API}/stac/v1/search?${query}`, { signal })).features, county);
  }

  /* Tile address ({z}/{x}/{y}) for every Sentinel-2 photo taken on one day. */
  async function dayTiles(day, signal) {
    const mosaic = await getJSON(`${API}/data/v1/mosaic/register`, {
      method: "POST", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collections: ["sentinel-2-l2a"], datetime: `${day}T00:00:00Z/${day}T23:59:59Z` })
    });
    const info = mosaic.links.find(l => l.rel === "tilejson").href;
    const look = new URLSearchParams({ collection: "sentinel-2-l2a", assets: "visual", asset_bidx: "visual|1,2,3", nodata: 0, format: "png" });
    return (await getJSON(`${info}?${look}`, { signal })).tiles[0];
  }

  /* Tile address of the coarse photo of the whole region on the same day. */
  const wideTiles = day => `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/${day}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`;

  const Imagery = { findDays, dayTiles, wideTiles, summarizeDays, bestDay };
  if (typeof module !== "undefined" && module.exports) module.exports = Imagery;
  else root.Imagery = Imagery;
})(globalThis);
