// Shared shopping-list helpers for the frame and the phone page.
// The server owns the list. Every screen reads and changes it through /api/shopping.
import { AREAS, normalizeAreas } from '../server/shopping-areas.mjs';
import { STORES, DEFAULT_STORE } from '../server/shopping-stores.mjs';
import { createJsonClient } from './api-client.js';
export { AREAS, normalizeAreas, STORES, DEFAULT_STORE };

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

function normalizeStoreView(store) {
  if (!store || typeof store !== 'object') return null;
  var id = String(store.id || '');
  if (!id) return null;
  var areas = normalizeAreas(store.areas);
  var defaults = Array.isArray(store.defaultAreas) && store.defaultAreas.length ? store.defaultAreas : store.areas;
  return {
    id: id,
    name: String(store.name || id),
    place: String(store.place || ''),
    areas: areas,
    defaultAreas: normalizeAreas(defaults || areas)
  };
}

function fallbackStores() {
  return STORES.map(function (store) {
    return { id: store.id, name: store.name, place: store.place || '', areas: normalizeAreas(AREAS), defaultAreas: normalizeAreas(AREAS) };
  });
}

function normalizeStores(list) {
  var out = [];
  (Array.isArray(list) ? list : []).forEach(function (store) {
    var view = normalizeStoreView(store);
    if (view && !out.some(function (x) { return x.id === view.id; })) out.push(view);
  });
  return out.length ? out : fallbackStores();
}

// Keep the newest copy of the list. A slow read can arrive after a newer change,
// and the server's ISO time sorts as text.
export function mergeShopping(current, incoming) {
  if (!incoming || !Array.isArray(incoming.items)) return null;
  var updated = incoming.updated || null;
  if (current && current.updated && (!updated || updated < current.updated)) return null;
  var stores = Array.isArray(incoming.stores) && incoming.stores.length
    ? normalizeStores(incoming.stores)
    : normalizeStores(current && current.stores);
  return { items: incoming.items, updated: updated, stores: stores };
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
  var client = createJsonClient('/api/shopping', headersFor, onData);
  return {
    read: client.read,
    add: function (name, store) { return client.mutate({ action: 'add', name: name, store: store || DEFAULT_STORE }); },
    setDone: function (id, done) { return client.mutate({ action: 'set', id: id, done: done }); },
    // Send the step, not the total, so two phones pressing + both count.
    changeQty: function (id, delta) { return client.mutate({ action: 'set', id: id, delta: delta }); },
    clearDone: function (store) { return client.mutate({ action: 'clearDone', store: store || undefined }); },
    restore: function (items) { return client.mutate({ action: 'restore', items: items }); },
    setAreas: function (areas, store) { return client.mutate({ action: 'setAreas', areas: areas, store: store || DEFAULT_STORE }); },
    setStore: function (id, store) { return client.mutate({ action: 'setStore', id: id, store: store }); }
  };
}
