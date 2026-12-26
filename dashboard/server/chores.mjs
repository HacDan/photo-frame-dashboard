// The live Chores tab uses Home Assistant's todo list (todo.chores by default, kept in
// sync with input_text.chores by the household automation). This module stores assignments,
// stars, turns and completion history in a state file.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isPlainObject, cleanLine, cleanTime, nextStamp, writeFileAtomic, createListQueue,
  createDebounced, readHaTodoItems, callHaTodo,
} from './list-support.mjs';

const MAX_ITEMS = 100;
const READ_TTL_MS = 2500;
const HISTORY_DAYS = 120;
const STAR_VALUE = 1;

export async function createChores({ stateDir, getEntity, getTimeZone, getPersonIds, dayParts, ha, badRequest, onChange }) {
  const FILE = join(stateDir, 'chores.json');
  const chores = {
    items: [],
    assignments: {},
    rotation: {},
    stars: {},
    history: {},
    done: {},
    updated: null,
    available: false,
  };
  const queue = createListQueue();
  let syncAt = 0;
  let syncError = '';
  let writeQueue = Promise.resolve();

  function cleanChoreName(value) {
    return cleanLine(value, 120);
  }

  function choreKey(name) {
    return cleanChoreName(name).toLowerCase();
  }

  function cleanStarCount(value) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n > 0 ? Math.min(100000, n) : 0;
  }

  function choreDay(date = new Date()) {
    const p = dayParts(date, getTimeZone());
    return p.y + '-' + String(p.m).padStart(2, '0') + '-' + String(p.d).padStart(2, '0');
  }

  function validChoreDay(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : '';
  }

  function choreWeek(today) {
    const base = new Date(today + 'T12:00:00Z');
    if (!Number.isFinite(+base)) return [];
    const dow = (base.getUTCDay() + 6) % 7;
    const monday = new Date(base);
    monday.setUTCDate(base.getUTCDate() - dow);
    const out = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setUTCDate(monday.getUTCDate() + i);
      const date = d.toISOString().slice(0, 10);
      out.push({ date, stars: Object.assign({}, chores.history[date] || {}) });
    }
    return out;
  }

  function pruneChoreHistory(today) {
    const base = new Date(today + 'T12:00:00Z');
    if (!Number.isFinite(+base)) return false;
    const cutoff = new Date(base);
    cutoff.setUTCDate(base.getUTCDate() - HISTORY_DAYS);
    const min = cutoff.toISOString().slice(0, 10);
    let changed = false;
    for (const day of Object.keys(chores.history)) {
      if (day < min) { delete chores.history[day]; changed = true; }
    }
    for (const key of Object.keys(chores.done)) {
      const rec = chores.done[key];
      if (!rec || !validChoreDay(rec.day) || rec.day < min) { delete chores.done[key]; changed = true; }
    }
    return changed;
  }

  function validChoresState(raw) {
    const ids = new Set(getPersonIds());
    const out = { assignments: {}, rotation: {}, stars: {}, history: {}, done: {}, updated: null };
    if (!isPlainObject(raw)) return out;
    if (typeof raw.updated === 'string' && raw.updated) out.updated = raw.updated;
    for (const [rawKey, value] of Object.entries(isPlainObject(raw.assignments) ? raw.assignments : {})) {
      const key = choreKey(rawKey);
      if (!key) continue;
      if (value === 'rotate') out.assignments[key] = 'rotate';
      else if (ids.has(String(value))) out.assignments[key] = String(value);
    }
    for (const [rawKey, value] of Object.entries(isPlainObject(raw.rotation) ? raw.rotation : {})) {
      const key = choreKey(rawKey);
      const n = Number(value);
      if (!key || !ids.size || !Number.isInteger(n) || n < 0) continue;
      out.rotation[key] = n % ids.size;
    }
    for (const [id, value] of Object.entries(isPlainObject(raw.stars) ? raw.stars : {})) {
      if (!ids.has(id)) continue;
      const n = cleanStarCount(value);
      if (n) out.stars[id] = n;
    }
    for (const [day, row] of Object.entries(isPlainObject(raw.history) ? raw.history : {})) {
      if (!validChoreDay(day) || !isPlainObject(row)) continue;
      const clean = {};
      for (const [id, value] of Object.entries(row)) {
        if (!ids.has(id)) continue;
        const n = cleanStarCount(value);
        if (n) clean[id] = n;
      }
      if (Object.keys(clean).length) out.history[day] = clean;
    }
    for (const [rawKey, rec] of Object.entries(isPlainObject(raw.done) ? raw.done : {})) {
      const key = choreKey(rawKey);
      if (!key || !isPlainObject(rec)) continue;
      const day = validChoreDay(rec.day);
      if (!day) continue;
      const by = ids.has(String(rec.by)) ? String(rec.by) : null;
      out.done[key] = { day, by, stars: by ? cleanStarCount(rec.stars) : 0, at: cleanTime(rec.at) || Date.now(), rotate: rec.rotate === true };
    }
    return out;
  }

  // Keep an independent copy so a failed save can put the live state back.
  function choresStateSnapshot() {
    return JSON.parse(JSON.stringify({
      assignments: chores.assignments,
      rotation: chores.rotation,
      stars: chores.stars,
      history: chores.history,
      done: chores.done,
    }));
  }

  function restoreChoresSnapshot(snap) {
    chores.assignments = snap.assignments || {};
    chores.rotation = snap.rotation || {};
    chores.stars = snap.stars || {};
    chores.history = snap.history || {};
    chores.done = snap.done || {};
  }

  function saveChoresState() {
    const text = JSON.stringify({
      version: 1,
      assignments: chores.assignments,
      rotation: chores.rotation,
      stars: chores.stars,
      history: chores.history,
      done: chores.done,
      updated: chores.updated,
    }, null, 2) + '\n';
    const run = writeQueue.catch(() => {}).then(() => writeFileAtomic(FILE, text));
    writeQueue = run.catch(() => {});
    return run;
  }

  // Save a chore change, or put the live state and item checkbox back if the save fails.
  async function saveChoresChange(backup, rollback) {
    try {
      await saveChoresState();
    } catch (error) {
      restoreChoresSnapshot(backup);
      if (rollback) rollback();
      console.warn('[home] Chores state: ' + error.message);
      const failed = new Error('Could not save the chores.');
      failed.status = 500;
      throw failed;
    }
  }

  // Put the local state and saved file back when Home Assistant rejects the change.
  async function revertChoresChange(backup, rollback) {
    restoreChoresSnapshot(backup);
    if (rollback) rollback();
    try {
      await saveChoresState();
    } catch (error) {
      console.warn('[home] Chores revert: ' + error.message);
    }
  }

  try {
    const saved = validChoresState(JSON.parse(await readFile(FILE, 'utf8')));
    chores.assignments = saved.assignments;
    chores.rotation = saved.rotation;
    chores.stars = saved.stars;
    chores.history = saved.history;
    chores.done = saved.done;
    chores.updated = saved.updated;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[home] Chores state: ' + error.message);
  }

  function choreAssignValue(key) {
    const value = chores.assignments[key];
    if (value === 'rotate') return 'rotate';
    return getPersonIds().includes(value) ? value : 'any';
  }

  function choreTurn(key) {
    const people = getPersonIds();
    if (!people.length) return null;
    const index = ((chores.rotation[key] || 0) % people.length + people.length) % people.length;
    return people[index];
  }

  function advanceRotation(key) {
    const people = getPersonIds();
    if (!people.length) return;
    chores.rotation[key] = ((chores.rotation[key] || 0) + 1) % people.length;
  }

  function earnerFor(key, assign, people) {
    if (assign === 'rotate') return choreTurn(key);
    if (assign === 'any') return null;
    return people.includes(assign) ? assign : null;
  }

  function addChoreStars(by, day, amount) {
    if (!by || !amount) return;
    const total = Math.max(0, (chores.stars[by] || 0) + amount);
    if (total) chores.stars[by] = total;
    else delete chores.stars[by];
    if (!chores.history[day]) chores.history[day] = {};
    const daily = Math.max(0, (chores.history[day][by] || 0) + amount);
    if (daily) chores.history[day][by] = daily;
    else delete chores.history[day][by];
    if (!Object.keys(chores.history[day]).length) delete chores.history[day];
  }

  function completeChoreRecord(key, today, by, rotate) {
    chores.done[key] = {
      day: today, by: by || null, stars: by ? STAR_VALUE : 0, at: Date.now(), rotate: rotate === true,
    };
    if (by) addChoreStars(by, today, STAR_VALUE);
  }

  // Undo a completion. Stars come back only for today's record; old history stays.
  // Turn order rolls back only when the completion came from Take turns, so changing a
  // completed person chore to Take turns and unchecking it keeps the fresh turn order.
  function revokeChoreRecord(key, rec, today = choreDay()) {
    if (!rec) return;
    if (rec.day === today && rec.by && rec.stars) {
      addChoreStars(rec.by, rec.day, -rec.stars);
      if (rec.rotate === true && choreAssignValue(key) === 'rotate') {
        const index = getPersonIds().indexOf(rec.by);
        if (index >= 0) chores.rotation[key] = index;
      }
    }
    delete chores.done[key];
  }

  function choreItemView(item, today) {
    const key = choreKey(item.name);
    const rec = chores.done[key] && chores.done[key].day === today ? chores.done[key] : null;
    const assign = choreAssignValue(key);
    const done = !!item.done && !!rec;
    return {
      id: item.id,
      name: item.name,
      done,
      assign,
      turn: assign === 'rotate' ? choreTurn(key) : null,
      doneBy: done ? rec.by : null,
      doneAt: done ? rec.at : null,
      stars: done ? rec.stars : 0,
    };
  }

  function choresStableView() {
    const today = choreDay();
    const items = chores.items.map((item) => choreItemView(item, today));
    const stars = {};
    for (const id of getPersonIds()) stars[id] = chores.stars[id] || 0;
    return {
      available: chores.available,
      entity_id: getEntity(),
      today,
      items,
      stars,
      week: choreWeek(today),
      count: items.length,
      doneCount: items.filter((item) => item.done).length,
    };
  }

  function choresView() {
    return Object.assign({ updated: chores.updated }, choresStableView());
  }

  function finishChores(extra) {
    chores.updated = nextStamp(chores.updated);
    const view = choresView();
    onChange(view);
    return Object.assign({}, view, extra || {});
  }

  function noteError(error) {
    const message = error && error.message ? error.message : String(error);
    if (message !== syncError) {
      syncError = message;
      console.warn('[home] Chores list: ' + message);
    }
  }

  function choreItemsKey(items) {
    return JSON.stringify(items.map((item) => [item.id, item.name, item.done]));
  }

  function haTodo(service, data) {
    return callHaTodo(ha, getEntity(), service, data, 'chores');
  }

  function fetchHaChores() {
    const entity = getEntity();
    return readHaTodoItems(ha, entity, cleanChoreName, MAX_ITEMS, entity + ' was not found in Home Assistant.');
  }

  // Sync with Home Assistant: start a fresh list each day, record completions made in
  // Home Assistant, and apply undo when a checkbox is cleared there.
  async function syncChoresLocked(options = {}) {
    const rawItems = await fetchHaChores();
    syncAt = Date.now();
    syncError = '';
    const today = choreDay();
    const people = getPersonIds();
    const becameAvailable = chores.available !== true;
    let stateChanged = false;
    const nextItems = [];
    for (const raw of rawItems) {
      const key = choreKey(raw.name);
      let rec = chores.done[key] || null;
      let done = !!raw.done;
      if (done) {
        if (rec && rec.day === today) {
          // Already recorded today.
        } else if (rec && rec.day !== today) {
          // Yesterday's completed checkbox: put it back on the list for a new day.
          try {
            await haTodo('update_item', { item: raw.id, status: 'needs_action' });
            delete chores.done[key];
            rec = null;
            stateChanged = true;
          } catch (error) {
            console.warn('[home] Chores daily reset: ' + error.message);
          }
          done = false;
        } else {
          // Completed in Home Assistant since the last sync. Give credit by assignment.
          const assign = choreAssignValue(key);
          const by = earnerFor(key, assign, people);
          completeChoreRecord(key, today, by, assign === 'rotate');
          if (assign === 'rotate' && by) advanceRotation(key);
          rec = chores.done[key];
          stateChanged = true;
        }
      } else if (rec) {
        revokeChoreRecord(key, rec, today);
        rec = null;
        stateChanged = true;
      }
      nextItems.push({ id: raw.id, name: raw.name, done: done && !!rec && rec.day === today });
    }
    if (pruneChoreHistory(today)) stateChanged = true;
    const itemsChanged = choreItemsKey(nextItems) !== choreItemsKey(chores.items);
    chores.items = nextItems;
    chores.available = true;
    if (stateChanged) {
      try {
        await saveChoresState();
      } catch (error) {
        console.warn('[home] Chores state: ' + error.message);
      }
    }
    if (!becameAvailable && !itemsChanged && !stateChanged) return false;
    if (options.announce === false) return true;
    finishChores();
    return true;
  }

  async function applyChores(body) {
    if (!isPlainObject(body)) throw badRequest('Bad chore request');
    const action = String(body.action || '');
    if (!['setDone', 'assign'].includes(action)) throw badRequest('Unknown chore action');
    if (!body.id) throw badRequest('Missing chore.');
    const people = getPersonIds();
    if (action === 'setDone') {
      if (typeof body.done !== 'boolean') throw badRequest('Missing chore state.');
      if (body.by != null && !people.includes(body.by)) throw badRequest('Choose a person from the family.');
    } else {
      const assign = body.assign;
      if (assign !== 'rotate' && assign !== 'any' && !people.includes(assign)) {
        throw badRequest('Choose a person or take turns.');
      }
    }
    await syncChoresLocked({ announce: false });
    const item = chores.items.find((entry) => entry.id === String(body.id || ''));
    if (!item) {
      const error = new Error('That chore is no longer on the list.');
      error.status = 404;
      throw error;
    }
    const key = choreKey(item.name);
    const today = choreDay();
    const currentRec = chores.done[key] && chores.done[key].day === today ? chores.done[key] : null;
    const backup = choresStateSnapshot();

    if (action === 'assign') {
      const assign = body.assign === 'rotate' || body.assign === 'any' ? body.assign : String(body.assign);
      const prevAssign = choreAssignValue(key);
      if (assign === prevAssign && (assign !== 'rotate' || Number.isInteger(chores.rotation[key]))) {
        return Object.assign({}, choresView(), { item: choreItemView(item, today) });
      }
      if (assign === 'any') delete chores.assignments[key];
      else chores.assignments[key] = assign;
      if (assign === 'rotate' && !Number.isInteger(chores.rotation[key])) chores.rotation[key] = 0;
      await saveChoresChange(backup);
      return finishChores({ item: choreItemView(chores.items.find((entry) => entry.id === item.id) || item, today) });
    }

    if (body.done) {
      if (item.done && currentRec) return Object.assign({}, choresView(), { item: choreItemView(item, today) });
      const assign = choreAssignValue(key);
      const by = assign === 'any' ? (body.by == null ? null : String(body.by)) : earnerFor(key, assign, people);
      completeChoreRecord(key, today, by, assign === 'rotate');
      if (assign === 'rotate' && by) advanceRotation(key);
      item.done = true;
      // Save before Home Assistant so a full or read-only disk never leaves HA changed.
      await saveChoresChange(backup, () => { item.done = false; });
      try {
        await haTodo('update_item', { item: item.id, status: 'completed' });
      } catch (error) {
        await revertChoresChange(backup, () => { item.done = false; });
        throw error;
      }
      return finishChores({ item: choreItemView(item, today) });
    }

    if (!item.done && !currentRec) return Object.assign({}, choresView(), { item: choreItemView(item, today) });
    if (chores.done[key]) revokeChoreRecord(key, chores.done[key], today);
    item.done = false;
    await saveChoresChange(backup, () => { item.done = true; });
    try {
      await haTodo('update_item', { item: item.id, status: 'needs_action' });
    } catch (error) {
      await revertChoresChange(backup, () => { item.done = true; });
      throw error;
    }
    return finishChores({ item: choreItemView(item, today) });
  }

  function changeChores(body) {
    return queue.change(applyChores, body);
  }

  function refreshChoresFromHA(options = {}) {
    return queue.refresh(syncChoresLocked, () => syncAt, options);
  }

  function refreshRead(options = {}) {
    const throttleMs = Number(options && options.throttleMs);
    return refreshChoresFromHA({
      throttleMs: Number.isFinite(throttleMs) && throttleMs > 0 ? throttleMs : READ_TTL_MS,
    });
  }

  const queueRefresh = createDebounced(() => {
    refreshChoresFromHA({ force: true }).catch(noteError);
  }, 120);

  return {
    view: choresView,
    change: changeChores,
    refresh: refreshChoresFromHA,
    refreshRead,
    queueRefresh,
    noteError,
    matches(entityId) { return entityId === getEntity(); },
  };
}
