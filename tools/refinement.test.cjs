const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLatestTask } = require('../js/latest-task.js');
const Imagery = require('../js/imagery.js');
const { levels } = require('../js/wheel-zoom.js');
function pending() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

test('selection change aborts and rejects a stale completion', async () => {
  const states = [], old = pending(); let signal;
  const task = createLatestTask(state => states.push(state));
  const request = task.run(s => { signal = s; return old.promise; });
  task.cancel(); await task.run(async () => 'new county');
  old.resolve('old county'); await request;
  assert(signal.aborted);
  assert.deepEqual(states.at(-1), { phase: 'ready', value: 'new county' });
  assert.equal(states.filter(s => s.phase === 'ready').length, 1);
});
test('failure preserves the ability to retry', async () => {
  const states = [], task = createLatestTask(state => states.push(state));
  await task.run(async () => { throw new Error('unavailable'); });
  assert.equal(states.at(-1).phase, 'error');
  await task.run(async () => 'ready');
  assert.equal(states.at(-1).value, 'ready');
});
test('cancelled late failures cannot replace idle', async () => {
  const states = [], deferred = pending(), task = createLatestTask(s => states.push(s));
  const work = task.run(() => deferred.promise); task.cancel(); deferred.reject(new Error('late')); await work;
  assert.equal(states.at(-1).phase, 'idle');
});

// Small DOM fixture exercises submission order and failures, not browser layout.
function formFixture({ storageError = false, invalid = false, stored = '[]' } = {}) {
  let removed = false, saved, focused, panel;
  function element(tag) {
    return { tagName: tag, children: [], attributes: {}, classList: { add() {}, remove() {} },
      append(...items) { this.children.push(...items); },
      setAttribute(key, value) { this.attributes[key] = String(value); },
      focus() { focused = this; }
    };
  }
  const fields = {};
  for (const [id, value] of Object.entries({ 'f-name': '<strong>Test user</strong>', 'f-org': 'Example', 'f-email': 'tester@example.gov', 'f-role': 'GIS', 'f-use': 'Review ponding' })) {
    fields[id] = Object.assign(element('input'), { value, checkValidity: () => !(invalid && id === 'f-name') });
  }
  const form = element('form'), emailMessage = element('div');
  form.querySelectorAll = () => Object.values(fields);
  form.closest = () => ({ replaceChildren(value) { assert(saved, 'Success UI must follow persistence'); panel = value; removed = true; } });
  const context = { document: {
    getElementById(id) { if (id === 'req-form') return form; if (id === 'email-msg') return emailMessage; if (fields[id]) { assert(!removed, 'Inputs read after removal'); return fields[id]; } return null; },
    createElement: element, querySelectorAll: () => []
  }, HUB: { checkDomain: () => ({ state: 'review' }) }, localStorage: {
    getItem: () => stored,
    setItem(key, value) { if (storageError) throw new Error('quota'); saved = { key, value }; }
  }};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/forms.js'), 'utf8'), context);
  form.onsubmit({ preventDefault() {} });
  return { saved, removed, focused, panel, form, fields };
}
test('request values are captured and saved before the form is replaced', () => {
  const f = formFixture(); assert(f.removed);
  assert.equal(JSON.parse(f.saved.value)[0].name, '<strong>Test user</strong>');
  assert.equal(f.focused.textContent, 'Request received');
  assert(f.panel.children[1].textContent.includes('<strong>Test'));
  assert.equal(f.panel.children[1].innerHTML, undefined, 'User content must not be inserted as HTML');
});
test('storage failure keeps the original editable fields', () => {
  const f = formFixture({ storageError: true });
  assert.equal(f.removed, false); assert.equal(f.saved, undefined);
  assert(f.form.children.at(-1).textContent.includes('entries are preserved'));
});
test('malformed queue is not silently overwritten', () => {
  const f = formFixture({ stored: '{}' }); assert.equal(f.saved, undefined); assert.equal(f.removed, false);
});
test('invalid input retains the form and moves focus to the field', () => {
  const f = formFixture({ invalid: true }); assert.equal(f.saved, undefined); assert.equal(f.focused, f.fields['f-name']);
});

