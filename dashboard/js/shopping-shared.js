// Shared shopping-list helpers for the frame and the phone page.
// The server owns the list. Every screen reads and changes it through /api/shopping.
import { AREAS, normalizeAreas } from '../server/shopping-areas.mjs';
export { AREAS, normalizeAreas };

export var MAX_QTY = 99;

// Common items and name suggestions. The frame and the phone page share these lists.
export var USUALS = ['Milk 2%', 'Eggs', 'Bananas', 'Bread', 'Apples', 'Coffee beans', 'Greek yogurt', 'Cheddar', 'Butter', 'Baby spinach', 'Chicken thighs', 'Paper towels'];
export var CATALOG = [
  ['Apples', 'Produce'], ['Avocados', 'Produce'], ['Bananas', 'Produce'], ['Baby spinach', 'Produce'], ['Blueberries', 'Produce'],
  ['Broccoli', 'Produce'], ['Carrots', 'Produce'], ['Cucumber', 'Produce'], ['Garlic', 'Produce'], ['Grapes', 'Produce'],
  ['Lemons', 'Produce'], ['Limes', 'Produce'], ['Onions', 'Produce'], ['Potatoes', 'Produce'], ['Strawberries', 'Produce'],
  ['Tomatoes', 'Produce'], ['Bread', 'Bakery'], ['Bagels', 'Bakery'], ['Croissants', 'Bakery'], ['Sourdough loaf', 'Bakery'],
  ['Tortillas', 'Bakery'], ['Hamburger buns', 'Bakery'], ['Bacon', 'Meat & Fish'], ['Chicken breasts', 'Meat & Fish'],
  ['Chicken thighs', 'Meat & Fish'], ['Ground beef', 'Meat & Fish'], ['Salmon fillets', 'Meat & Fish'], ['Shrimp', 'Meat & Fish'],
  ['Butter', 'Dairy & Eggs'], ['Cheddar', 'Dairy & Eggs'], ['Cream cheese', 'Dairy & Eggs'], ['Eggs', 'Dairy & Eggs'],
  ['Greek yogurt', 'Dairy & Eggs'], ['Milk 2%', 'Dairy & Eggs'], ['Oat milk', 'Dairy & Eggs'], ['Parmesan', 'Dairy & Eggs'],
  ['Black beans', 'Pantry'], ['Cereal', 'Pantry'], ['Coffee beans', 'Pantry'], ['Flour', 'Pantry'], ['Honey', 'Pantry'],
  ['Maple syrup', 'Pantry'], ['Olive oil', 'Pantry'], ['Pasta sauce', 'Pantry'], ['Peanut butter', 'Pantry'], ['Rice', 'Pantry'],
  ['Rigatoni', 'Pantry'], ['Spaghetti', 'Pantry'], ['Sugar', 'Pantry'], ['Tea', 'Pantry'], ['Frozen peas', 'Frozen'],
  ['Frozen berries', 'Frozen'], ['Ice cream', 'Frozen'], ['Pizza', 'Frozen'], ['Waffles', 'Frozen'], ['Chips', 'Snacks'],
  ['Crackers', 'Snacks'], ['Dark chocolate', 'Snacks'], ['Goldfish crackers', 'Snacks'], ['Granola bars', 'Snacks'],
  ['Popcorn', 'Snacks'], ['Dish soap', 'Household'], ['Dishwasher pods', 'Household'], ['Garbage bags', 'Household'],
  ['Laundry detergent', 'Household'], ['Paper towels', 'Household'], ['Toilet paper', 'Household'], ['Toothpaste', 'Household']
];

export function catalogEntry(name) {
  var n = String(name == null ? '' : name).trim().toLowerCase();
  if (!n) return null;
  for (var i = 0; i < CATALOG.length; i++) {
    if (CATALOG[i][0].toLowerCase() === n) return CATALOG[i];
  }
  return null;
}

// Names that start with the query come first, then names that contain it.
export function catalogMatches(query, limit) {
  var q = String(query == null ? '' : query).trim().toLowerCase();
  if (!q) return [];
  var starts = [], rest = [];
  for (var i = 0; i < CATALOG.length; i++) {
    var at = CATALOG[i][0].toLowerCase().indexOf(q);
    if (at === 0) starts.push(CATALOG[i]);
    else if (at > 0) rest.push(CATALOG[i]);
  }
  return starts.concat(rest).slice(0, limit || 5);
}

