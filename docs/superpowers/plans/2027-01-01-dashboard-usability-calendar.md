# Dashboard Usability and Calendar Performance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the calendar easier to read and faster to redraw, align calendar details with Home Assistant, and remove noisy status text.

**Architecture:** Keep the existing single-page dashboard and server snapshot contract. Add a pure ES helper module for calendar day lookup, time bounds, day rollover and inclusive all-day end dates. Use it in the Calendar view, gate live event remapping on an event signature, skip Calendar DOM rebuilds for unrelated snapshots, and pin the server's no-op calendar and frame reuse behaviour with mock Home Assistant tests.

**Tech Stack:** Vanilla browser ES modules (Android WebView 106), Vite 8, Node 22 built-in test runner, existing mock Home Assistant harness.

**Spec:** `docs/superpowers/specs/2027-01-01-dashboard-usability-calendar-design.md`

## Global Constraints

- No new dependencies. Match the existing ES5-style browser JS in `dashboard/js` (var, function, IIFE; imports only where already used).
- Target Android WebView 106: no CSS nesting, `color-mix()`, `oklch()` or `dvh`; reuse `--paper`, `--card`, `--line`, `--c`, `--c-ink`, `--fs-*` and `--tap`.
- Do not change the access-key/auth path, server API response shapes, Home Assistant allow-lists, or calendar push/REST fallback timings.
- Keep the stage at 1280x800: Calendar must not make the page scroll; only `.grid-scroll`, `.cal-upcoming`, `.ch-list`, `.s-list` may scroll.
- Every commit uses the required footer:
  `🤖 Generated with Freebuff` and `Co-Authored-By: Freebuff <noreply@freebuff.com>`.
  Use `git -c commit.gpgsign=false` for commits. Do not push or deploy.
- In `dashboard/`, `npm run check`, `npm test` and `npm run build` must pass before the work is called done. Run the narrower test in TDD steps and the full trio at the end.

## Review Focus

