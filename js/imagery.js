/* "Satellite" background: which days have a usable Sentinel-2 photo of a
   county, and the map tiles for one day. Both come from Microsoft's Planetary
   Computer (public, no key). To change provider, change only this file. */
(function (root) {
  const API = "https://planetarycomputer.microsoft.com/api";
  const MAX_CLOUD = 60; // percent; cloudier days are left out of the list

  async function getJSON(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
    return response.json();
  }

  /* Several satellite scenes touch one county on the same day, so average them.
     `missing` is how much of those scenes is empty (the edge of the pass). */
  function summarizeDays(scenes) {
    const byDay = new Map();
    for (const { properties: p } of scenes) {
      const day = p.datetime.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(p);
    }
    const mean = (list, key) => list.reduce((sum, p) => sum + (p[key] || 0), 0) / list.length;
    return [...byDay].map(([day, list]) => ({
      day, cloud: Math.round(mean(list, "eo:cloud_cover")), missing: Math.round(mean(list, "s2:nodata_pixel_percentage"))
    })).filter(d => d.cloud <= MAX_CLOUD).sort((a, b) => a.day.localeCompare(b.day));
  }

  /* The day to open with: clear first, then well covered, then mid-season. */
  function bestDay(days, from, to) {
    const middle = (Date.parse(from) + Date.parse(to)) / 2;
    const score = d => d.cloud + d.missing / 2 + Math.abs(Date.parse(d.day) - middle) / 864e6; // 10 days off = 1 point
    return days.length ? days.reduce((a, b) => score(b) < score(a) ? b : a).day : null;
  }

  async function findDays([west, south, east, north], from, to, signal) {
    const query = new URLSearchParams({
      collections: "sentinel-2-l2a", bbox: [west, south, east, north].map(v => v.toFixed(4)).join(","),
      datetime: `${from}T00:00:00Z/${to}T23:59:59Z`, limit: 1000,
      fields: "id,properties.datetime,properties.eo:cloud_cover,properties.s2:nodata_pixel_percentage,-links,-assets,-geometry,-bbox"
    });
    return summarizeDays((await getJSON(`${API}/stac/v1/search?${query}`, { signal })).features);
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

  const Imagery = { findDays, dayTiles, summarizeDays, bestDay };
  if (typeof module !== "undefined" && module.exports) module.exports = Imagery;
  else root.Imagery = Imagery;
})(globalThis);