export function categorize(name) {
  var n = String(name == null ? '' : name).toLowerCase();
  var hit = catalogEntry(n) ||
    CATALOG.filter(function (c) { var a = c[0].toLowerCase(); return a.indexOf(n) > -1 || n.indexOf(a) > -1; })[0] ||
    CATALOG.filter(function (c) { return n.split(/\s+/).some(function (w) { return w.length > 3 && c[0].toLowerCase().indexOf(w) > -1; }); })[0];
  return hit ? hit[1] : 'Other';
}

// Group items in store order. Items keep their order inside each area.
export function groupByArea(items, areas) {
  var order = normalizeAreas(areas);
  return order.map(function (area) {
    return {
      cat: area,
      items: items.filter(function (g) { return (g.cat || categorize(g.name)) === area; })
    };
  }).filter(function (group) { return group.items.length; });
}

export function escapeHTML(value) {
  return String(value == null ? '' : value).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}

export function stepQty(qty, delta) {
  return Math.max(1, Math.min(MAX_QTY, Number(qty) + Number(delta)));
}

export function shoppingError(error, where) {
  if (error && error.status === 401) {
    return 'Access key needed. Open the ' + (where || 'shopping') + ' link again.';
  }
  if (error && error.status) return error.message || 'Could not save the list.';
  return 'Could not reach the list. Check your connection and try again.';
}

// Keep the newest copy of the list. A slow read can arrive after a newer change,
// and the server's ISO time sorts as text.
export function mergeShopping(current, incoming) {
  if (!incoming || !Array.isArray(incoming.items)) return null;
  var updated = incoming.updated || null;
  if (current && current.updated && (!updated || updated < current.updated)) return null;
  var areas = Array.isArray(incoming.areas) && incoming.areas.length ? incoming.areas : (current && current.areas);
  var defaults = Array.isArray(incoming.defaultAreas) && incoming.defaultAreas.length
    ? incoming.defaultAreas
    : (current && current.defaultAreas);
  return {
    items: incoming.items,
    updated: updated,
    areas: normalizeAreas(areas),
    defaultAreas: normalizeAreas(defaults || areas)
  };
}

function byAdded(a, b) { return (b.addedAt || 0) - (a.addedAt || 0); }

export function sortActive(items) {
  return items.filter(function (g) { return !g.done; }).sort(byAdded);
}

export function sortChecked(items) {
  return items.filter(function (g) { return g.done; })
    .sort(function (a, b) { return (b.doneAt || 0) - (a.doneAt || 0); });
}

// Demo items have no addedAt, so fall back to list order (newest at the end).
export function newestOpen(items, count) {
  var open = items.filter(function (g) { return !g.done; });
  if (open.length && open.every(function (g) { return typeof g.addedAt === 'number'; })) open.sort(byAdded);
  else open.reverse();
  return open.slice(0, count);
}

export function createShoppingClient(headersFor, onData) {
  var chain = Promise.resolve();

  function request(method, body) {
    var opts = {
      method: method,
      cache: 'no-store',
      headers: headersFor(body ? { 'Content-Type': 'application/json' } : {})
    };
    if (body) opts.body = JSON.stringify(body);
    return fetch('/api/shopping', opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var error = new Error((data && data.error) || 'Could not reach the list.');
          error.status = res.status;
          throw error;
        }
        return data;
      });
    });
  }

  // Send changes one at a time, in order, so fast taps do not race each other.
  function mutate(body) {
    var run = function () {
      return request('POST', body).then(function (data) {
        if (onData) onData(data);
        return data;
      });
    };
    var next = chain.then(run, run);
    chain = next.catch(function () {});
    return next;
  }

  return {
    read: function () { return request('GET'); },
    add: function (name) { return mutate({ action: 'add', name: name }); },
    setDone: function (id, done) { return mutate({ action: 'set', id: id, done: done }); },
    // Send the step, not the total, so two phones pressing + both count.
    changeQty: function (id, delta) { return mutate({ action: 'set', id: id, delta: delta }); },
    clearDone: function () { return mutate({ action: 'clearDone' }); },
    restore: function (items) { return mutate({ action: 'restore', items: items }); },
    setAreas: function (areas) { return mutate({ action: 'setAreas', areas: areas }); }
  };
}
