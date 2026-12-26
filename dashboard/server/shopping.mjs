// The shared shopping list uses Home Assistant's built-in Shopping list (todo.shopping_list).
// Home Assistant stores item names and checked state. This module stores dashboard extras
// (quantity, store and timestamps) in HOMEHQ_STATE_DIR/shopping-qty.json, keyed by the Home
// Assistant item uid, and each store's area order in shopping-areas.json.
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanAreas } from './shopping-areas.mjs';
import { STORES, DEFAULT_STORE, storeById, cleanStoreId } from './shopping-stores.mjs';
import {
  isPlainObject, cleanLine, cleanTime, nextStamp, writeFileAtomic, createListQueue,
  createDebounced, readHaTodoItems, callHaTodo,
} from './list-support.mjs';

const ENTITY = 'todo.shopping_list';
const MAX_ITEMS = 300;
const MAX_QTY = 99;
const READ_TTL_MS = 2500;

export async function createShopping({ stateDir, areas, ha, badRequest, onChange }) {
  // The config file sets the default order. A saved household order wins over it.
  const areaConfig = cleanAreas(areas);
  if (areaConfig.ignored.length) {
    console.warn('[home] Shopping areas: ignored ' + areaConfig.ignored.map((name) => JSON.stringify(name)).join(', '));
  }
  const DEFAULT_AREAS = areaConfig.order;
  const META_FILE = join(stateDir, 'shopping-qty.json');
  const AREAS_FILE = join(stateDir, 'shopping-areas.json');
  const queue = createListQueue();
  const shopping = { items: [], updated: null };
  // Every store starts with the config order. Saved per-store orders override it.
  const areasByStore = {};
  for (const store of STORES) areasByStore[store.id] = DEFAULT_AREAS.slice();
  let shoppingMeta = {};
  let metaWrite = Promise.resolve();
  let syncAt = 0;
  let syncError = '';

  function cleanItemName(value) {
    return cleanLine(value, 80);
  }

  function displayItemName(value) {
    const name = cleanItemName(value);
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : '';
  }

  function cleanQty(value) {
    const qty = Number(value);
    return Number.isFinite(qty) ? Math.min(MAX_QTY, Math.max(1, Math.round(qty))) : 1;
  }

  function validShoppingMeta(raw) {
    const out = {};
    if (!isPlainObject(raw)) return out;
    const items = isPlainObject(raw.items) ? raw.items : {};
    for (const [id, value] of Object.entries(items)) {
      if (!/^[A-Za-z0-9._:-]{1,120}$/.test(id) || !isPlainObject(value)) continue;
      const doneAt = cleanTime(value.doneAt);
      out[id] = {
        qty: cleanQty(value.qty),
        addedAt: cleanTime(value.addedAt) || Date.now(),
        doneAt: doneAt || null,
        store: cleanStoreId(value.store, DEFAULT_STORE),
      };
    }
    return out;
  }

  function shoppingItemView(item) {
    return {
      id: item.id, name: item.name, qty: item.qty, done: item.done, addedAt: item.addedAt, doneAt: item.doneAt,
      store: cleanStoreId(item.store, DEFAULT_STORE),
    };
  }

  function shoppingStoreView(store) {
    return {
      id: store.id,
      name: store.name,
      place: store.place || '',
      areas: areasByStore[store.id] || DEFAULT_AREAS,
      defaultAreas: DEFAULT_AREAS,
    };
  }

  function shoppingView() {
    return {
      items: shopping.items.map(shoppingItemView),
      updated: shopping.updated,
      stores: STORES.map(shoppingStoreView),
    };
  }

  // Quantities are dashboard-only, so they live in a small local sidecar file. Keep the
  // file keyed by the Home Assistant item uid, and prune keys when items leave the list.
  try {
    shoppingMeta = validShoppingMeta(JSON.parse(await readFile(META_FILE, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[home] Shopping quantities: ' + error.message);
  }

  // Version 1 held one order for the main store; version 2 holds one order per store.
  try {
    const saved = JSON.parse(await readFile(AREAS_FILE, 'utf8'));
    let savedStores = null;
    if (Array.isArray(saved)) savedStores = { [DEFAULT_STORE]: saved };
    else if (saved && Array.isArray(saved.areas)) savedStores = { [DEFAULT_STORE]: saved.areas };
    else if (saved && saved.stores && typeof saved.stores === 'object' && !Array.isArray(saved.stores)) savedStores = saved.stores;
    if (!savedStores) throw new Error('Expected saved store orders.');
    for (const [rawId, list] of Object.entries(savedStores)) {
      const store = storeById(rawId);
      if (!store) {
        console.warn('[home] Shopping store order: ignored store ' + JSON.stringify(rawId));
        continue;
      }
      const cleaned = cleanAreas(list);
      if (cleaned.ignored.length) {
        console.warn('[home] Shopping store order: ignored ' + cleaned.ignored.map((name) => JSON.stringify(name)).join(', '));
      }
      if (!cleaned.matched) throw new Error('No known store areas for ' + store.id + '.');
      areasByStore[store.id] = cleaned.order;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[home] Shopping store order: ' + error.message);
  }

  function shoppingMetaKey(meta) {
    return Object.keys(meta).sort().map((id) => [id, meta[id].qty, meta[id].addedAt, meta[id].doneAt, meta[id].store]);
  }

  function shoppingItemsKey(items) {
    return JSON.stringify(items.map((item) => [item.id, item.name, item.qty, item.done, item.addedAt, item.doneAt, item.store]));
  }

  function saveShoppingMeta() {
    const text = JSON.stringify({ version: 1, items: shoppingMeta }, null, 2) + '\n';
    const run = metaWrite.catch(() => {}).then(() => writeFileAtomic(META_FILE, text));
    metaWrite = run.catch(() => {});
    return run;
  }

  async function saveShoppingMetaSafe() {
    try {
      await saveShoppingMeta();
    } catch (error) {
      console.warn('[home] Shopping quantities: ' + error.message);
    }
  }

  function shoppingAreaOverrides() {
    const stores = {};
    for (const store of STORES) {
      const order = areasByStore[store.id] || DEFAULT_AREAS;
      if (order.join('|') !== DEFAULT_AREAS.join('|')) stores[store.id] = order;
    }
    return stores;
  }

  async function writeShoppingAreas() {
    const stores = shoppingAreaOverrides();
    if (!Object.keys(stores).length) {
      await rm(AREAS_FILE, { force: true });
      return;
    }
    await writeFileAtomic(AREAS_FILE, JSON.stringify({ version: 2, stores }, null, 2) + '\n');
  }

  // Change one saved item field and put the old value back if the save fails.
  async function saveShoppingMetaPatch(item, patch) {
    const beforeItem = {};
    for (const key of Object.keys(patch)) beforeItem[key] = item[key];
    const beforeMeta = shoppingMeta[item.id] ? Object.assign({}, shoppingMeta[item.id]) : null;
    const base = beforeMeta || { qty: item.qty, addedAt: item.addedAt, doneAt: item.doneAt || null, store: cleanStoreId(item.store, DEFAULT_STORE) };
    shoppingMeta[item.id] = Object.assign({}, base, patch);
    Object.assign(item, patch);
    try {
      await saveShoppingMeta();
    } catch (error) {
      Object.assign(item, beforeItem);
      if (beforeMeta) shoppingMeta[item.id] = beforeMeta;
      else delete shoppingMeta[item.id];
      throw error;
    }
  }

  function missingShoppingItem() {
    const error = new Error('That item is no longer on the list.');
    error.status = 404;
    return error;
  }

  function noteError(error) {
    const message = error && error.message ? error.message : String(error);
    if (message !== syncError) {
      syncError = message;
      console.warn('[home] Shopping list: ' + message);
    }
  }

  function finishShopping(extra) {
    shopping.updated = nextStamp(shopping.updated);
    const view = shoppingView();
    onChange(view);
    return Object.assign({}, view, extra || {});
  }

  function haTodo(service, data, label) {
    return callHaTodo(ha, ENTITY, service, data, label || 'shopping');
  }

  function fetchHaShoppingItems() {
    return readHaTodoItems(ha, ENTITY, cleanItemName, MAX_ITEMS,
      ENTITY + ' was not found in Home Assistant. Add the Shopping list integration.');
  }

  // Merge Home Assistant names and checked state with local quantities and timestamps.
  function mergeHaShopping(haItems, previousItems, previousMeta, now) {
    const prevById = new Map((previousItems || []).map((item) => [item.id, item]));
    const nextMeta = {};
    const items = haItems.map((haItem) => {
      const prev = prevById.get(haItem.id);
      const old = previousMeta[haItem.id];
      const qty = old ? cleanQty(old.qty) : (prev ? prev.qty : 1);
      let addedAt = old ? (cleanTime(old.addedAt) || now) : (prev ? prev.addedAt : now);
      let doneAt = old && cleanTime(old.doneAt) ? cleanTime(old.doneAt) : (prev && prev.done && prev.doneAt ? prev.doneAt : null);
      const store = cleanStoreId(old && old.store, cleanStoreId(prev && prev.store, DEFAULT_STORE));
      if (haItem.done) {
        if (!doneAt) doneAt = now;
      } else {
        doneAt = null;
        if (prev && prev.done) addedAt = now;
      }
      nextMeta[haItem.id] = { qty, addedAt, doneAt, store };
      return { id: haItem.id, name: haItem.name, qty, done: haItem.done, addedAt, doneAt, store };
    });
    return { items, meta: nextMeta };
  }

  async function syncShoppingLocked(options = {}) {
    const haItems = await fetchHaShoppingItems();
    syncAt = Date.now();
    syncError = '';
    const merged = mergeHaShopping(haItems, shopping.items, shoppingMeta, Date.now());
    const itemsChanged = shoppingItemsKey(merged.items) !== shoppingItemsKey(shopping.items);
    const metaChanged = JSON.stringify(shoppingMetaKey(merged.meta)) !== JSON.stringify(shoppingMetaKey(shoppingMeta));
    shopping.items = merged.items;
    shoppingMeta = merged.meta;
    // Save after any real list change. Revived and restored items seed metadata before
    // this sync, so an item change also needs a save.
    if (itemsChanged || metaChanged) await saveShoppingMetaSafe();
    if (!itemsChanged) return false;
    if (options.announce === false) return true;
    finishShopping();
    return true;
  }

  async function applyShopping(body) {
    if (!isPlainObject(body)) throw badRequest('Bad shopping request');
    const action = String(body.action || '');
    if (!['add', 'set', 'clearDone', 'restore', 'setAreas', 'setStore'].includes(action)) throw badRequest('Unknown shopping action');
    if (action === 'setAreas') {
      const targetStore = storeById(body.store == null ? DEFAULT_STORE : body.store);
      if (!targetStore) throw badRequest('Choose a store.');
      if (!Array.isArray(body.areas)) throw badRequest('Send the store areas as a list.');
      const cleaned = cleanAreas(body.areas);
      if (cleaned.ignored.length) throw badRequest('Unknown store area: ' + cleaned.ignored[0]);
      if (!cleaned.matched) throw badRequest('Choose at least one store area.');
      const before = areasByStore[targetStore.id];
      areasByStore[targetStore.id] = cleaned.order;
      try {
        await writeShoppingAreas();
      } catch (error) {
        areasByStore[targetStore.id] = before;
        console.warn('[home] Shopping store order: ' + error.message);
        const failed = new Error('Could not save the store order.');
        failed.status = 500;
        throw failed;
      }
      return finishShopping();
    }
    if (action === 'add' && !cleanItemName(body.name)) throw badRequest('Type an item name.');
    if (action === 'add' && body.store != null && !storeById(body.store)) throw badRequest('Choose a store.');
    if (action === 'clearDone' && body.store != null && !storeById(body.store)) throw badRequest('Choose a store.');
    if (action === 'setStore') {
      if (!body.id) throw badRequest('Missing item.');
      if (!storeById(body.store)) throw badRequest('Choose a store.');
    }
    if (action === 'restore' && !Array.isArray(body.items)) throw badRequest('Missing items to restore');
    const hasQty = body.qty != null;
    const hasDelta = body.delta != null;
    if (action === 'set') {
      if (hasQty && hasDelta) throw badRequest('Bad item amount');
      if (typeof body.done !== 'boolean' && !hasQty && !hasDelta) throw badRequest('Missing item change');
      if (hasQty) {
        const qty = Number(body.qty);
        if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw badRequest('Bad item amount');
      }
      if (hasDelta) {
        const delta = Number(body.delta);
        if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > MAX_QTY) throw badRequest('Bad item amount');
      }
    }
    // Start from the latest Home Assistant list before reading or changing an item.
    await syncShoppingLocked({ announce: true });

    if (action === 'add') {
      const typed = cleanItemName(body.name);
      const key = typed.toLowerCase();
      const storeId = cleanStoreId(body.store, DEFAULT_STORE);
      let item = shopping.items.find((x) => !x.done && x.name.toLowerCase() === key && x.store === storeId);
      if (item) {
        if (item.qty >= MAX_QTY) throw badRequest('That item is already at the maximum amount.');
        await saveShoppingMetaPatch(item, { qty: item.qty + 1 });
        return finishShopping({ item: shoppingItemView(item) });
      }
      item = shopping.items.find((x) => x.done && x.name.toLowerCase() === key && x.store === storeId);
      if (item) {
        const beforeMeta = shoppingMeta[item.id];
        shoppingMeta[item.id] = { qty: 1, addedAt: Date.now(), doneAt: null, store: storeId };
        let wrote = false;
        try {
          await haTodo('update_item', { item: item.id, status: 'needs_action' });
          wrote = true;
          await syncShoppingLocked({ announce: false });
        } catch (error) {
          if (!wrote) {
            if (beforeMeta) shoppingMeta[item.id] = beforeMeta;
            else delete shoppingMeta[item.id];
          }
          throw error;
        }
        const revived = shopping.items.find((x) => x.id === item.id);
        return finishShopping({ item: revived ? shoppingItemView(revived) : null });
      }
      if (shopping.items.length >= MAX_ITEMS) throw badRequest('The list is full. Clear checked items first.');
      const beforeIds = new Set(shopping.items.map((x) => x.id));
      await haTodo('add_item', { item: displayItemName(typed) });
      await syncShoppingLocked({ announce: false });
      const added = shopping.items.find((x) => !beforeIds.has(x.id)) ||
        shopping.items.find((x) => !x.done && x.name.toLowerCase() === key && x.store === storeId);
      if (added && added.store !== storeId) {
        const meta = shoppingMeta[added.id] || { qty: 1, addedAt: added.addedAt, doneAt: added.doneAt || null };
        shoppingMeta[added.id] = Object.assign({}, meta, { store: storeId });
        added.store = storeId;
        await saveShoppingMetaSafe();
      }
      return finishShopping({ item: added ? shoppingItemView(added) : null });
    }

    if (action === 'set') {
      const item = shopping.items.find((x) => x.id === String(body.id || ''));
      if (!item) throw missingShoppingItem();
      let qtyNext = null;
      if (hasDelta) qtyNext = Math.min(MAX_QTY, Math.max(1, item.qty + Number(body.delta)));
      else if (hasQty) qtyNext = Number(body.qty);
      let changed = false;
      if (typeof body.done === 'boolean' && item.done !== body.done) {
        await haTodo('update_item', { item: item.id, status: body.done ? 'completed' : 'needs_action' });
        await syncShoppingLocked({ announce: false });
        changed = true;
      }
      const current = shopping.items.find((x) => x.id === item.id);
      if (!current) throw missingShoppingItem();
      if (qtyNext != null && current.qty !== qtyNext) {
        await saveShoppingMetaPatch(current, { qty: qtyNext });
        changed = true;
      }
      if (!changed) return Object.assign({}, shoppingView(), { item: shoppingItemView(current) });
      return finishShopping({ item: shoppingItemView(current) });
    }

    if (action === 'clearDone') {
      const scopeStore = body.store == null ? null : cleanStoreId(body.store, null);
      const gone = shopping.items.filter((x) => x.done && (!scopeStore || x.store === scopeStore));
      if (!gone.length) return Object.assign({}, shoppingView(), { cleared: [] });
      const cleared = gone.map(shoppingItemView);
      if (scopeStore) {
        for (const item of gone) await haTodo('remove_item', { item: item.id });
      } else {
        await haTodo('remove_completed_items', {});
      }
      await syncShoppingLocked({ announce: false });
      return finishShopping({ cleared });
    }

    if (action === 'restore') {
      let restored = 0;
      const toAdd = [];
      for (const raw of body.items.slice(0, MAX_ITEMS)) {
        if (!isPlainObject(raw)) continue;
        const name = cleanItemName(raw.name);
        if (!name) continue;
        const key = name.toLowerCase();
        const qty = cleanQty(raw.qty);
        const doneAt = cleanTime(raw.doneAt) || Date.now();
        const addedAt = cleanTime(raw.addedAt) || Date.now();
        const store = cleanStoreId(raw.store, DEFAULT_STORE);
        const active = shopping.items.find((x) => !x.done && x.name.toLowerCase() === key && x.store === store);
        if (active) {
          await saveShoppingMetaPatch(active, { qty: Math.min(MAX_QTY, active.qty + qty) });
          restored += 1;
          continue;
        }
        if (shopping.items.length + toAdd.length >= MAX_ITEMS) break;
        toAdd.push({ name, qty, addedAt, doneAt, store });
      }
      // Add one at a time so each restored item gets the correct uid, even when two
      // stores had the same checked name.
      let addedCount = 0;
      for (const entry of toAdd) {
        const beforeIds = new Set(shopping.items.map((x) => x.id));
        await haTodo('add_item', { item: entry.name });
        await syncShoppingLocked({ announce: false });
        const item = shopping.items.find((x) => !beforeIds.has(x.id) && x.name.toLowerCase() === entry.name.toLowerCase());
        if (!item) continue;
        await haTodo('update_item', { item: item.id, status: 'completed' });
        shoppingMeta[item.id] = {
          qty: entry.qty, addedAt: entry.addedAt, doneAt: entry.doneAt, store: entry.store,
        };
        item.store = entry.store;
        addedCount += 1;
      }
      if (addedCount) {
        await syncShoppingLocked({ announce: false });
        restored += addedCount;
      }
      if (!restored) return Object.assign({}, shoppingView(), { restored: 0 });
      return finishShopping({ restored });
    }

    if (action === 'setStore') {
      const item = shopping.items.find((x) => x.id === String(body.id || ''));
      if (!item) throw missingShoppingItem();
      const targetStore = storeById(body.store);
      if (!targetStore) throw badRequest('Choose a store.');
      if (item.store === targetStore.id) return Object.assign({}, shoppingView(), { item: shoppingItemView(item) });
      try {
        await saveShoppingMetaPatch(item, { store: targetStore.id });
      } catch (error) {
        console.warn('[home] Shopping item store: ' + error.message);
        const failed = new Error('Could not save the item.');
        failed.status = 500;
        throw failed;
      }
      return finishShopping({ item: shoppingItemView(item) });
    }

    throw badRequest('Unknown shopping action');
  }

  function changeShopping(body) {
    return queue.change(applyShopping, body);
  }

  function refreshShoppingFromHA(options = {}) {
    return queue.refresh(syncShoppingLocked, () => syncAt, options);
  }

  function refreshRead(options = {}) {
    const throttleMs = Number(options && options.throttleMs);
    return refreshShoppingFromHA({
      throttleMs: Number.isFinite(throttleMs) && throttleMs > 0 ? throttleMs : READ_TTL_MS,
    });
  }

  const queueRefresh = createDebounced(() => {
    refreshShoppingFromHA({ force: true }).catch(noteError);
  }, 120);

  return {
    view: shoppingView,
    change: changeShopping,
    refresh: refreshShoppingFromHA,
    refreshRead,
    queueRefresh,
    noteError,
  };
}
