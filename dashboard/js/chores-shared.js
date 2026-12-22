// Shared helpers for the live Chores tab. The server owns the chore list, stars,
// turns and history. The frame reads and changes them through /api/chores.
import { createJsonClient } from './api-client.js';

export function createChoresClient(headersFor, onData) {
  var client = createJsonClient('/api/chores', headersFor, onData, 'Could not reach the chore list.');
  return {
    read: client.read,
    setDone: function (id, done, by) {
      var body = { action: 'setDone', id: id, done: done };
      if (by) body.by = by;
      return client.mutate(body);
    },
    assign: function (id, assign) { return client.mutate({ action: 'assign', id: id, assign: assign }); }
  };
}

function cleanItem(item) {
  if (!item || typeof item !== 'object' || !item.id || !item.name) return null;
  var assign = item.assign === 'rotate' ? 'rotate' : (item.assign ? String(item.assign) : 'any');
  return {
    id: String(item.id),
    name: String(item.name),
    done: !!item.done,
    assign: assign,
    turn: item.turn ? String(item.turn) : null,
    doneBy: item.doneBy ? String(item.doneBy) : null,
    doneAt: item.doneAt || null,
    stars: Number(item.stars) > 0 ? Number(item.stars) : 0
  };
}

// Keep the newest copy of the chore view. A slow read must not replace a newer tap.
export function applyChores(current, incoming) {
  if (!incoming || !Array.isArray(incoming.items)) return null;
  var updated = incoming.updated || null;
  if (current && current.updated && (!updated || updated < current.updated)) return null;
  var items = incoming.items.map(cleanItem).filter(Boolean);
  var stars = {};
  if (incoming.stars && typeof incoming.stars === 'object' && !Array.isArray(incoming.stars)) {
    Object.keys(incoming.stars).forEach(function (id) {
      var n = Number(incoming.stars[id]);
      stars[id] = Number.isFinite(n) && n > 0 ? n : 0;
    });
  }
  var week = (Array.isArray(incoming.week) ? incoming.week : []).filter(function (day) {
    return day && typeof day === 'object' && day.date;
  }).map(function (day) {
    var row = {};
    if (day.stars && typeof day.stars === 'object' && !Array.isArray(day.stars)) {
      Object.keys(day.stars).forEach(function (id) {
        var n = Number(day.stars[id]);
        row[id] = Number.isFinite(n) && n > 0 ? n : 0;
      });
    }
    return { date: String(day.date), stars: row };
  });
  return {
    available: incoming.available !== false,
    entity_id: String(incoming.entity_id || ''),
    today: String(incoming.today || ''),
    items: items,
    stars: stars,
    week: week,
    count: items.length,
    doneCount: items.filter(function (item) { return item.done; }).length,
    updated: updated
  };
}

// Pick a simple picture for a chore from its name, so Home Assistant names need no emoji.
export function choreEmoji(name) {
  var text = String(name == null ? '' : name).toLowerCase();
  var rules = [
    [/bed|sheet|blanket|pillow/, '🛏️'],
    [/dish|plate|kitchen|counter|table/, '🍽️'],
    [/dog|cat|pet|feed|litter|walk/, '🐕'],
    [/trash|garbage|recycl|curb|bin/, '🗑️'],
    [/laundry|wash|fold|clothes|towel/, '🧺'],
    [/vacuum|sweep|mop|floor|tidy|clean|pick up|living room|room/, '🧹'],
    [/toy|playroom|play room/, '🧸'],
    [/homework|backpack|school|read/, '🎒'],
    [/teeth|tooth|brush|floss/, '🪥'],
    [/bath|shower/, '🛁'],
    [/plant|garden/, '🪴'],
    [/cook|dinner|lunch|breakfast|prep/, '🍳'],
    [/mail|letter|package/, '📬'],
    [/car|van|garage/, '🚗']
  ];
  for (var i = 0; i < rules.length; i++) {
    if (rules[i][0].test(text)) return rules[i][1];
  }
  return '📋';
}

export function choresError(error) {
  if (error && error.status === 401) return 'Access key needed. Open the frame link again.';
  if (error && error.status) return error.message || 'Could not save the chores.';
  return 'Could not reach the chores. Check your connection and try again.';
}