- A timed event before 6 AM, after 11 PM, or ending at midnight must be visible in Day/3 Day, with a matching now line.
- An event overlapping a day boundary must appear in each day's bucket, with timed events sorted by start then longer first.
- Midnight rollover must move a Today-anchored Calendar view to the new day, but must not move a date or month the user is browsing.
- A live snapshot change outside Calendar (for example a person's home state) must keep the same event objects and must not rebuild Calendar.
- A multi-day all-day event uses Home Assistant's exclusive end date, so its displayed last day must be the day before `end`.
- An identical calendar WebSocket update must not bump the snapshot revision or broadcast a snapshot event.

For each line above, the owning task below carries a test or a named preview check.

---

### Task 1: Calendar helper module and tests

**Files:**
- Create: `dashboard/js/calendar-shared.js`
- Create: `dashboard/scripts/test-calendar.mjs`
- Modify: `dashboard/package.json` (`test` script only)
- Test: `dashboard/scripts/test-calendar.mjs`

**Interfaces:**
- Produces:
  - `dayEvents(events, day, dayStart, addDays)` → `{ allDay: Event[], timed: Event[] }`. Keeps input order for all-day events; sorts timed events by start, then longer first. Includes events overlapping `[dayStart(day), addDays(dayStart(day), 1))`.
  - `calendarBounds(events, days, dayStart, addDays, defaults)` → `{ startHour, endHour }`. `defaults` is `{ start, end }`; all-day events are ignored; start lowers to the earliest overlapping timed event's local hour, end rises to the latest overlapping timed event's end hour rounded up (or 24 when it reaches the next day); clamps to 0–24.
  - `eventLastDay(event)` → `Date`: `event.end` for timed events; `new Date(+event.end - 1)` for all-day events (inclusive last instant/day).
  - `rollDay(date, mode, previousToday, today)` → `{ date, changed }`: `upcoming` always returns `{ date, changed: true }`; `month` moves to the first of `today`'s month only when `date` is in `previousToday`'s month; `day`/`3day`/`week` move to `today` only when `date` is the same day as `previousToday`; otherwise unchanged.
- Consumes: nothing from earlier tasks. `dayStart(date)` and `addDays(date, n)` return `Date` values in local time; the view passes `App.dayStart` and `App.addDays`.

- [ ] **Step 1: Write the failing tests**

Create `dashboard/scripts/test-calendar.mjs`:

```js
#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarBounds, dayEvents, eventLastDay, rollDay } from '../js/calendar-shared.js';

function dayStart(d) { var x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function addDays(d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; }
function at(d, h, m) { var x = new Date(d); x.setHours(h, m || 0, 0, 0); return x; }
function ev(id, start, end, extra) {
  return Object.assign({ id: id, title: id, start: start, end: end, allDay: false, people: ['david'] }, extra || {});
}
var DAY = new Date(2027, 0, 6);
var DEFAULTS = { start: 6, end: 23 };

test('calendarBounds keeps the default grid when there are no timed events', function () {
  var allDay = ev('a', dayStart(DAY), addDays(dayStart(DAY), 1), { allDay: true });
  assert.deepEqual(calendarBounds([allDay, ev('inside', at(DAY, 9), at(DAY, 10))], [DAY], dayStart, addDays, DEFAULTS), { startHour: 6, endHour: 23 });
});

test('calendarBounds expands earlier and later events and clips at midnight', function () {
  var early = ev('early', at(DAY, 5, 30), at(DAY, 6, 30));
  var late = ev('late', at(DAY, 23, 30), at(addDays(DAY, 1), 0, 30));
  var bounds = calendarBounds([early, late], [DAY], dayStart, addDays, DEFAULTS);
  assert.deepEqual(bounds, { startHour: 5, endHour: 24 });
  var wraps = ev('wraps', at(addDays(DAY, -1), 23), at(DAY, 1));
  var clipped = calendarBounds([wraps], [DAY], dayStart, addDays, DEFAULTS);
  assert.deepEqual(clipped, { startHour: 0, endHour: 23 });
});

test('dayEvents splits all-day and timed events and keeps overlap order', function () {
  var s = dayStart(DAY), e = addDays(s, 1);
  var allDay = ev('allday', s, e, { allDay: true });
  var shortEv = ev('short', at(DAY, 9), at(DAY, 10));
  var longEv = ev('long', at(DAY, 9), at(DAY, 12));
  var tomorrow = ev('tomorrow', addDays(s, 1), addDays(s, 2));
  var list = dayEvents([longEv, allDay, tomorrow, shortEv], DAY, dayStart, addDays);
  assert.deepEqual(list.allDay.map(function (x) { return x.id; }), ['allday']);
  assert.deepEqual(list.timed.map(function (x) { return x.id; }), ['long', 'short']);
  var next = dayEvents([longEv], addDays(DAY, 1), dayStart, addDays);
  assert.equal(next.timed.length, 0);
});

test('eventLastDay converts exclusive all-day end to the inclusive day', function () {
  var start = dayStart(DAY), end = addDays(start, 3);
  var lastDay = eventLastDay(ev('trip', start, end, { allDay: true }));
  assert.equal(lastDay.getFullYear(), 2027);
  assert.equal(lastDay.getMonth(), 0);
  assert.equal(lastDay.getDate(), 8);
  var timedEnd = at(DAY, 15);
  assert.strictEqual(eventLastDay(ev('timed', at(DAY, 14), timedEnd)), timedEnd);
});

test('rollDay rolls today-anchored views and leaves browsing dates alone', function () {
  var yesterday = new Date(2027, 0, 5);
  var today = new Date(2027, 0, 6);
  var dayRoll = rollDay(yesterday, 'day', yesterday, today);
  assert.equal(dayRoll.changed, true);
  assert.equal(+dayRoll.date, +today);
  var browse = new Date(2027, 0, 8);
  var browsing = rollDay(browse, 'day', yesterday, today);
  assert.equal(browsing.changed, false);
  assert.strictEqual(browsing.date, browse);
  var month = rollDay(new Date(2027, 0, 1), 'month', yesterday, new Date(2027, 1, 1));
  assert.equal(month.changed, true);
  assert.equal(month.date.getMonth(), 1);
  assert.equal(month.date.getDate(), 1);
  var otherMonth = rollDay(new Date(2027, 2, 1), 'month', yesterday, today);
  assert.equal(otherMonth.changed, false);
  assert.equal(rollDay(yesterday, 'upcoming', yesterday, today).changed, true);
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `cd dashboard && node --test scripts/test-calendar.mjs`
Expected: FAIL with `Cannot find module .../js/calendar-shared.js`.

- [ ] **Step 3: Implement the helper module**

Create `dashboard/js/calendar-shared.js` with these exact exports and date rules:

```js
export function dayEvents(events, day, dayStart, addDays) {
  var s = dayStart(day), e = addDays(s, 1);
  var allDay = [], timed = [];
  events.forEach(function (ev) {
    if (!(ev.start < e && ev.end > s)) return;
    if (ev.allDay) allDay.push(ev); else timed.push(ev);
  });
  timed.sort(function (a, b) { return a.start - b.start || b.end - a.end; });
  return { allDay: allDay, timed: timed };
}

export function calendarBounds(events, days, dayStart, addDays, defaults) {
  var startHour = defaults.start, endHour = defaults.end;
  days.forEach(function (day) {
    var s = dayStart(day), e = addDays(s, 1);
    var sMs = +s, eMs = +e;
    events.forEach(function (ev) {
      if (ev.allDay || +ev.end <= sMs || +ev.start >= eMs) return;
      var startH = +ev.start <= sMs ? 0 : ev.start.getHours();
      var endH;
      if (+ev.end >= eMs) endH = 24;
      else endH = ev.end.getHours() + (ev.end.getMinutes() || ev.end.getSeconds() || ev.end.getMilliseconds() ? 1 : 0);
      if (startH < startHour) startHour = startH;
      if (endH > endHour) endHour = endH;
    });
  });
  return { startHour: Math.max(0, startHour), endHour: Math.min(24, endHour) };
}

export function eventLastDay(event) {
  return event.allDay ? new Date(+event.end - 1) : event.end;
}

export function rollDay(date, mode, previousToday, today) {
  if (mode === 'upcoming') return { date: date, changed: true };
  if (mode === 'month') {
    if (date.getFullYear() === previousToday.getFullYear() && date.getMonth() === previousToday.getMonth()) {
      return { date: new Date(today.getFullYear(), today.getMonth(), 1), changed: true };
    }
    return { date: date, changed: false };
  }
  if (date.getFullYear() === previousToday.getFullYear() && date.getMonth() === previousToday.getMonth() &&
      date.getDate() === previousToday.getDate()) {
    return { date: today, changed: true };
  }
  return { date: date, changed: false };
}
```

- [ ] **Step 4: Wire the test script**

In `dashboard/package.json`, change only the test script to:

```json
"test": "node --test scripts/test-push.mjs scripts/test-calendar.mjs"
```

- [ ] **Step 5: Run the tests and verify they pass**

Run: `cd dashboard && npm test`
Expected: all existing push tests and the 5 new calendar helper tests pass.

- [ ] **Step 6: Commit**

```bash
git add dashboard/js/calendar-shared.js dashboard/scripts/test-calendar.mjs dashboard/package.json
git -c commit.gpgsign=false commit -F - <<'EOF'
Add tested calendar date and layout helpers

Add pure helpers for per-day event lists, visible hour bounds, inclusive
all-day end dates and midnight rollover so the Calendar view can reuse
them without a DOM harness.

🤖 Generated with Freebuff
Co-Authored-By: Freebuff <noreply@freebuff.com>
EOF
```

### Task 2: Calendar Day lane headers, full-day grid and day cache

**Files:**
- Modify: `dashboard/js/views/calendar.js`
- Modify: `dashboard/css/views/calendar.css`
- Test: `dashboard/scripts/test-calendar.mjs` (helpers), plus browser preview in Task 8

**Interfaces:**
- Consumes: `calendarBounds`, `dayEvents` from `../calendar-shared.js` (Task 1).
- Produces: view-scoped `V.all`, `V.dayCache`, `V.startHour`, `V.endHour`, `getDay(day)` for Tasks 3 and 4. `V.startHour`/`V.endHour` are set before any view function runs.

- [ ] **Step 1: Replace the fixed hour constants with view bounds**

In `dashboard/js/views/calendar.js`, import the helpers and replace `PX = 72, START = 6, END = 23` with:

```js
var PX = 72, DEFAULT_START = 6, DEFAULT_END = 23;
var V = { mode: 'day', date: null, el: null, scroll: null, swipe: null,
  startHour: DEFAULT_START, endHour: DEFAULT_END, all: [], dayCache: {} };
```

Use `V.startHour` / `V.endHour` in `y()`, `clampTop()`, `hoursCol()`, `nowLine()`, both grid heights, and the entry-scroll calculation. `nowLine()` returns `''` unless the current hour is in `[V.startHour, V.endHour)`. Label hour 24 as `12 AM`; label 12 as `Noon` as before.

- [ ] **Step 2: Add a per-render day cache**

Add:

```js
function getDay(day) {
  var key = +App.dayStart(day);
  if (!V.dayCache[key]) V.dayCache[key] = dayEvents(V.all, day, App.dayStart, App.addDays);
  return V.dayCache[key];
}
```

At the start of `render()`, set `V.all = App.events(); V.dayCache = {};`, compute bounds for Day (`[V.date]`) and 3 Day (`[V.date, +1, +2]`) with `calendarBounds(V.all, days, App.dayStart, App.addDays, { start: DEFAULT_START, end: DEFAULT_END })`, and use defaults for other modes. Replace `App.timedOn` / `App.allDayOn` calls in `dayView`, `threeDay`, `weekView` and `monthView` with `getDay(day)` lists (keep the 3 Day all-day overlap filter on `V.all`). In `render()`'s scroll anchor use `getDay(V.date).timed[0]`.

- [ ] **Step 3: Add the Day lane header row**

In `dayView()`, build a header with the same 64px gutter and `repeat(D.people.length, 1fr)` columns as the lanes, one `.lane-head` per person (avatar 28px, name, colour underline from `App.pstyle(p)`), placed before the all-day row and grid. Use `getDay(day)` once for `allDay` and `timed`; family events = timed events where `App.isFamily(e)`; each person's lane list = non-family timed events whose `people` include `p.id`. Add CSS to `.lane-head` for ellipsis-safe names (`.lane-head b { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }`).

- [ ] **Step 4: Run checks and inspect the Day view**

Run: `cd dashboard && npm run check && npm run build`
Expected: check passes 33 files; Vite build succeeds. In the Task 8 preview, confirm Day shows person headers, all-day events align under them, and the default grid still shows 6 AM–11 PM.

- [ ] **Step 5: Commit**

```bash
git add dashboard/js/views/calendar.js dashboard/css/views/calendar.css
git -c commit.gpgsign=false commit -F - <<'EOF'
Show calendar lanes and expand the time grid for early or late events

Label each Day lane with its person and let the time grid grow to show
events outside 6 AM to 11 PM, with cached per-day event lookup.

🤖 Generated with Freebuff
Co-Authored-By: Freebuff <noreply@freebuff.com>
EOF
```

---

### Task 3: Skip unchanged Calendar redraws and roll over at midnight

**Files:**
- Modify: `dashboard/js/views/calendar.js`
- Test: `dashboard/scripts/test-calendar.mjs` (Task 1 rollover helper), plus preview in Task 8

**Interfaces:**
- Consumes: `rollDay` from `../calendar-shared.js` (Task 1); `V.todayKey`, `V.rendered`, `V.dirty` view state (this task).
- Produces: `peopleKey()`, `needsRender()`, `syncDay()` used only inside `calendar.js`.

- [ ] **Step 1: Record render state and skip unchanged data rerenders**

Add:

```js
function peopleKey() {
  return D.people.map(function (p) { return [p.id, p.name, p.color, p.rgb, p.ink].join('~'); }).join('|');
}
function needsRender() {
  var r = V.rendered;
  if (V.dirty || !r) return true;
  return r.mode !== V.mode || r.date !== +V.date || r.events !== D.events ||
    r.calMode !== App.calMode || r.family !== D.family || r.people !== peopleKey();
}
```

At the end of `render()`, set `V.dirty = false; V.todayKey = +App.dayStart(App.now()); V.rendered = { mode: V.mode, date: +V.date, events: D.events, calMode: App.calMode, family: D.family, people: peopleKey() };`.

- [ ] **Step 2: Add day rollover and use it on minute ticks**

Add `syncDay()`: if `todayKey` is unchanged, return false; otherwise call `rollDay(V.date, V.mode, new Date(V.todayKey), today)`, store the returned date, clear `V.scroll` on change and return `changed`. Set `V.todayKey` only after the initial render (if unset, just record it). In `show(el, opts)`: keep the first-build listener setup; when `opts.rerender` is false call `enter(); render();` as before; when true, call `syncDay()` and render if it returns true, then return without rendering when `!needsRender()`. On `App.on('minute')`, return unless Calendar is current; if `syncDay()` returns true call `render()` and return; otherwise update `.now-line` only when the hour is in range (hide it otherwise). In `App.on('time')`, set `V.dirty = true` as well as the existing date/scroll reset.

- [ ] **Step 3: Verify and commit**

Run: `cd dashboard && npm run check && npm test && npm run build`
Expected: all pass. In the Task 8 preview, change a non-calendar state in the demo (for example the demo clock's time mode) if needed, and confirm Calendar stays usable; rollover itself is covered by the helper test and code inspection.

```bash
git add dashboard/js/views/calendar.js
git -c commit.gpgsign=false commit -F - <<'EOF'
Avoid rebuilding Calendar for unrelated snapshots and roll at midnight

Skip calendar DOM rebuilds when only unrelated data changed and move
today-anchored views to the new day when midnight passes.

🤖 Generated with Freebuff
Co-Authored-By: Freebuff <noreply@freebuff.com>
EOF
```

---

### Task 4: Home Assistant-aligned calendar labels and event details

**Files:**
- Modify: `dashboard/js/views/calendar.js`
- Modify: `dashboard/css/views/calendar.css`
- Modify: `dashboard/README.md`
- Test: `dashboard/scripts/test-calendar.mjs` (exclusive all-day end), preview in Task 8

**Interfaces:**
- Consumes: `eventLastDay` from `../calendar-shared.js` (Task 1).
- Produces: no exports; view labels and markup only.

- [ ] **Step 1: Rename the mode label and show Upcoming ranges**

Change `MODES` so the first entry is `['day', 'Day']`. In `upcomingRow`, show `App.fmt.range(e.start, e.end)` for timed events instead of the start time only. Set `.cal-up-time` to `width: 140px; font-size: 14px;` so the range fits.

- [ ] **Step 2: Fix event sheet dates, location copy and notes**

Add a local `eventDateLabel(e)` that uses `eventLastDay(e)`:
- single day: `App.fmt.rel(e.start) + ' · ' + App.fmt.month(e.start) + ' ' + e.start.getDate()` (same as now);
- multi-day: `monthShort(start) day – monthShort(last) day`, adding years when the years differ.

Use it for the `.evs-band .label`. Change the location row subtitle from `Tap to send directions to phone` to `Location`. Add `white-space: pre-line;` to `.evs-notes`.

- [ ] **Step 3: Fix month today dots**

In `calendar.css`, replace the `#111111`-specific today-dot rule with `.mo-cell.is-today .mo-dots i { box-shadow: 0 0 0 2px var(--paper); }` so any dark calendar colour stays visible on the ink today cell.

- [ ] **Step 4: Update the Calendar section of `dashboard/README.md`**

Replace the Calendar section paragraph with one that says: Day is the default and shows one labelled lane per person; the grid runs 6 AM to 11 PM and expands for earlier or later events; Upcoming shows the next seven days with finished events hidden, time ranges and calendar names; the other views are 3 Day, Week and Month; the event sheet shows dates, source calendar, location and notes. Keep the existing `calendars` configuration sentence and the demo-only Add event sentence.

- [ ] **Step 5: Run checks and commit**

Run: `cd dashboard && npm run check && npm test && npm run build`
Expected: all pass.

```bash
git add dashboard/js/views/calendar.js dashboard/css/views/calendar.css dashboard/README.md
git -c commit.gpgsign=false commit -F - <<'EOF'
Align calendar labels and event details with Home Assistant

Use Day instead of the duplicate Today mode label, show event time
ranges and multi-day dates, and keep month dots visible on today.

🤖 Generated with Freebuff
Co-Authored-By: Freebuff <noreply@freebuff.com>
EOF
```

---

### Task 5: Reuse unchanged frame events across snapshots

**Files:**
- Modify: `dashboard/js/live.js`
- Modify: `dashboard/scripts/test-push.mjs`
- Test: `dashboard/scripts/test-push.mjs`

**Interfaces:**
- Consumes: existing snapshot `events` array and `D.ALL` from the frame context.
- Produces: `D.events` keeps the same array reference while the snapshot `events` content and `D.ALL` are unchanged; resets on `clearDemoFamily()`.

- [ ] **Step 1: Extend the mock harness and add the failing frame test**

In `dashboard/scripts/test-push.mjs`:
- In mock `handleWsMessage`, record state subscriptions when `message.type === 'subscribe_events' && message.event_type === 'state_changed'` as `mock.stateSubs.set(message.id, conn)`; delete on `unsubscribe_events` using `message.subscription`. Add `stateSubs: new Map()` to `mock` and clear it in `closeWebSockets()` and per-connection `gone()`.
- Add `mock.emitState(entityId, state, attributes)` that replaces (or appends) the entry in `STATES`, then sends a `state_changed` event (`id`, `type: 'event'`, `event: { event_type: 'state_changed', data: { entity_id, old_state, new_state } }`) to every subscription in `mock.stateSubs`.
- Add this test:

```js
test('frame reuses event objects when a snapshot changes without calendar changes', async (t) => {
  const h = await startHarness({ fallbackMs: 60000 });
  t.after(() => h.stop());
  await waitForPushReady(h);
  const frame = await startFrame(h.url);
  t.after(() => frame.stop());
  await waitUntil(() => frame.data.live && frame.data.people.length > 0, 5000, 'frame live data');
  await waitUntil(async () => (await getJson(h.url + '/api/health')).push.clients >= 1, 5000, 'frame stream');
  const events = frame.data.events;
  assert.ok(events.length > 0, 'frame has the initial event');
  const before = frame.data.live.revision;
  h.mock.emitState('person.david', 'not_home', { friendly_name: 'David' });
  await waitUntil(() => frame.data.live.revision > before && frame.data.people[0].home === false, 5000, 'frame snapshot after state change');
  assert.strictEqual(frame.data.events, events, 'unchanged events are reused');
});
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `cd dashboard && node --test scripts/test-push.mjs`
Expected: the new test fails at `assert.strictEqual(frame.data.events, events)` because `apply()` maps a new array on every snapshot.

- [ ] **Step 3: Keep the existing events array when unchanged**

In `live.js`, add `var eventsKey = null;` at module scope; reset it to `null` in `clearDemoFamily()`. In `apply(snapshot)`, after `D.ALL` is set, compute raw events and `nextKey = JSON.stringify([D.ALL, raw])`; only map into `D.events` and update the filter when `nextKey !== eventsKey`; store `eventsKey = nextKey`.

- [ ] **Step 4: Verify all tests pass and commit**

Run: `cd dashboard && npm test`
Expected: all tests pass, including the new frame reuse test.

```bash
git add dashboard/js/live.js dashboard/scripts/test-push.mjs
git -c commit.gpgsign=false commit -F - <<'EOF'
Keep frame event objects when a snapshot leaves events unchanged

Avoid remapping every calendar event on light, person and other live
updates, and test the reuse through the mock Home Assistant harness.

🤖 Generated with Freebuff
Co-Authored-By: Freebuff <noreply@freebuff.com>
EOF
```

---

### Task 6: Pin no-op calendar push behaviour

**Files:**
- Modify: `dashboard/scripts/test-push.mjs`
- Test: `dashboard/scripts/test-push.mjs`

**Interfaces:**
- Consumes: `startHarness`, `openSse`, `waitForPushReady`, `calendarEvent` from the existing test file.
- Produces: regression test only; no server behavior change is expected.

- [ ] **Step 1: Add the no-op calendar push test**

```js
test('identical calendar push update adds no snapshot revision or broadcast', async (t) => {
  const h = await startHarness({});
  t.after(() => h.stop());
  await waitForPushReady(h);
  const sse = await openSse(h.url);
  t.after(() => sse.close());
  await sse.waitFor((event) => event.event === 'ready', 2000, 'stream ready');
  const before = await getJson(h.url + '/api/snapshot');
  const seen = sse.events.filter((event) => event.event === 'snapshot').length;
  h.mock.updateCalendar('calendar.family', [h.initialFamilyEvent]);
  await delay(500);
  const after = await getJson(h.url + '/api/snapshot');
  assert.equal(after.revision, before.revision, 'snapshot revision is unchanged');
  assert.equal(sse.events.filter((event) => event.event === 'snapshot').length, seen, 'no snapshot event is sent');
});
```

- [ ] **Step 2: Run the test**

Run: `cd dashboard && node --test scripts/test-push.mjs`
Expected: PASS. If it fails, fix the server so an identical normalized calendar payload returns before `queuePushRefresh`; do not weaken the assertion.

- [ ] **Step 3: Commit**

```bash
git add dashboard/scripts/test-push.mjs
git -c commit.gpgsign=false commit -F - <<'EOF'
Test that unchanged calendar push updates do not refresh snapshots

Guard the no-op path so repeated calendar subscription payloads do not
bump the snapshot revision or redraw open screens.

🤖 Generated with Freebuff
Co-Authored-By: Freebuff <noreply@freebuff.com>
EOF
```

---

### Task 7: Hide the Control status note when everything is live

**Files:**
- Modify: `dashboard/js/views/control.js`
- Modify: `dashboard/css/views/control.css`
- Test: `dashboard/scripts/test-push.mjs` (regression), preview in Task 8

**Interfaces:**
- Consumes: `D.controlLive`, `D.camerasLive`, `D.mediaLive`, `D.live.source`.
- Produces: `.live-note[hidden] { display: none; }` and updated `updateNote()`.

- [ ] **Step 1: Update `updateNote()`**

Keep the existing note element creation. Compute `text`: empty when not stale and all three live flags are true; `'Live data is stale · reconnecting'` when stale; `'Demo controls · not connected to Home Assistant yet'` when no live flags are set; otherwise the existing `'Live: ...'` list for partial live. Set `note.textContent = text; note.hidden = !text;`.

- [ ] **Step 2: Add the hidden CSS rule**

Add `.live-note[hidden] { display: none; }` next to `.live-note` in `dashboard/css/views/control.css`.

- [ ] **Step 3: Run checks and commit**

Run: `cd dashboard && npm run check && npm test && npm run build`
Expected: all pass.

```bash
git add dashboard/js/views/control.js dashboard/css/views/control.css
git -c commit.gpgsign=false commit -F - <<'EOF'
Hide the Control live note when all live sections are healthy

Keep the note for demo, stale and partial states only, so the normal
Control page has no debug-style banner.

🤖 Generated with Freebuff
Co-Authored-By: Freebuff <noreply@freebuff.com>
EOF
```

---

### Task 8: Final verification and preview

**Files:**
- No committed files unless a check finds a defect.

- [ ] **Step 1: Run the full dashboard checks**

Run: `cd dashboard && npm run check && npm test && npm run build`
Expected: `check passed: 33 files`, all push and calendar tests pass, Vite build succeeds.

- [ ] **Step 2: Start the preview and inspect the demo**

Run `npm run dev -- --host 127.0.0.1` in `dashboard/` as a background process. Open the preview at `http://127.0.0.1:5173/#calendar` and `#control`, then check:
- Day shows person lane headers, with all-day events aligned under them and the grid at 6 AM–11 PM for the demo day;
- the mode tab reads `Day`, not `Today`;
- Upcoming rows show time ranges (`7:00 – 7:45 AM`) and calendar names;
- the event sheet has no directions hint; a multi-day all-day event (`Wes in Montréal`) shows an inclusive end date;
- the Control page shows the demo note in the static demo with no layout overflow; the hidden live-note state cannot be seen without a live server.

- [ ] **Step 3: Report**

Report the commits, check results, and anything not verified (no live Home Assistant deploy is performed).

