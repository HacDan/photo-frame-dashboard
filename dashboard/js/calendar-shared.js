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
