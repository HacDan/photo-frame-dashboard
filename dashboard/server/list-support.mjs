// Shared helpers for the two Home Assistant todo lists: shopping and chores.
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function cleanLine(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function cleanTime(value) {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : 0;
}

export function nextStamp(previous) {
  const last = Date.parse(previous || '') || 0;
  return new Date(Math.max(Date.now(), last + 1)).toISOString();
}

export async function writeFileAtomic(file, text) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await writeFile(tmp, text);
  await rename(tmp, file);
}

// Run every list change and Home Assistant refresh in order, so two screens cannot
// overwrite each other's writes and a refresh cannot replace a newer local change.
export function createListQueue() {
  let queue = Promise.resolve();
  function add(run) {
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  }
  return {
    change(handler, body) {
      return add(() => handler(body));
    },
    refresh(handler, lastSync, options = {}) {
      return add(async () => {
        if (!options.force && options.throttleMs && Date.now() - lastSync() < options.throttleMs) return false;
        return handler(options);
      });
    },
  };
}

export function createDebounced(fn, ms) {
  let timer = null;
  return function () {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, ms);
    if (timer.unref) timer.unref();
  };
}

export async function readHaTodoItems(ha, entity, cleanName, max, missingError) {
  let data;
  try {
    data = await ha('/api/services/todo/get_items?return_response', {
      method: 'POST',
      body: JSON.stringify({ entity_id: entity, status: ['needs_action', 'completed'] }),
    });
  } catch (error) {
    throw new Error('Could not read Home Assistant: ' + error.message);
  }
  const group = data && data.service_response && data.service_response[entity];
  if (!group || !Array.isArray(group.items)) throw new Error(missingError);
  const items = [];
  const seen = new Set();
  for (const raw of group.items) {
    const id = String(raw && raw.uid ? raw.uid : '');
    const name = cleanName(raw && raw.summary);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, name, done: raw.status === 'completed' });
    if (items.length >= max) break;
  }
  return items;
}

export async function callHaTodo(ha, entity, service, data, label) {
  try {
    await ha('/api/services/todo/' + service, {
      method: 'POST',
      body: JSON.stringify(Object.assign({ entity_id: entity }, data || {})),
    });
  } catch (error) {
    throw new Error('Home Assistant did not apply the ' + (label || 'shopping') + ' change: ' + error.message);
  }
}
