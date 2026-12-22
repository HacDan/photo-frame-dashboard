// Stores that share Home Assistant's shopping list. Each item carries one store id,
// and each store keeps its own area order.
export const STORES = [
  { id: 'grocery', name: 'Grocery', place: '' },
  { id: 'costco', name: 'Costco', place: 'Colchester' },
];

export const DEFAULT_STORE = 'grocery';

export function storeById(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase();
  return STORES.find((store) => store.id === key) || null;
}

// Return a known store id, else the fallback. A missing fallback means "unknown".
export function cleanStoreId(value, fallback = null) {
  const store = storeById(value);
  return store ? store.id : fallback;
}