// Background maps (QA/QC).
// A square county, and photos that reach from its west edge to longitude `east`.
const box = (west, south, east, north) => ({ type: 'Polygon', coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] });
const county = box(-99, 48, -98, 49);
const scene = (day, cloud, shape = box(-100, 47, -97, 50)) => ({ geometry: shape, properties: { datetime: `${day}T17:30:00Z`, 'eo:cloud_cover': cloud } });
test('satellite days average their scenes, drop cloudy days and come out in date order', () => {
  const days = Imagery.summarizeDays([scene('2025-06-01', 10), scene('2025-05-04', 0), scene('2025-05-04', 30), scene('2025-05-17', 100), scene('2025-05-19', 40), scene('2025-05-19', 100)], county);
  assert.deepEqual(days, [{ day: '2025-05-04', cloud: 15, covers: 100 }, { day: '2025-06-01', cloud: 10, covers: 100 }]);
});
test('a day whose photo misses part of the county is not offered', () => {
  const west = box(-100, 47, -98.4, 50), east = box(-98.5, 47, -97, 50);
  const days = Imagery.summarizeDays([scene('2025-05-04', 0, west), scene('2025-05-07', 5, west), scene('2025-05-07', 5, east), scene('2025-05-09', 0, box(-100, 47, -98.05, 50))], county);
  assert.deepEqual(days.map(d => [d.day, d.covers]), [['2025-05-07', 100], ['2025-05-09', 95]]);
});
test('coverage follows the county outline: parts and holes, not just its box', () => {
  const twoParts = { type: 'MultiPolygon', coordinates: [box(-99, 48, -98.9, 49).coordinates, box(-98.1, 48, -98, 49).coordinates] };
  assert.deepEqual(Imagery.summarizeDays([scene('2025-05-04', 0, box(-100, 47, -98.5, 50))], twoParts), [], 'one of two parts is 50%');
  const ring = { type: 'Polygon', coordinates: [county.coordinates[0], box(-98.8, 48.2, -98.2, 48.8).coordinates[0]] };
  const hollow = { type: 'Polygon', coordinates: [box(-100, 47, -97, 50).coordinates[0], box(-98.7, 48.3, -98.3, 48.7).coordinates[0]] };
  assert.equal(Imagery.summarizeDays([scene('2025-05-04', 0, hollow)], ring)[0].covers, 100, 'a gap over the hole does not count');
});
test('the satellite photo that opens first is clear, complete and near mid-season', () => {
  const best = days => Imagery.bestDay(days.map(([day, cloud, covers = 100]) => ({ day, cloud, covers })), '2025-03-15', '2025-06-30');
  assert.equal(best([['2025-05-07', 40], ['2025-05-20', 1]]), '2025-05-20');
  assert.equal(best([['2025-05-07', 0, 90], ['2025-05-12', 2]]), '2025-05-12');
  assert.equal(best([['2025-04-07', 0], ['2025-05-07', 9]]), '2025-05-07', 'in early April the ponds can still be frozen');
  assert.equal(best([]), null);
});
test('wheel, trackpad and pinch all zoom by a sensible amount', () => {
  const by = (deltaY, more) => levels({ deltaY, deltaMode: 0, ctrlKey: false, ...more });
  assert.equal(by(-100), 0.4, 'a notch forward zooms in'); assert.equal(by(100), -0.4);
  assert(Math.abs(by(-3, { deltaMode: 1 }) - 0.4) < 0.01, 'a notch is the same in browsers that count lines');
  assert(by(-4, { ctrlKey: true }) > by(-4), 'a pinch sends smaller numbers than a scroll');
  assert.equal(by(-5000), 0.5); assert.equal(by(5000), -0.5);
});
test('every preview is on the web map grid and complete, so it lines up with the backgrounds', () => {
  const dir = path.join(__dirname, '../assets/previews'), { thresholds, items } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const [key, item] of Object.entries(items)) {
    assert.equal(item.projection, 'EPSG:3857', `${key} was not made by the current tools/build_previews.py`);
    for (const t of thresholds) assert(fs.existsSync(path.join(dir, `${key}_p${t}.png`)), `${key}_p${t}.png is missing`);
  }
});
test('every background map has a credit and says what it can show', () => {
  const context = {}; context.window = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/content.js'), 'utf8'), context);
  const [none, ...maps] = context.HUB.backgrounds;
  assert.equal(none.id, 'none'); assert(maps.length);
  for (const m of maps) { assert(m.credit && m.note && m.zooms.length === 2 && m.wide.length === 2, m.id); assert(m.byDate || /^https:.*\{z\}.*/.test(m.url), m.id); }
  assert.match(Imagery.wideTiles('2025-05-04'), /^https:.*2025-05-04.*\{z\}\/\{y\}\/\{x\}/);
});
