/* Zoom that follows the hand: mouse wheel, trackpad and the + / − buttons.
   Leaflet's own version moves in steps: it plays a 250 ms animation per step and
   ignores what is scrolled or clicked meanwhile, which is jerky on a trackpad. This
   one moves the map a little on every frame, the same way Leaflet handles two
   fingers on a touch screen (map._move with `pinch`), so every layer already
   supports it. Uses Leaflet internals; checked against the bundled 1.9.4. */
(function (root) {
  const SCROLL = 0.004; // zoom levels per pixel: one notch of a mouse wheel (100 px) is 0.4 of a level
  const PINCH = 0.012;  // a trackpad pinch arrives as ctrl + wheel, in much smaller numbers
  const LINE = 33, PAGE = 400; // pixels, for browsers that count in lines or pages
  const GLIDE = 60;     // ms; how softly the map catches up with the hand, at any screen refresh rate
  const REST = 120;     // ms without scrolling before the zoom counts as finished
  const REDRAW = 0.2;   // levels after which lines are drawn anew, see redraw()

  /* How many levels one wheel event asks for. Capped, so a hard flick stays in control. */
  function levels(e) {
    const px = e.deltaY * (e.deltaMode === 1 ? LINE : e.deltaMode === 2 ? PAGE : 1);
    return Math.max(-0.5, Math.min(0.5, -px * (e.ctrlKey ? PINCH : SCROLL)));
  }

  function smoothZoom(map) {
    let goal = null, hold, last, frame, before, drawnAt; // `hold`: the place that stays where it is, under the pointer

    /* While the map moves, shapes are only scaled, so a county line would grow as
       thick as the zoom is long. */
    function redraw() {
      drawnAt = map.getZoom();
      map.eachLayer(l => { if (l instanceof L.Renderer) { l._onZoomEnd(); l._update(); } });
    }
    function stop() {
      if (goal === null) return;
      goal = null; cancelAnimationFrame(frame);
      map.fire("zoom").fire("zoomend"); // layers redraw sharp and drop what they kept for the zoom
    }
    function step(time) {
      const now = map.getZoom(), left = goal - now;
      if (left) {
        const zoom = Math.abs(left) < 0.003 ? goal : now + left * (1 - Math.exp(-Math.max(1, time - before) / GLIDE));
        const shift = hold.point.subtract(map.getSize().divideBy(2));
        map._move(map.unproject(map.project(hold.at, zoom).subtract(shift), zoom), zoom, { pinch: true, round: false });
        if (Math.abs(zoom - drawnAt) > REDRAW) redraw();
      } else if (performance.now() - last > REST) {
        stop(); map.fire("moveend");
        return;
      }
      before = time;
      frame = requestAnimationFrame(step);
    }

    /* Adds to a zoom already under way, so quick clicks and scrolls all count. */
    function zoomBy(change, point = map.getSize().divideBy(2)) {
      if (!change || map._animatingZoom) return; // a double click or FIT is still zooming
      last = performance.now();
      const from = goal ?? map.getZoom(), to = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), from + change));
      // Kept while the pointer rests: Leaflet rounds to whole pixels on every move, which would add up.
      if (goal === null || !point.equals(hold.point)) hold = { point, at: map.containerPointToLatLng(point) };
      if (goal === null) {
        if (to === from) return;
        map._stop()._moveStart(true, false);
        before = last - 16; drawnAt = from;
        frame = requestAnimationFrame(step);
      }
      goal = to;
    }

    const box = map.getContainer();
    map.scrollWheelZoom.disable();
    box.addEventListener("wheel", e => {
      e.preventDefault();
      zoomBy(levels(e), map.mouseEventToContainerPoint(e));
    }, { passive: false });
    // Safari on a Mac reports a trackpad pinch as a gesture and would enlarge the whole
    // page. Phones send gestures too, but there Leaflet already follows the fingers.
    if (!navigator.maxTouchPoints) {
      let scale = 1;
      box.addEventListener("gesturestart", e => { e.preventDefault(); scale = 1; });
      box.addEventListener("gesturechange", e => {
        e.preventDefault();
        zoomBy(Math.log2(e.scale / scale), map.mouseEventToContainerPoint(e));
        scale = e.scale;
      });
    }
    map.on("movestart", stop); // FIT, another county or a drag takes over
    return zoomBy;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { levels };
  else root.smoothZoom = smoothZoom;
})(globalThis);
