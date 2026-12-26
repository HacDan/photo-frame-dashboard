// One store-area list and order for the server and the shopping pages.
export const AREAS = ['Produce', 'Bakery', 'Meat & Fish', 'Dairy & Eggs', 'Pantry', 'Frozen', 'Snacks', 'Household', 'Other'];
const DEFAULT_AREAS = AREAS.filter((area) => area !== 'Other');
const AREA_ALIASES = { dairy: 'Dairy & Eggs', meat: 'Meat & Fish' };

// Return the full store order and any names that did not match an area.
// Listed areas come first, missing areas follow in the default order, and Other is last.
export function cleanAreas(value) {
  const order = [];
  const ignored = [];
  let matched = 0;
  if (value != null && !Array.isArray(value)) ignored.push(String(value));
  for (const raw of Array.isArray(value) ? value : []) {
    const key = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!key || key === 'other') continue;
    const area = DEFAULT_AREAS.find((name) => name.toLowerCase() === key) || AREA_ALIASES[key];
    if (!area) {
      ignored.push(String(raw));
      continue;
    }
    matched += 1;
    if (!order.includes(area)) order.push(area);
  }
  for (const area of DEFAULT_AREAS) if (!order.includes(area)) order.push(area);
  order.push('Other');
  return { order, ignored, matched };
}

export function normalizeAreas(value) {
  return cleanAreas(value).order;
}
