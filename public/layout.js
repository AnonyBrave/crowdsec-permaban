// Layout state: one module owns every reorderable/resizable thing on the page — the two grid tables'
// columns and the dashboard cards — so the drag gestures in app.js have a single source of truth.
// Pure state math only: no DOM, no imports, no side effects at module load. Persistence goes through
// injected read/write/remove functions (the theme-key pattern in app.js wraps localStorage in
// try/catch), so a browser with storage disabled — or a Node test with no localStorage at all —
// degrades to defaults instead of throwing.
//
// Merge rules (docs/superpowers/specs/2026-12-25-layout-reorganization-design.md): saved entries keep
// their relative order; keys no longer in the defaults drop silently; a default missing from the saved
// order takes the position it has in the defaults — a column or card added in a future version shows up
// where it belongs, never tacked on at the end.

export const LAYOUT_KEY = 'permaban.layout.v1';

// Exactly the `th[data-key]` values of each table, in index.html order — tests/layout.test.js pins the
// two lists together against the page, so a column added to one and not the other fails the suite.
export const COL_DEFAULTS = {
  candidatesGrid: ['ip', 'country', 'score', 'eventCount', 'scenarioCount', 'banCount', 'firstSeen', 'lastSeen', 'reason'],
  bannedGrid: ['ip', 'country', 'scenario', 'origin', 'events', 'bans', 'score', 'createdAt', 'expiresAt', 'autoBannedByApp'],
};

// The five KPI cards and the four chart cards (the full-width sparkline first, matching its default
// position at the top of the charts grid), in document order. The blocklist banner is anchored: it
// carries no data-card key and never moves.
export const CARD_DEFAULTS = {
  kpis: ['events', 'candidates', 'banned', 'issued', 'blocklist'],
  charts: ['sparkline', 'recidivism', 'scenarios', 'countries'],
};

const MIN_W = 60;
const MAX_W = 600;

// Dragged or hand-edited widths clamp to [60, 600]; anything non-finite falls to a sane bound
// (Infinity to the max, NaN/garbage to the min) so a broken saved value can never collapse a column.
export function clampWidth(px) {
  const n = Number(px);
  if (n === Infinity) return MAX_W;
  if (!Number.isFinite(n)) return MIN_W;
  return Math.min(MAX_W, Math.max(MIN_W, n));
}

// Saved order over defaults: known saved keys keep their saved relative order (duplicates collapse to
// the first occurrence), unknown keys drop, and missing defaults fill the remaining slots in their
// default order — which is also what lands a future column at its default position.
export function mergeOrder(saved, defaults) {
  if (!Array.isArray(saved)) return [...defaults];
  const pos = new Map();
  for (const k of saved) {
    if (defaults.includes(k) && !pos.has(k)) pos.set(k, pos.size);
  }
  return [...defaults].sort((a, b) => {
    const ka = pos.has(a) ? pos.get(a) : defaults.indexOf(a);
    const kb = pos.has(b) ? pos.get(b) : defaults.indexOf(b);
    return ka - kb;
  });
}

export function defaultLayout() {
  return {
    columns: {
      candidatesGrid: { order: [...COL_DEFAULTS.candidatesGrid], widths: {} },
      bannedGrid: { order: [...COL_DEFAULTS.bannedGrid], widths: {} },
    },
    dashboard: { kpis: [...CARD_DEFAULTS.kpis], charts: [...CARD_DEFAULTS.charts] },
  };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Every field of a saved payload is validated on its own: broken JSON, a wrong-shaped field, or a
// hand-edited width each fall back to that field's default instead of taking the page load down
// (Review Focus: the theme code's try/catch precedent, extended per field).
export function loadLayout(read) {
  const state = defaultLayout();
  let raw = null;
  try { raw = read(); } catch { return state; }
  if (!raw) return state;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return state; }
  if (!isObj(parsed)) return state;
  if (isObj(parsed.columns)) {
    for (const name of ['candidatesGrid', 'bannedGrid']) {
      const col = parsed.columns[name];
      if (!isObj(col)) continue;
      if (Array.isArray(col.order)) state.columns[name].order = mergeOrder(col.order, COL_DEFAULTS[name]);
      if (isObj(col.widths)) {
        for (const [k, v] of Object.entries(col.widths)) {
          if (typeof v === 'number' && Number.isFinite(v)) state.columns[name].widths[k] = clampWidth(v);
        }
      }
    }
  }
  if (isObj(parsed.dashboard)) {
    if (Array.isArray(parsed.dashboard.kpis)) state.dashboard.kpis = mergeOrder(parsed.dashboard.kpis, CARD_DEFAULTS.kpis);
    if (Array.isArray(parsed.dashboard.charts)) state.dashboard.charts = mergeOrder(parsed.dashboard.charts, CARD_DEFAULTS.charts);
  }
  return state;
}

export function saveLayout(write, state) {
  write(LAYOUT_KEY, JSON.stringify(state));
}

export function resetLayout(remove) {
  remove(LAYOUT_KEY);
}

// One <col> per column in display order — the widthed ones carry their width, the rest a bare <col> —
// because <col> maps positionally: emitting only the widthed keys would apply each width to the wrong
// column. Empty when nothing is widthed — the caller then leaves the table on `table-layout: auto`.
export function applyWidthsToColgroup(widths, keys) {
  if (!keys.some((k) => widths[k])) return '';
  return `<colgroup>${keys.map((k) => widths[k] ? `<col style="width:${widths[k]}px"/>` : '<col/>').join('')}</colgroup>`;
}
