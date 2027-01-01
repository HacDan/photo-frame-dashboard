# Dashboard usability and calendar performance: design

Date: 2027-01-01
Status: approved by the user for plan and execution (pre-approved in the request)

## Intent and why

The family dashboard is a touch wall display at 1280x800. Calendar is its
most-used planning view, and Home Assistant is the source of truth for
events, people, chores, shopping, media and controls. The dashboard should
feel like a Home Assistant dashboard: clear state, accurate event details,
predictable navigation, and no redraws when nothing visible changed.

The request asked for usability improvements, alignment with Home Assistant
Dashboards, and calendar performance "on point". The user also asked for
other useful improvements.

## Goals

- Make the Calendar usable without guessing: identify whose Day lane is
  whose, see early and late events, read complete time and date details, and
  use clear Day/Upcoming/3 Day/Week/Month labels.
- Stop wasted work in the live data path before a snapshot change repaints
  Calendar or re-creates unchanged event objects.
- Keep the calendar's server behaviour: one WebSocket push path, hourly REST
  safety refresh while subscriptions are healthy, and no snapshot broadcast
  for unchanged calendar data. Add regression tests for the no-op case.
- Keep the Control page clean when it is fully live. Show status text only
  when demo, stale or partial data needs an explanation.
- Follow Home Assistant conventions where they apply: event details from
  Home Assistant fields, clear time ranges, multi-day inclusive dates, and
  status badges only where they help.

## Non-goals

- No new server API endpoints, no calendar range API, no event creation in
  live mode, no new dependencies.
- No redesign of the Today page, Chores, Shopping, Photos, Cameras, Media or
  Notes views.
- No change to the dashboard access key, Home Assistant token handling, or
  Home Assistant entity allow-lists.
- No deployment or remote-device changes.

## Anti-goals

- A calendar rewrite that breaks the existing Day/Upcoming/3 Day/Week/Month
  views or the predictable "open on today, Day view" entry behaviour.
- Hiding or truncating early/late events to save space.
- Refreshing on every house event (a light or person change) while the
  Calendar tab is open.
- Adding debug-like status text to an otherwise clean Home Assistant view.

## Constraints

- The target browser is Android WebView 106: no CSS nesting, color-mix(),
  oklch() or dvh; keep the existing tokens and visual style.
- The page is a 1280x800 fixed stage that can widen on larger aspect ratios.
  The Calendar must not scroll the page; only its time grid/Upcoming list
  scroll.
- The frame receives live data from the local data service. It never calls
  Home Assistant or NASA/Wikipedia/Immich directly; all image and API URLs go
  through the server.
- Existing tests and checks cover the server and mock Home Assistant push
  path. Browser visuals have no automated UI test harness; calendar helper
  logic gets Node tests, and the view is checked with the Vite dev server.
- Commits use the required Freebuff footer. Do not push or deploy without a
  request.

## Approaches considered

1. **Replace Calendar with Home Assistant's Lovelace calendar card.**
   Rejected: the frame is offline from Home Assistant's frontend and the
   dashboard has its own offline-safe server and visual language. Embedding
   Home Assistant would also expose the HA URL and break the no-token-in-
   browser rule.

2. **Targeted calendar and live-data improvements (chosen).**
   Keep the existing server push design and five calendar views. Fix the
   missing lane headers and invisible early/late events, align labels and
   event details with Home Assistant, and stop unnecessary calendar work:
   reuse unchanged event objects in the live loader, skip calendar rebuilds
   when only unrelated snapshot sections changed, and cache per-day event
   lookups within a render. Add server tests that pin the existing hourly
   fallback and no-op calendar update behaviour. Clean up the Control status
   note as the small extra usability fix.

3. **Server-driven per-range calendar query.**
   Rejected for now: it changes the snapshot contract, adds cache
   invalidation across views, and gives little benefit at the current event
   count. The current 62-day subscription window and server-side push cache
   already avoid repeated REST reads.

## Design

### Calendar Day lanes

The Day view will draw a header row above the all-day row and time grid.
It uses the same 64px time gutter and the same `repeat(people, 1fr)` columns
as the lanes below. Each person gets an avatar, name, their colour as the
header underline, and an ellipsis-safe name. Existing `.lane-head` CSS that
was written for this row is used again. This makes the per-person lanes and
the multi-person all-day grid readable, including when there are more than
four people.

### Full-day visibility

The time grid keeps the familiar 6 AM to 11 PM default, but automatically
expands its bounds to include any timed event shown in Day or 3 Day:

- start hour becomes the earliest event start hour when it is before 6 AM
  (0-5);
- end hour becomes the latest event end hour, rounded up, when it is after
  10 PM; an event that ends at or past midnight extends the grid to 24 (a
  "12 AM" label);
- the now line shows only while the current hour is inside the grid.

Scrolling on entry stays: today scrolls to the current time, other days
scroll to the first event, otherwise to 8 AM. Existing empty-day text is
unchanged.

### Calendar redraw path and performance

The live `apply(snapshot)` remaps every event with new `Date` objects on every
snapshot. It will compute a small signature from `snapshot.events` and the
current person ids, and keep the existing `D.events` array when both are
unchanged. This makes event identity meaningful for every view and avoids
allocating dates on light/person/weather updates.

The Calendar view keeps a rendered state record (mode, date, people identity,
demo calendar mode, family object, `D.events` reference). On a rerender
caused by a live data change, it skips `render()` when nothing in that record
changed. People presence changes do not change the record because the
calendar does not show presence; name/colour changes rebuild it. Demo-mode
time and calendar-mode changes still force a redraw. A per-render day cache
uses the new pure `dayEvents()` helper to filter and sort each day's events
once instead of re-filtering all 62 days for every lane/cell in Day, 3 Day,
Week and Month. Existing Day/Week/Month layout and ordering stay the same.

At midnight, while Calendar is open, the minute tick rolls a view that was
anchored on today to the new today (Month rolls to the new month; Upcoming
always uses the current 7-day window). If the user is browsing another date
or month, it stays put.

### Home Assistant-aligned calendar details

- The view tab labelled "Today" becomes "Day", matching Home Assistant's
  calendar day view and removing the duplicate "Today" wording next to the
  jump-to-today button. Mode key stays `day`.
- Upcoming rows show the full time range for timed events (`9:30 – 10:30 AM`)
  and "All day" for all-day events.
- The event sheet shows an inclusive date range for multi-day events,
  especially all-day events whose Home Assistant end date is exclusive. It
  removes the non-functional "Tap to send directions to phone" hint and
  labels the row simply "Location". Notes keep line breaks.
- Month view's today cell gets a paper-coloured ring around event dots so
  dark calendar colours remain visible on the dark today cell.

### Control status note

The Control page's top note is hidden when controls, cameras and media are
all live and fresh. It stays for demo mode, stale data and partial-live
states, with the same helpful wording. This removes a debug-like banner from
the normal wall display.

### Server calendar behaviour

The server already keeps calendar WebSocket subscriptions current while
push is healthy and refreshes REST hourly as a safety net. The implementation
will keep that path and add regression coverage that:

- an identical calendar subscription payload does not bump the snapshot
  revision or broadcast a snapshot event;
- a frame snapshot update caused by a non-calendar state change keeps the
  same `D.events` reference.

## What is left to the builder

The implementation plan fixes file names, helper signatures, tests and
commit boundaries. The builder writes the HTML/CSS/JS in the existing style,
runs the dashboard checks, and verifies the Calendar and Control visuals in
the Vite preview. No open questions remain; the user pre-approved this design
and the plan, and asked for execution to continue.
