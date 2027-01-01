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

test('calendarBounds keeps the default grid for events inside 6 AM to 11 PM', function () {
  var allDay = ev('a', dayStart(DAY), addDays(dayStart(DAY), 1), { allDay: true });
  assert.deepEqual(calendarBounds([allDay, ev('inside', at(DAY, 9), at(DAY, 10))], [DAY], dayStart, addDays, DEFAULTS), { startHour: 6, endHour: 23 });
  assert.deepEqual(calendarBounds([], [DAY], dayStart, addDays, DEFAULTS), { startHour: 6, endHour: 23 });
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
  var overnight = ev('overnight', at(DAY, 22), at(addDays(DAY, 1), 2));
  assert.deepEqual(dayEvents([overnight], DAY, dayStart, addDays).timed.map(function (x) { return x.id; }), ['overnight']);
  assert.deepEqual(dayEvents([overnight], addDays(DAY, 1), dayStart, addDays).timed.map(function (x) { return x.id; }), ['overnight']);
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
  assert.equal(rollDay(yesterday, '3day', yesterday, today).changed, true);
  assert.equal(rollDay(yesterday, 'week', yesterday, today).changed, true);
  assert.equal(rollDay(new Date(2027, 0, 4), 'week', yesterday, today).changed, false);
  assert.equal(rollDay(yesterday, 'upcoming', yesterday, today).changed, true);
});
