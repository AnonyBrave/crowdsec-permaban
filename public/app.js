// PermaBan web UI: live cycles from SSE, sortable + filterable grids, one-click Ban/Unban, a per-IP raw JSON
// viewer, hand-drawn SVG charts (no chart library), CSV/JSON export links. Zero dependencies, loaded as an ES module.
import { sortRows, filterRows } from './sort.js';
import { sparkBars, barWidthPct, shortScenario } from './charts.js';
import { loadLayout, saveLayout, resetLayout, defaultLayout, mergeOrder, clampWidth, applyWidthsToColgroup, CARD_DEFAULTS, COL_DEFAULTS, LAYOUT_KEY } from './layout.js';

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat('en-US');
const n0 = (x) => nf.format(Math.round(x));

let lastCycle = null;
let lastBlocklists = [];
let settings = null;

// Dedicated Blocklists tab: multiple imported lists, each with its own URL, schedule, global grace window, and per-cycle cap.
// `uiLists` is the working rows copy painted by fillSettingsForm from `/api/state`; a real browser keeps live row DOM refs in
// `rowRefs`, so Save reads exactly what the user typed. The offline UI tests run under a minimal shim with no createElement —
// there rendering falls back to innerHTML strings, and collectBlocklists sanitizes `uiLists` directly. Same floors as server.js:
// refresh/cap ≥ 1 (fallbacks 60 / 200), unban grace ≥ 0 (fallback 1440); a row without URL drops at save time. Each row carries its own ban scenario
// (`blocklist/permaban` default).
const BL_DEFAULT = { url: '', enabled: true, banScenario: 'blocklist/permaban', refreshMinutes: 60, unbanMinutes: 1440, capPerCycle: 200 };
let uiLists = [];
let rowRefs = [];

const cleanBlockRow = (r) => {
  const floor = (v, min, def) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= min ? n : def; };
  const str = (v, def) => { const s = String(v ?? '').trim(); return s.length > 0 ? s : def; };
  return {
    url: String(r?.url ?? '').trim(),
    enabled: !!r?.enabled,
    banScenario: str(r?.banScenario, 'blocklist/permaban'),   // per-row scenario, editable in the dedicated tab
    refreshMinutes: floor(r?.refreshMinutes, 1, 60),
    unbanMinutes: floor(r?.unbanMinutes, 0, 1440),
    capPerCycle: floor(r?.capPerCycle, 1, 200),
  };
};

// One list's progress markup — the Blocklists table cell and the dashboard banner row share it.
// `d` is the last cycle's detail for that URL (null → nothing known yet). The percent clamps 0–100:
// `owned` can exceed the last fetch's size (adopted/app-banned IPs the fetch never listed).
// `d.etaSeconds` (seconds to 100 %, computed server-side; null while the size is unknown, 0 when nothing is
// pending) only ever gets formatted here, after the counter span — 0/null/absent renders no segment at all.
function progressMarkup(d) {
  if (!d) return '<span class="bl-pill dim">—</span>';
  const pill = d.skip === 'not due' ? '<span class="bl-pill dim">Up to date</span>'
    : d.skip === 'fetch failed' ? '<span class="bl-pill err">Fetch failed</span>'
    : '<span class="bl-pill ok">Synced</span>';
  if (!(d.snapshotSize > 0)) {
    return pill + (d.snapshotSize === 0 ? ' <span class="muted">empty list</span>' : '');
  }
  const owned = Math.max(0, d.owned ?? 0);
  const pct = Math.min(100, Math.max(0, Math.round((owned / d.snapshotSize) * 100)));
  const eta = d.etaSeconds > 0 ? ` <span class="muted">${fmtEta(d.etaSeconds)}</span>` : '';
  return `${pill} <span class="track"><span${pct === 100 ? ' class="full"' : ''} style="width:${pct}%"></span></span>`
    + ` <b class="bl-pct${pct === 100 ? ' full' : ''}">${pct} %</b> <span class="muted">${n0(owned)} / ${n0(d.snapshotSize)}</span>${eta}`;
}

// Pure formatter for the pipeline's `etaSeconds` — formatting only, never computes from list sizes.
// minutes = round(s/60); below an hour "≈ N min", below a day "≈ Hh[ Mm]", beyond "≈ Dd[ Hh]"; the zero part
// of each pair is omitted. Only ever called with a positive finite number (the caller's `> 0` gate).
function fmtEta(seconds) {
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `≈ ${mins} min`;
  if (mins < 1440) { const h = Math.floor(mins / 60), m = mins % 60; return `≈ ${h}h${m > 0 ? ` ${m}m` : ''}`; }
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60);
  return `≈ ${d}d${h > 0 ? ` ${h}h` : ''}`;
}

const progressCell = (url) => progressMarkup(lastBlocklists.find((d) => d.url === url) ?? null);

function renderBlockRows() {
  const host = $('blockRows');
  if (!host) return;                                  // static pairing keeps blockRows in index.html; this guard is for exotic shims
  rowRefs = [];
  host.innerHTML = '';
  const realDom = typeof document.createElement === 'function' && typeof host.appendChild === 'function';

  uiLists.forEach((obj, i) => {
    if (realDom) {
      const tr = document.createElement('tr');
      const cell = () => { const td = document.createElement('td'); tr.appendChild(td); return td; };

      const cbx = document.createElement('input'); cbx.type = 'checkbox'; cbx.checked = !!obj.enabled;
      cbx.addEventListener('change', () => { obj.enabled = cbx.checked; });
      cell().appendChild(cbx);

      const url = document.createElement('input'); url.value = String(obj.url ?? ''); url.title = obj.url || 'add a URL (one IP per line is read)';
      url.addEventListener('input', () => { obj.url = url.value.trim(); });
      cell().appendChild(url);

      const scen = document.createElement('input'); scen.value = obj.banScenario || 'blocklist/permaban'; scen.title = 'Ban scenario for this list (default: blocklist/permaban)';
      scen.addEventListener('input', () => { obj.banScenario = scen.value.trim(); });
      cell().appendChild(scen);

      const refresh = document.createElement('input'); refresh.type = 'number'; refresh.min = '1'; refresh.value = obj.refreshMinutes ?? 60;
      refresh.addEventListener('input', () => { obj.refreshMinutes = Math.floor(Number(refresh.value)); });
      cell().appendChild(refresh);

      const unban = document.createElement('input'); unban.type = 'number'; unban.min = '0'; unban.value = obj.unbanMinutes ?? 1440;
      unban.addEventListener('input', () => { obj.unbanMinutes = Math.floor(Number(unban.value)); });
      cell().appendChild(unban);

      const cap = document.createElement('input'); cap.type = 'number'; cap.min = '1'; cap.value = obj.capPerCycle ?? 200;
      cap.addEventListener('input', () => { obj.capPerCycle = Math.floor(Number(cap.value)); });
      cell().appendChild(cap);

      const prog = cell(); prog.className = 'bl-prog'; prog.dataset.url = String(obj.url ?? ''); prog.innerHTML = progressCell(obj.url);

      const rm = document.createElement('button'); rm.textContent = '×'; rm.title = 'Remove this list row (saves on Save lists)';
      rm.addEventListener('click', () => { uiLists.splice(i, 1); renderBlockRows(); $('blockMsg').textContent = 'List row removed — press Save lists to apply.'; });
      cell().appendChild(rm);

      host.appendChild(tr);
      rowRefs.push({ cb: cbx, urlInp: url, scenInp: scen, refreshInp: refresh, unbanInp: unban, capInp: cap });
    } else {
      // The Node UI shim has no createElement; tests drive `uiLists` through the exported helpers and inspect innerHTML.
      host.innerHTML += `<tr><td class="bl-enabled"><input type="checkbox"${obj.enabled ? ' checked' : ''} /></td>`
        + `<td class="bl-url">${esc(String(obj.url ?? ''))}</td>`
        + `<td class="bl-scenario">${esc(String(obj.banScenario || 'blocklist/permaban'))}</td>`
        + `<td>${String(obj.refreshMinutes ?? 60)}</td><td>${String(obj.unbanMinutes ?? 1440)}</td><td>${String(obj.capPerCycle ?? 200)}</td>`
        + `<td class="bl-prog" data-url="${esc(String(obj.url ?? ''))}">${progressCell(obj.url)}</td>`
        + '<td class="bl-remove"><button>×</button></td></tr>';
    }
  });
}

function addBlockList() {
  uiLists.push(JSON.parse(JSON.stringify(BL_DEFAULT)));   // "+" appends a working row; URL empty drops from the saved settings
  renderBlockRows();
}

// Reads the rows exactly as they stand now: live DOM inputs when there are any, otherwise the working `uiLists` copy.
function collectBlocklists() {
  if (rowRefs.length === 0) return uiLists.map(cleanBlockRow).filter((r) => r.url);
  const live = rowRefs.map((r) => ({ url: r.urlInp.value, enabled: r.cb.checked, banScenario: r.scenInp.value, refreshMinutes: r.refreshInp.value, unbanMinutes: r.unbanInp.value, capPerCycle: r.capInp.value }));
  return live.map(cleanBlockRow).filter((r) => r.url);
}

// Dashboard banner: one row per configured list + a footer summing the known sizes. Painted by renderCycle
// through guard('blProgressRows', …). Empty state when no list is configured.
function renderBlockProgress() {
  const rows = $('blProgressRows'), foot = $('blProgressFoot');
  if (lastBlocklists.length === 0) {
    rows.innerHTML = '<div class="hint muted">No blocklist configured.</div>';
    foot.textContent = '';
    return;
  }
  rows.innerHTML = lastBlocklists.map((d) =>
    `<div class="bl-row"><span class="bl-url" title="${esc(d.url)}">${esc(d.url)}</span>${progressMarkup(d)}</div>`).join('');
  const known = lastBlocklists.filter((d) => Number.isFinite(d.snapshotSize));
  const banned = known.reduce((s, d) => s + Math.max(0, d.owned ?? 0), 0);
  const pending = known.reduce((s, d) => s + Math.max(0, d.snapshotSize - Math.max(0, d.owned ?? 0)), 0);
  foot.textContent = `${lastBlocklists.length} list(s) · ${n0(banned)} IPs banned · ${n0(pending)} pending`;
}

// In-place only: renderCycle must never rebuild the table rows — the URL/scenario/cap inputs hold
// in-progress edits the user has not saved.
function updateProgressCells() {
  for (const tr of document.querySelectorAll('#blockRows tr')) {
    const cell = tr.querySelector('td.bl-prog');
    if (!cell) continue;
    cell.innerHTML = progressMarkup(lastBlocklists.find((d) => d.url === cell.dataset.url) ?? null);
  }
}

// ── views: active pill + the sticky header's page title, as in the CrowdSec Web UI top bar ───────
const VIEW_TITLE = { dashboard:'Dashboard', candidates:'Candidates', banned:'Banned IPs', activity:'Activity log', blocklists:'Blocklists', settings:'Settings' };

// The nav pills switch the visible view; the footer theme buttons carry `data-theme-choice`, not `data-view`, so this loop
// touches only the six page buttons — a click on "Mode clair" must never strip `.active` from the open section.
for (const b of document.querySelectorAll('#sidebar button[data-view]')) {
  b.addEventListener('click', () => {
    for (const x of document.querySelectorAll('#sidebar button')) {
      x.classList.remove('active');
      if (x.removeAttribute) x.removeAttribute('aria-current');   // active pill state, one page at a time.
    }
    b.classList.add('active');
    if (b.setAttribute) b.setAttribute('aria-current', 'page');
    for (const v of document.querySelectorAll('.view')) v.classList.remove('active');
    $(`view-${b.dataset.view}`).classList.add('active');
    $('viewTitle').textContent = VIEW_TITLE[b.dataset.view] ?? 'Dashboard';   // the header title follows the active view.
  });
}

// ── theme switcher: Mode clair / Système / Mode sombre, persisted in localStorage; applied on load ───────
const THEME_KEY = 'permaban.theme';
function applyTheme(mode) {   // mode light|system|dark; "system" follows the OS. Guarded for headless shims (no <html> node).
  const root = document.documentElement; if (!root || !root.setAttribute) return;
  const dark = mode === 'dark' || (mode === 'system' && typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches);
  root.setAttribute('data-theme', dark ? 'dark' : 'light');   // the light/dark token blocks in style.css do the rest.
}
function paintThemeCtl(mode) {   // active segment = aria-checked + .on, as the reference segmented radiogroup does it.
  for (const id of ['themeLight', 'themeSystem', 'themeDark']) {
    const b = $(id); if (!b || !b.dataset) continue;
    const on = b.dataset.themeChoice === mode;
    if (b.setAttribute) b.setAttribute('aria-checked', String(on));
    b.classList.remove('on'); if (on && b.classList.add) b.classList.add('on');   // shim classList is add/remove only.
  }
}
function chooseTheme(mode) {
  try { localStorage.setItem(THEME_KEY, mode); } catch {}   // a browser persists it; shims keep running on the choice alone.
  applyTheme(mode); paintThemeCtl(mode);
}
for (const id of ['themeLight', 'themeSystem', 'themeDark']) $(id).addEventListener('click', () => chooseTheme($(id).dataset.themeChoice));

let savedTheme = 'system';   // stored choice, applied on load: a fresh page opens exactly where the user left it.
try { if (typeof localStorage !== 'undefined') savedTheme = localStorage.getItem(THEME_KEY) || 'system'; } catch {}
applyTheme(savedTheme); paintThemeCtl(savedTheme);
// ── layout: saved column order/widths + dashboard card order, persisted in localStorage like the theme ───────
// One versioned key (public/layout.js) holds every reorderable/resizable thing on the page. The load and
// every write are guarded exactly like the theme load above: a browser (or test shim) without localStorage
// boots and keeps running on defaults instead of taking the page down.
let layoutState = defaultLayout();
try { layoutState = loadLayout(() => localStorage.getItem(LAYOUT_KEY)); } catch {}
function persistLayout() { try { saveLayout((k, v) => localStorage.setItem(k, v), layoutState); } catch {} }
function getLayoutState() { return layoutState; }
function colOrder(name) { return layoutState.columns[name].order; }
function setLayoutColumns(name, order) {
  layoutState.columns[name].order = mergeOrder(order, COL_DEFAULTS[name]);
  persistLayout();
  renderGrid(name);   // rows repaint from the new order; the header drag gesture moves the <th> nodes itself
}

// ── column widths: a per-grid px map applied through a <colgroup> + table-layout:fixed ─────────────────
// Widths only exist once the user drags (or hand-edits) them; until then the table stays `auto` and the
// DOM carries no colgroup at all. applyColgroup is the only DOM writer, guarded so the offline shim
// (auto-minted table fakes without insertBefore) is a no-op — exactly like the layout boot above.
function setWidth(name, key, px) {
  layoutState.columns[name].widths[key] = clampWidth(px);
  persistLayout();
  applyColgroup(name);
}
function resetColumnWidths(name) {
  layoutState.columns[name].widths = {};
  persistLayout();
  applyColgroup(name);
}
function colgroupMarkup(name) { return applyWidthsToColgroup(layoutState.columns[name].widths, colOrder(name)); }
function applyColgroup(name) {
  const table = $(name);
  if (!table || typeof table.insertBefore !== 'function') return;   // offline shim: the fakes lack insertBefore
  const has = Object.keys(layoutState.columns[name].widths).length > 0;
  const existing = table.querySelector('colgroup');
  if (existing) existing.remove();
  if (table.classList) { if (has) table.classList.add('fixed'); else table.classList.remove('fixed'); }
  if (has) table.insertAdjacentHTML('afterbegin', colgroupMarkup(name));
}

// Column-resize grip: one 6px absolutely-positioned span on every data-key header (the sticky th is
// already the positioning context). Drag past a 4px threshold and the table live-previews the new width;
// pointerup commits through setWidth (clamp + persist + colgroup). A grip click — dragged or not — never
// bubbles to the header's sort handler, so resizing can never sort. Double-click clears the column's
// saved width (back to auto-fit). Pointer Events + setPointerCapture, no library, browser-only.

// First resize of a grid: every column's current rendered width goes into widths, so the colgroup has
// one positional <col> per column and untouched columns keep the size they already had (spec: "you
// personalize nothing until you personalize"). Memory-only until a commit persists it.
function snapshotWidths(name) {
  for (const th of document.querySelectorAll(`#${name} th[data-key]`))
    layoutState.columns[name].widths[th.dataset.key] = Math.round(th.getBoundingClientRect().width);
}

function wireColumnResize(name) {
  if (typeof document.createElement !== 'function') return;   // offline shim: nothing real to grip
  for (const th of document.querySelectorAll(`#${name} th[data-key]`)) {
    const key = th.dataset.key;
    const grip = document.createElement('span');
    grip.className = 'col-resize';
    th.appendChild(grip);
    let startX = 0, startW = 0, dragging = false, moved = false;
    grip.addEventListener('pointerdown', (e) => {
      dragging = true; moved = false; startX = e.clientX;
      startW = th.offsetWidth || 0;
      if (grip.setPointerCapture) grip.setPointerCapture(e.pointerId);
      e.stopPropagation();   // the grip press must not reach the header's sort handler
    });
    grip.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const delta = e.clientX - startX;
      if (!moved && Math.abs(delta) < 4) return;   // still under the threshold: a click, not a drag
      moved = true;
      if (Object.keys(layoutState.columns[name].widths).length === 0) snapshotWidths(name);   // first resize: every column becomes explicit so the colgroup aligns positionally
      document.body.style.userSelect = 'none';
      // Live preview: paint the dragged width into the colgroup without persisting anything yet.
      const table = $(name);
      if (table && typeof table.insertAdjacentHTML === 'function') {
        const widths = { ...layoutState.columns[name].widths, [key]: clampWidth(startW + delta) };
        const cg = table.querySelector('colgroup');
        const markup = applyWidthsToColgroup(widths, colOrder(name));
        if (cg) cg.outerHTML = markup;
        else { table.insertAdjacentHTML('afterbegin', markup); table.classList.add('fixed'); }
      }
    });
    grip.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      document.body.style.userSelect = '';
      if (moved) {
        setWidth(name, key, startW + (e.clientX - startX));
      }
    });
    grip.addEventListener('pointercancel', () => { dragging = false; document.body.style.userSelect = ''; });
    grip.addEventListener('click', (e) => e.stopPropagation());   // a grip click is never a sort — keep it from bubbling to the header
    grip.addEventListener('dblclick', () => {
      delete layoutState.columns[name].widths[key];   // double-click the grip: that column goes back to auto
      persistLayout();
      applyColgroup(name);
    });
  }
}

// Column drag-reorder (the plan's "drag-to-reorder" half of the column gesture; the resize grip covers the
// other half): press a header body — a grip press never bubbles here — move past 4px, and the column lands
// between the sibling headers whose midpoints bracket the pointer. Commit is setLayoutColumns (rows) +
// applyHeaderOrder (the <th> nodes move with the gesture, as setLayoutColumns' comment promises); the click
// a browser still fires on release is swallowed through `swallowSort` so a drag can never sort as well.
const swallowSort = new Set();
function wireColumnDrag(name) {
  if (typeof document.querySelector !== 'function') return;   // offline shim: no real headers to drag
  for (const th of document.querySelectorAll(`#${name} th[data-key]`)) {
    let startX = 0, dragging = false, moved = false;
    th.addEventListener('pointerdown', (e) => {
      dragging = true; moved = false; startX = e.clientX;
      if (th.setPointerCapture) th.setPointerCapture(e.pointerId);   // keep move/up on the header across the drag
    });
    th.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (!moved && Math.abs(e.clientX - startX) < 4) return;   // still under the threshold: a sort click
      moved = true;
      document.body.style.userSelect = 'none';
    });
    th.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      document.body.style.userSelect = '';
      if (!moved) return;
      // Drop index from the sibling headers' midpoints: the dragged column lands before the first midpoint past the pointer.
      const sibs = [...document.querySelectorAll(`#${name} th[data-key]`)];
      const keys = sibs.map((t) => t.dataset.key);
      const before = sibs.find((t) => {
        if (t === th) return false;
        const r = t.getBoundingClientRect();
        return e.clientX < r.left + r.width / 2;
      });
      keys.splice(keys.indexOf(th.dataset.key), 1);
      if (before) keys.splice(keys.indexOf(before.dataset.key), 0, th.dataset.key);
      else keys.push(th.dataset.key);
      setLayoutColumns(name, keys);
      applyHeaderOrder(name);
      swallowSort.add(th);
    });
    th.addEventListener('pointercancel', () => { dragging = false; document.body.style.userSelect = ''; });
  }
}

// ── dashboard cards: the KPI strip and the chart row reorder by data-card key, same persisted layout ────
// The full-width sparkline card is a member of the charts container (it spans the grid via CSS), so it moves with them.
function applyDashboardOrder() {
  if (typeof document.querySelector !== 'function') return;   // the offline shim's document has no querySelector at all
  for (const [sel, order] of [['.kpis.wide', layoutState.dashboard.kpis], ['.charts', layoutState.dashboard.charts]]) {
    const host = document.querySelector(sel);
    if (!host) continue;
    for (const key of order) {
      const el = host.querySelector(`[data-card="${key}"]`);
      if (el) host.appendChild(el);   // appending an existing node moves it: the loop ends in the saved order
    }
  }
}
function setDashboardOrder(container, order) {
  layoutState.dashboard[container] = mergeOrder(order, CARD_DEFAULTS[container]);
  persistLayout();
  applyDashboardOrder();
}
function resetLayoutAll() {
  try { resetLayout((k) => localStorage.removeItem(k)); } catch {}
  layoutState = defaultLayout();
  persistLayout();
  renderGrid('candidatesGrid');
  renderGrid('bannedGrid');
  applyHeaderOrder('candidatesGrid');
  applyHeaderOrder('bannedGrid');
  applyColgroup('candidatesGrid');   // widths are empty again: colgroup + .fixed go away, tables back to auto
  applyColgroup('bannedGrid');
  applyDashboardOrder();
}

function endDragVisual(el) {
  el.classList.remove('dragging', 'snap');
  el.style.transform = '';
  document.body.style.userSelect = '';
}

// FLIP around a DOM mutation of the [data-card] siblings inside host: snapshot every rect, run the
// mutation, then play each moved card back from where it was to where it now is (160ms). The dragged
// card is excluded — it carries its own cursor-following transform. Reduced motion: mutate silently.
function flipReorder(host, dragged, mutate) {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) { mutate(); return; }
  const els = [...host.querySelectorAll('[data-card]')].filter((el) => el !== dragged);
  const rects = new Map(els.map((el) => [el, el.getBoundingClientRect()]));
  mutate();
  const movedEls = [];
  for (const [el, r0] of rects) {
    const r1 = el.getBoundingClientRect();
    const dx = r0.left - r1.left, dy = r0.top - r1.top;
    if (!dx && !dy) continue;
    const token = {};
    el._flipDone = token;   // stamp now, not at playback: a previous round's stale timer must not clear this inverse transform
    el.style.transition = 'none';
    el.style.transform = `translate(${dx}px, ${dy}px)`;
    movedEls.push([el, token]);
  }
  if (!movedEls.length) return;
  void host.offsetWidth;   // force the inverse transforms to commit before the next frame plays them back
  requestAnimationFrame(() => {
    for (const [el, token] of movedEls) {
      el.style.transition = 'transform 160ms ease';
      el.style.transform = '';
      const done = (e) => {
        if (e && e.propertyName !== 'transform') return;   // hover/border fades must not end the round early
        if (el._flipDone !== token) return;               // a newer round owns this card now
        el.style.transition = ''; el.style.transform = '';
      };
      el.addEventListener('transitionend', done, { once: true });
      setTimeout(done, 250);   // fallback: a DOM move or a non-interpolable value can swallow transitionend
    }
  });
}

// Card drag-reorder: press a card, move past 4px, and the card follows the cursor while the siblings
// make room live (FLIP) as the pointer crosses their midpoints. On release the card settles into its
// slot (snap) and the live DOM order is committed. A press that lands on a link or button inside a
// card never starts a drag (the raw-history download stays clickable). The full-width sparkline card
// is a member of the charts group too — it drags and drops like the rest.
function wireCardDrag(sel) {
  if (typeof document.querySelector !== 'function') return;   // offline shim: no real nodes to drag
  const host = document.querySelector(sel);
  if (!host) return;
  let card = null, startX = 0, moved = false, p0 = null;
  host.addEventListener('pointerdown', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-card]') : null;
    if (!el || el.parentNode !== host) return;
    if (e.target.closest && e.target.closest('a, button')) return;   // the card's links and buttons stay clickable
    if (host.setPointerCapture) host.setPointerCapture(e.pointerId);   // keep move/up on the host even if the pointer leaves the container
    card = el; moved = false; startX = e.clientX;
    // A new gesture invalidates this card's pending settle/FLIP cleanups and resets its inline
    // state, so a fast re-grab never inherits a stale snap transition or gets stripped mid-drag.
    el._settleDone = null;
    el._flipDone = null;
    el.classList.remove('snap');
    el.style.transition = '';
    el.style.transform = '';
  });
  host.addEventListener('pointermove', (e) => {
    if (!card) return;
    if (!moved) {
      if (Math.abs(e.clientX - startX) < 4) return;   // under the threshold: still a click, not a drag
      moved = true;
      p0 = { x: e.clientX, y: e.clientY };
      card.classList.add('dragging');
      document.body.style.userSelect = 'none';
    }
    // Live reorder: the card takes the slot before the first sibling whose midpoint is past the
    // pointer; the siblings FLIP around it and the card's own transform is corrected for the
    // layout shift, so it stays glued to the cursor.
    const sibs = [...host.querySelectorAll('[data-card]')];
    const before = sibs.find((el) => {
      if (el === card) return false;
      const r = el.getBoundingClientRect();
      return e.clientX < r.left + r.width / 2;
    });
    const currentIndex = sibs.indexOf(card);
    const targetIndex = before ? sibs.indexOf(before) : sibs.length - 1;
    if (currentIndex !== targetIndex) {
      card.style.transform = '';
      const oldLayout = card.getBoundingClientRect();
      flipReorder(host, card, () => { if (before) host.insertBefore(card, before); else host.appendChild(card); });
      const newLayout = card.getBoundingClientRect();
      p0.x += newLayout.left - oldLayout.left;
      p0.y += newLayout.top - oldLayout.top;
    }
    card.style.transform = `translate(${e.clientX - p0.x}px, ${e.clientY - p0.y}px)`;
  });
  host.addEventListener('pointerup', () => {
    if (!card) return;
    const dragged = card, wasMoved = moved;
    card = null;
    if (!wasMoved) { endDragVisual(dragged); return; }   // a plain click: nothing moved, nothing to settle
    // Settle: play the snap transition from where the cursor left the card to its slot (the card
    // keeps .dragging until the settle ends), commit the live DOM order, then clean up.
    dragged.classList.add('snap');
    dragged.style.transform = '';
    const keys = [...host.querySelectorAll('[data-card]')].map((el) => el.dataset.card);
    setDashboardOrder(sel === '.kpis.wide' ? 'kpis' : 'charts', keys);
    const settleToken = {};
    dragged._settleDone = settleToken;
    const finish = (e) => {
      if (e && e.propertyName !== 'transform') return;   // hover/border fades must not end the settle early
      if (dragged._settleDone !== settleToken) return;  // a re-grab owns this card now
      endDragVisual(dragged);
    };
    dragged.addEventListener('transitionend', finish, { once: true });
    setTimeout(finish, 200);   // fallback when no transition plays (e.g. prefers-reduced-motion)
  });
  host.addEventListener('pointercancel', () => {
    if (!card) return;
    const cancelled = card;
    card = null;
    endDragVisual(cancelled);
    // The live reorder mutated the DOM but the browser took the pointer back — the user was
    // scrolling, not dragging. Snap the DOM back to the committed order so page and state agree.
    applyDashboardOrder();
  });
}

// ── state + stream ───────────────────────────────────────────────────
async function loadState() {
  let s;
  try { s = await fetch('/api/state').then((r) => r.json()); }
  catch (e) { setStatus(false); banner(`Cannot reach the server: ${e.message}`, 'error'); return; }

  settings = s.settings;
  fillSettingsForm(settings);
  $('dataDirLine').textContent = `${s.dataDir} — mode ${s.mode}`;
  renderActivity(s.activity);
  banner(s.storeWarning, 'warn');

  // /api/state answers with the last cycle snapshot, so a page opened between two polls paints cards, charts and grids
  // straight away. Before this, load drew only settings + activity: numbers/sparkline/scenarios stayed empty until the
  // next poll (or a manual "Refresh now") pushed a frame.
  if (s.cycle) renderCycle(s.cycle); else setStatus(undefined);   // no cycle yet → status stays "starting…"
}

const es = new EventSource('/events');
wireSse();   // module init wires the handlers exactly as before; the function body is the same code, just reusable by the test seam at the bottom of this file

// The SSE wiring runs once at init but lives in a function so `__testRebindEventSource` (bottom of this file) can point
// app.js's own handler bodies at a fresh EventSource under a new DOM shim. A real page never calls that seam.
function wireSse(host = es) {   // ── hello: same snapshot, so a reconnect or a late-loading page paints on connect ───────
  host.addEventListener('hello', (e) => {
    const d = JSON.parse(e.data);
    if (d.storeWarning) banner(d.storeWarning, 'warn');
    if (d.cycle) renderCycle(d.cycle);   // idempotent: drawing the same snapshot twice changes nothing
  });

  host.addEventListener('cycle', (e) => { lastCycle = JSON.parse(e.data); renderCycle(lastCycle); });

  // Mid-cycle progress frames: the server forwards every pipeline `progress(...)` call as one of these, so during a long
  // first import (or a big blocklist cycle) the Activity tab grows live and the status line says what is happening instead
  // of sitting on "starting…". The full activity list still arrives with the next /api/state or `cycle` render. A page that
  // connected mid-cycle also keeps its banner: an error from a previous attempt stays visible until a cycle frame replaces
  // it, instead of being cleared line by line while the download is still running.
  host.addEventListener('progress', (e) => {
    const d = JSON.parse(e.data);
    lastActivity = [{ ...d, kind: 'sync' }, ...lastActivity].slice(0, 300);
    renderActivity(lastActivity);
    setStatus(undefined);   // still mid-cycle: the status stays "starting…" until a real cycle frame lands
  });
}

$('refreshBtn').addEventListener('click', async () => {
  $('refreshBtn').disabled = true;
  const r = await fetch('/api/refresh', { method: 'POST' }).then((x) => x.json());
  $('refreshBtn').disabled = false;
  if (r.candidates) renderCycle(r); else banner(r.error ?? 'cycle failed', 'error');
});

// ── master auto-ban switch: applies instantly, no Save ───────────────
$('autoBanToggle').addEventListener('change', async () => {
  const r = await fetch('/api/autoban', { method: 'POST', body: JSON.stringify({ enabled: $('autoBanToggle').checked }) }).then((x) => x.json());
  settings.autoBanEnabled = r.autoBanEnabled;
  $('fAutoBan').checked = r.autoBanEnabled;
  if (r.storeWarning) banner(r.storeWarning, 'warn');
});

// ── grids: one sort key + filter text each. Defaults match the server's own order.
// `keys` is one field per row: `_s`, the searchable text built by searchRow() below — every column the grid shows,
// exactly as the page renders it (grouped numbers and `dd/mm/yyyy, hh:mm:ss` dates included), so typing what you can see matches.
// The grids load as a window, not as pages: sorting and filtering run over the whole list, the DOM holds only the loaded
// slice. A Banned grid with 60k decisions is unusable when every row lands in `innerHTML`, so each grid opens at one batch
// (25 rows) and appends the next batch when its sentinel scrolls into view (`IntersectionObserver`, 200px prefetch) — the
// appended rows fade in. The footer strip lives in the static pager host ids below, painted as markup by paintPager() and
// wired by delegation from the host itself (`data-loadmore` button, `data-pagesize` select). A filter, a header click, or
// a new cycle restarts the window at the top of its order; `Load more` covers keyboard users and grids that fit one screen.
const PAGE_SIZES = [1, 10, 25, 50, 100, 250];
const grids = {
  candidatesGrid: { rows: [], key: 'score', dir: -1, text: '', filter: 'filterCandidates', body: 'candidateRows', empty: 'candidateEmpty', keys: ['_s'], loaded: 25, batch: 25, pager: 'candidatePager', sentinel: 'candidateSentinel' },
  bannedGrid: { rows: [], key: 'createdAt', dir: -1, text: '', filter: 'filterBanned', body: 'bannedRows', empty: 'bannedEmpty', keys: ['_s'], loaded: 25, batch: 25, pager: 'bannedPager', sentinel: 'bannedSentinel' },
};

// Filter first (cheap), then sort the surviving rows — `sortRows` is stable, so ties keep the server's ranking. Only the
// loaded window of that sorted order reaches the DOM; a filter typed in the box, a header click, or a new cycle restarts
// the window at the top of its order (the scroll sentinel appends the next batch as the user reads down).
function renderGrid(name) {
  const g = grids[name];
  const visible = sortRows(filterRows(g.rows, g.text, g.keys), g.key, g.dir);
  const total = visible.length;
  g.loaded = Math.min(g.batch, total);   // window restarts at the top — the first batch only
  $(g.body).innerHTML = visible.slice(0, g.loaded).map((x) => name === 'candidatesGrid' ? rowCandidate(x) : rowBanned(x)).join('');
  // Empty state lives beside the tbody (a <tr> would be counted as a data row by the grid tests):
  // a filtered-to-nothing grid says so, and so does a grid that has never seen a cycle.
  if (g.empty) {
    const e = $(g.empty);
    e.textContent = g.text ? 'No rows match this filter.' : 'Nothing here yet — rows appear once the first cycle lands.';
    if (total > 0) e.classList.add('hidden'); else e.classList.remove('hidden');
  }
  for (const th of document.querySelectorAll(`#${name} th[data-key]`))
    th.querySelector('.ind').textContent = th.dataset.key === g.key ? (g.dir < 0 ? ' ▼' : ' ▲') : '';
  paintPager(name, total);   // range label + Load more + batch-size select as markup.
  wireButtons();
}

function pagerMarkup(g, total) {
  const to = Math.min(total, g.loaded);
  const sizeSel = `<select data-pagesize>${PAGE_SIZES.map((n) => `<option value="${n}"${n === g.batch ? ' selected' : ''}>${n}</option>`).join('')}</select>`;
  const left = total - g.loaded;
  return `<span class="pg-lbl">Rows per page</span>${sizeSel}` +
    `<span class="pg-range">Loaded 1–${to} sur ${total}</span>` +
    `<button data-loadmore title="Append the next ${Math.min(g.batch, Math.max(left, 0))} loaded rows"${left <= 0 ? ' disabled' : ''}>Load more</button>` +
    `<span class="pg-page">${left > 0 ? `+${left} remaining` : 'all loaded'}</span>`;
}

function paintPager(name, total) { $(grids[name].pager).innerHTML = pagerMarkup(grids[name], total); }

// Delegation from the static host: the Load-more button carries `data-loadmore` and the batch-size select `data-pagesize`
// as valueless presence attributes. `appendBatch` adds the next slice to the body (fade-in rows) and re-paints only the strip,
// so a scroll down never re-renders the rows already on screen.
function setBatch(name, n) { const g = grids[name]; if (PAGE_SIZES.includes(n)) g.batch = n; renderGrid(name); }
function appendBatch(name) {
  const g = grids[name];
  const visible = sortRows(filterRows(g.rows, g.text, g.keys), g.key, g.dir);
  if (g.loaded >= visible.length) return false;   // window already holds every row
  const batch = visible.slice(g.loaded, g.loaded + g.batch);
  g.loaded += batch.length;
  const html = batch.map((x, i) => name === 'candidatesGrid' ? rowCandidate(x, i) : rowBanned(x, i)).join('');
  const body = $(g.body);
  if (typeof body.insertAdjacentHTML === 'function') body.insertAdjacentHTML('beforeend', html);   // browser: append, no re-parse
  else body.innerHTML += html;   // offline shim: concatenation is the same result
  paintPager(name, visible.length);
  wireButtons(body);
  return true;
}

// Optimistic row removal: a ban/unban click drops the row from its grid the instant it lands — state, tbody, loaded
// window and pager counter together — instead of waiting for the server round trip (ban POST + a full cycle) to
// confirm it. Each `drop*` returns { row, index } (or null when the row is not in the list) so a failed request can
// hand it back with `restore*`: the row goes back only when genuinely absent (a cycle may have arrived over SSE in
// between), and the full repaint re-sorts it into place. `repaintWindow` is `renderGrid` minus the window reset — a
// ban deep in a scrolled list must not teleport the user back to the top. Exported for the offline grid tests, like
// the window helpers above.
function repaintWindow(name) {
  const g = grids[name];
  const visible = sortRows(filterRows(g.rows, g.text, g.keys), g.key, g.dir);
  const total = visible.length;
  g.loaded = Math.min(g.loaded, total);   // clamp: the dropped row may have been the last loaded one
  $(g.body).innerHTML = visible.slice(0, g.loaded).map((x) => name === 'candidatesGrid' ? rowCandidate(x) : rowBanned(x)).join('');
  if (g.empty) {
    const e = $(g.empty);
    e.textContent = g.text ? 'No rows match this filter.' : 'Nothing here yet — rows appear once the first cycle lands.';
    if (total > 0) e.classList.add('hidden'); else e.classList.remove('hidden');
  }
  paintPager(name, total);
  wireButtons($(g.body));   // the repaint mints fresh nodes: rewire their buttons exactly once (`data-bound` marker)
}

function dropCandidate(ip) {
  const g = grids.candidatesGrid;
  const i = g.rows.findIndex((r) => r.ip === ip);
  if (i < 0) return null;
  const row = g.rows.splice(i, 1)[0];
  g.loaded = Math.max(0, g.loaded - 1);   // the clicked row was inside the loaded window
  if (!g.rows.length) renderGrid('candidatesGrid');   // last row gone: empty-state message + a fresh window
  else repaintWindow('candidatesGrid');
  return { row, i };
}

function restoreCandidate(dropped) {
  const g = grids.candidatesGrid;
  if (!g.rows.some((r) => r.ip === dropped.row.ip)) g.rows.push(dropped.row);
  renderGrid('candidatesGrid');
}

function dropBanned(id) {
  const g = grids.bannedGrid;
  const i = g.rows.findIndex((r) => r.id === id);
  if (i < 0) return null;
  const row = g.rows.splice(i, 1)[0];
  g.loaded = Math.max(0, g.loaded - 1);
  if (!g.rows.length) renderGrid('bannedGrid');
  else repaintWindow('bannedGrid');
  return { row, i };
}

function restoreBanned(dropped) {
  const g = grids.bannedGrid;
  if (!g.rows.some((r) => r.id === dropped.row.id)) g.rows.push(dropped.row);
  renderGrid('bannedGrid');
}

// The <thead> follows the saved order: each data-key <th> moves to its slot, the action <th> (no data-key)
// stays last. Listeners live on the nodes themselves, so moving never re-wires or drops the sort click.
// Under the offline shim `querySelectorAll` answers [] for this selector — a natural no-op.
function applyHeaderOrder(name) {
  for (const tr of document.querySelectorAll(`#${name} thead tr`)) {
    const byKey = new Map([...tr.querySelectorAll('th[data-key]')].map((th) => [th.dataset.key, th]));
    for (const key of colOrder(name)) { const th = byKey.get(key); if (th) tr.appendChild(th); }
    const action = tr.querySelector('th:not([data-key])');
    if (action) tr.appendChild(action);
  }
}

for (const name of Object.keys(grids)) {
  for (const th of document.querySelectorAll(`#${name} th[data-key]`)) {
    const label = th.textContent;   // headers are static: wrap once, then listen
    th.innerHTML = `<span>${label}</span><span class="ind"></span>`;
    th.addEventListener('click', () => {
      if (swallowSort.delete(th)) return;   // a column drag that moved ends with a click the browser still fires — it must not sort
      const g = grids[name];
      if (g.key === th.dataset.key) g.dir = -g.dir;
      else { g.key = th.dataset.key; g.dir = th.hasAttribute('data-numeric') ? -1 : 1; }   // numbers start high-first, text low-first
      renderGrid(name);
    });
  }
  applyHeaderOrder(name);   // headers sit in the saved order from the first paint
  applyColgroup(name);      // saved widths re-apply on load (no-op under the shim)
  wireColumnResize(name);   // browser-only grip; the shim's document has no createElement
  wireColumnDrag(name);    // header drag-reorder; the querySelector guard keeps the shim a no-op

  $(grids[name].filter).addEventListener('input', () => {
    grids[name].text = $(grids[name].filter).value;
    renderGrid(name);   // a new filter restarts the window at the top of its order, not at row 2 500.
  });

  const host = $(grids[name].pager);
  // The Load-more button and the batch-size select are painted as presence attributes (`data-loadmore` / `data-pagesize`
  // — no value), so the delegation must test for membership with `in`: a real dataset entry is the empty string, and an
  // empty string is falsy.
  host.addEventListener('click', (e) => {
    const ds = e.target?.dataset;
    if (ds && 'loadmore' in ds) appendBatch(name);
  });
  host.addEventListener('change', (e) => {
    // Same presence-attribute rule as the button: `data-pagesize` has no value, so test membership and read the select's own value.
    const ds = e.target?.dataset;
    if (ds && 'pagesize' in ds) setBatch(name, Number(e.target.value));
  });

  // The scroll sentinel under each table: when it comes within 200px of the viewport, append the next batch. The observer
  // stays observing the same element, so each append moves the sentinel down and the next scroll triggers the next batch.
  // Under the offline shim there is no IntersectionObserver — `tests/grid.test.js` drives `appendBatch` directly.
  const sent = $(grids[name].sentinel);
  if (sent && typeof IntersectionObserver === 'function') {
    new IntersectionObserver((ents) => {
      for (const en of ents) if (en.isIntersecting) appendBatch(name);
    }, { rootMargin: '200px 0px' }).observe(sent);
  }
}

applyDashboardOrder();      // cards sit in the saved order from the first paint
wireCardDrag('.kpis.wide');
wireCardDrag('.charts');
$('layoutResetBtn').addEventListener('click', () => resetLayoutAll());

// ── rendering ────────────────────────────────────────────────────────
// A crashing section must not take the rest of the page down with it: an unimported name, a shape change in a snapshot —
// everything after the throw silently stops rendering (blank chart + empty rows). Each card gets its own guard.
function guard(hostId, fn) {
  try { fn(); }
  catch (e) {
    console.error(`UI: ${hostId} failed to render`, e);
    const host = $(hostId);
    const svgish = (host.namespaceURI ?? '').includes('svg');   // donut + sparkline are <svg>, the rows are <div>s
    host.innerHTML = svgish
      ? `<text x="8" y="16" class="val">chart unavailable: ${esc(e.message)}</text>`
      : `<div class="hint muted">failed to render — ${esc(e.message)}</div>`;
  }
}

function renderCycle(c) {
  setStatus(c.connected);
  if (!c.candidates) { if (c.error) banner(c.error, 'error'); return; }

  $('statTotal').textContent = n0(c.totalEvents);
  $('statCandidates').textContent = c.candidates.length;
  // The exact total comes from the snapshot, not from the delivered rows: a big deployment sends only the newest page
  // of bans (see core/pipeline.js) so one poll stays cheap no matter how many IPs are blocked.
  $('statBanned').textContent = c.bannedTotal ?? c.banned.length;
  // Lifetime count (persisted in `state.json`, restored on load) as the card's number, this cycle underneath: a page
  // opened after quiet cycles shows what the app has issued over time, and reloads never wipe it.
  $('statIssuedTotal').textContent = c.autoBansTotal ?? c.autoBansIssued;
  $('statIssued').textContent = c.autoBansIssued;
  // The imported list keeps its own counters: what it owns right now, and what this cycle added / unbanned. A cycle
  // that skipped the fetch reports the tracked number from the store, so the card never goes blank between refreshes.
  $('statBlockTotal').textContent = c.blocklistTracked ?? 0;
  $('statBlockAdded').textContent = c.blocklistAdded ?? 0;
  $('statBlockUnbanned').textContent = c.blocklistUnbanned ?? 0;

  // Blocklist progress: capture this cycle's per-list detail, then paint the dashboard banner and refresh
  // the table's Progress cells in place (never rebuilding rows — in-progress input edits must survive).
  lastBlocklists = Array.isArray(c.blocklists) ? c.blocklists : [];
  guard('blProgressRows', renderBlockProgress);
  guard('blockRows', updateProgressCells);

  guard('donut', () => renderDonut(c.dashboard.bannedIps, c.dashboard.recidivistBannedIps));
  guard('sparkline', () => renderSparkline(c.dashboard.dailyEvents));
  guard('topScenarios', () => renderBars($('topScenarios'), c.dashboard.topScenarios.map((s) => { const t = shortScenario(s.name); return [t.name, s.events, null, t.full]; })));
  guard('topCountries', () => renderBars($('topCountries'), c.dashboard.topCountries.map((s) => [s.name, s.events, s.bans])));

  grids.candidatesGrid.rows = c.candidates.map((c) => ({ ...c, _s: searchCandidate(c) }));
  grids.bannedGrid.rows = c.banned.map((b) => ({ ...b, _s: searchBanned(b) }));
  renderGrid('candidatesGrid');
  renderGrid('bannedGrid');
  // Same reason as the card above: `banned` is only the newest page, so the banner quotes the exact totals from
  // `bannedTotal` / `uniqueBannedIps` and says which slice of them this table actually shows.
  const shown = c.banned.length;
  const total = c.bannedTotal ?? shown;
  $('bannedBanner').textContent = `${total} active ban decision(s); ${c.uniqueBannedIps ?? new Set(c.banned.map((b) => b.ip)).size} unique IP(s).`
    + (total > shown ? ` — table shows the ${shown} most recent.` : '');

  renderActivity(lastActivity);
  const lat = $('lastAt'); if (lat && c.at) lat.textContent = fmtTs(c.at);   // sidebar footer: the cycle this page is showing.
}

function setStatus(connected) {
  const s = $('status');
  if (connected === undefined) { s.textContent = 'starting…'; s.className = 'status dim'; }
  else if (connected) { s.textContent = 'Connected'; s.className = 'status ok'; }
  else { s.textContent = 'Disconnected'; s.className = 'status bad'; }
}

const ipCell = (ip) => `<span class="ip" data-profile="${esc(ip)}" title="Show the stored events and raw JSON for ${esc(ip)}">${esc(ip)}</span>`;

// `fade` is the batch index of an appended row (absent for the rows painted by `renderGrid`): rows arriving on a scroll
// get the `.in` class + a staggered animation delay (the CSS keyframes in style.css do the fade), the initial window stays plain.
// Each data-key column's <td> is one function keyed by the header's data-key: the row builders emit them in
// the saved column order (layout.js), so dragging a header reorders cells at render time — the tbody is
// repainted from the same order the headers sit in, never moved node by node after the fact. The action
// <td> carries no data-key and stays hard-coded last in both builders.
const CAND_CELLS = {
  ip: (c) => `<td>${ipCell(c.ip)}</td>`,
  country: (c) => `<td>${esc(c.country || '')}</td>`,
  score: (c) => `<td class="num">${n0(c.score)}</td>`,
  eventCount: (c) => `<td class="num">${n0(c.eventCount)}</td>`,
  scenarioCount: (c) => `<td class="num">${c.scenarioCount}</td>`,
  banCount: (c) => `<td class="num">${c.banCount}</td>`,
  firstSeen: (c) => `<td>${fmtTs(c.firstSeen)}</td>`,
  lastSeen: (c) => `<td>${fmtTs(c.lastSeen)}</td>`,
  reason: (c) => {
    const verdictClass = c.action === 'auto-ban' ? 'ban' : c.action === 'suggest' ? 'sug' : 'none';
    const action = c.action === 'auto-ban'
      ? (c.autoBannedByApp ? '<span class="tag">banned by app</span>' : '<span class="tag ban">will auto-ban</span>')
      : c.action === 'suggest' ? '<span class="tag sug">suggested</span>' : '';
    return `<td class="verdict ${verdictClass}" title="${esc(c.reason)}">${esc(shortReason(c.reason))} ${action}</td>`;
  },
};

function rowCandidate(c, fade = -1) {
  const ban = c.action !== 'none' && !c.autoBannedByApp
    ? `<button class="mini" data-ban="${esc(c.ip)}" data-score="${c.score}">Ban now</button>` : '';
  return `<tr${fadeRowAttr(fade)}>`
    + colOrder('candidatesGrid').map((k) => CAND_CELLS[k](c)).join('')
    + `<td class="actions">${ban}</td></tr>`;
}

const BAN_CELLS = {
  ip: (b) => `<td>${ipCell(b.ip)}</td>`,
  country: (b) => `<td>${esc(b.country || '')}</td>`,
  scenario: (b) => `<td>${esc(b.scenario)}</td>`,
  origin: (b) => `<td>${esc(b.origin)}</td>`,
  events: (b) => `<td class="num">${n0(b.events)}</td>`,
  bans: (b) => `<td class="num">${b.bans}</td>`,
  score: (b) => `<td class="num">${n0(b.score)}</td>`,
  createdAt: (b) => `<td>${fmtTs(b.createdAt)}</td>`,
  expiresAt: (b) => `<td>${fmtTs(b.expiresAt)}</td>`,
  autoBannedByApp: (b) => `<td>${b.autoBannedByApp ? '<span class="tag">by app</span>' : ''}</td>`,
};

function rowBanned(b, fade = -1) {
  return `<tr${fadeRowAttr(fade)}>`
    + colOrder('bannedGrid').map((k) => BAN_CELLS[k](b)).join('')
    + `<td class="actions"><button class="mini" data-unban="${b.id}">Unban</button></td></tr>`;
}

// The fade-in attribute for a batch row: `.in` drives the keyframe animation, the delay staggers the batch so 25 rows
// ripple in top-down instead of flashing at once (capped at 12 rows of delay — 30ms each, the tail appears together).
const fadeRowAttr = (i) => i < 0 ? '' : ` class="in" style="animation-delay:${Math.min(i, 12) * 30}ms"`;

// The filter box matches a row by the text the page actually shows for it: every column's raw value **and** its
// displayed form (grouped numbers, `dd/mm/yyyy, hh:mm:ss` dates), plus the verdict tag words. So `3499`, `3,499`,
// `2026-11-05` and `05/11/2026, 10:00:00` all find their row — that is what made "filter by events/score/created/expires"
// answer empty.
const rowWords = (parts) => parts.flat().map((v) => String(v ?? '')).join(' ');

function searchCandidate(c) {
  const tag = c.action === 'auto-ban' ? (c.autoBannedByApp ? 'banned by app' : 'will auto-ban')
    : c.action === 'suggest' ? 'suggested' : '';
  return rowWords([c.ip, c.country, [c.score, n0(c.score)], [c.eventCount, n0(c.eventCount)],
    [c.scenarioCount, n0(c.scenarioCount)], [c.banCount, n0(c.banCount)],
    [c.firstSeen, fmtTs(c.firstSeen)], [c.lastSeen, fmtTs(c.lastSeen)], c.reason, tag]);
}

function searchBanned(b) {
  return rowWords([b.ip, b.country, b.scenario, b.origin, [b.events, n0(b.events)], [b.bans, n0(b.bans)],
    [b.score, n0(b.score)], [b.createdAt, fmtTs(b.createdAt)], [b.expiresAt, fmtTs(b.expiresAt)],
    b.autoBannedByApp ? 'by app' : '']);
}

function shortReason(r) { return r.length > 70 ? r.slice(0, 69) + '…' : r; }

// `root` scopes the wiring: `renderGrid` wires the whole page (rows painted fresh), `appendBatch` wires only its appended
// body. Each control carries a `data-bound` marker so a row appended on a scroll is wired exactly once — re-wiring the
// same button on every paint would fire the ban/unban request twice on one click.
// Ban/unban rows leave the grid optimistically — `drop*` at click time, `restore*` only when the request fails and no
// fresh cycle arrived to repaint from; on success the server's own cycle stays the truth for everything else.
function wireButtons(root = document) {
  root.querySelectorAll('[data-ban]').forEach((b) => {
    if (b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', async () => {
      const ip = b.dataset.ban;
      const dropped = dropCandidate(ip);   // state + tbody + pager + wiring, all at once — the row is gone from the page now
      let r = null;
      try {
        r = await fetch('/api/ban', { method: 'POST', body: JSON.stringify({ ip, score: Number(b.dataset.score ?? 0) }) }).then((x) => x.json());
      } catch (e) { /* the server never answered: r stays null */ }
      if (r?.ok) {
        banner(`Banned ${ip}`, 'ok');
        if (r.cycle) {
          // The fresh cycle is the truth for the Banned view and the cards — but the just-banned IP must not ride back
          // into the candidate list (it can, tagged "banned by app", while the decision listing is incomplete): the row
          // is gone because the user asked for it gone.
          if (Array.isArray(r.cycle.candidates)) r.cycle.candidates = r.cycle.candidates.filter((c) => c.ip !== ip);
          renderCycle(r.cycle);
        }
        return;
      }
      banner(r ? `Ban failed: ${r.message}` : `Ban failed: ${ip} — the server never answered`, 'error');
      if (r?.cycle) renderCycle(r.cycle);           // the failed candidate is still in the fresh cycle: the row returns on its own
      else if (dropped) restoreCandidate(dropped);  // no cycle to lean on: hand the row back by hand
    });
  });
  root.querySelectorAll('[data-unban]').forEach((b) => {
    if (b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', async () => {
      const id = Number(b.dataset.unban);
      const dropped = dropBanned(id);   // same optimistic removal as the ban button
      let r = null;
      try {
        r = await fetch('/api/unban', { method: 'POST', body: JSON.stringify({ decisionId: id }) }).then((x) => x.json());
      } catch (e) { /* the server never answered: r stays null */ }
      if (r?.ok) {
        banner(`Unbanned decision ${id} (${r.deleted} removed)`, 'ok');
        if (r.cycle) renderCycle(r.cycle);   // the server expires the decision before its cycle: the row is gone from it
        return;
      }
      banner(r ? `Unban failed: ${r.message}` : `Unban failed: decision ${id} — the server never answered`, 'error');
      if (r?.cycle) renderCycle(r.cycle);
      else if (dropped) restoreBanned(dropped);
    });
  });
  root.querySelectorAll('[data-profile]').forEach((el) => {
    if (el.dataset.bound) return;
    el.dataset.bound = '1';
    el.addEventListener('click', () => openProfile(el.dataset.profile));
  });
}

// ── per-IP profile: stored events with the full raw JSON we kept ─────
async function openProfile(ip) {
  const r = await fetch(`/api/profile?ip=${encodeURIComponent(ip)}`).then((x) => x.json());
  $('profileTitle').textContent = ip;
  const p = r.profile;
  $('profileSummary').textContent = p
    ? `${p.country || 'unknown country'} · score ${n0(p.score)} · events ${n0(p.eventCount)} · scenarios ${p.scenarioCount}` +
      ` · bans ${p.banCount} · first ${fmtTs(p.firstSeen)} · last ${fmtTs(p.lastSeen)}` +
      (r.autoBannedByApp ? ' · banned by app' : '') + ` (${r.events.length} stored event(s))`
    : 'nothing stored for this IP';
  $('profileRaw').textContent = r.events.map((e) =>
    `${e.kind === 'alert' ? 'ALERT' : 'DECISION'} #${e.id} ${fmtTs(e.ts)}\n${JSON.stringify(e.raw, null, 2)}`).join('\n\n');
  $('profileModal').classList.remove('hidden');
}

$('closeProfile').addEventListener('click', () => $('profileModal').classList.add('hidden'));
$('profileModal').addEventListener('click', (e) => { if (e.target === $('profileModal')) $('profileModal').classList.add('hidden'); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('profileModal').classList.add('hidden'); });

// ── charts, drawn by hand so numbers never clip at any width ─────────
function renderDonut(total, recidivist) {
  const svg = $('donut');
  const frac = total > 0 ? recidivist / total : 0;
  const R = 62, r = 40, cx = 75, cy = 75, a = frac * 2 * Math.PI;
  const arc = (start, end, fill) => {
    const x1 = cx + R * Math.cos(start), y1 = cy + R * Math.sin(start);
    const x2 = cx + R * Math.cos(end), y2 = cy + R * Math.sin(end);
    const big = end - start > Math.PI ? 1 : 0;
    return `<path d="M ${x1} ${y1} A ${R} ${R} 0 ${big} 1 ${x2} ${y2} L ${cx + r * Math.cos(end)} ${cy + r * Math.sin(end)} A ${r} ${r} 0 ${big} 0 ${cx + r * Math.cos(start)} ${cy + r * Math.sin(start)} Z" fill="${fill}" />`;
  };
  svg.innerHTML = arc(0, a, '#e8710a') + (frac < 1 ? arc(a, 2 * Math.PI, '#3a3f46') : '')
    + `<text x="75" y="70" class="cx">${Math.round(frac * 100)}%</text>`
    + `<text x="75" y="88" class="cx2">recidivist</text>`;
  $('donutLegend').innerHTML = `<span class="lg sw-rec"></span>${recidivist} of ${total} banned IPs have ≥ 2 stored bans`;
}

// The events-per-day geometry is pure (`public/charts.js`); here we add en-US numbers to it and join SVG strings.
// The axis line spans the box the module itself declares — reading `chart.viewBox` keeps this file dependent only on
// what its import statement actually brings in (a name used without importing throws ReferenceError in the browser).
function renderSparkline(daily) {
  const svg = $('sparkline');
  const chart = sparkBars(daily.map((d) => ({ ...d, eventsLabel: n0(d.events) })));
  svg.setAttribute('viewBox', chart.viewBox);   // same box as index.html — the wrapper is a cross-check
  const viewW = Number(chart.viewBox.split(' ')[2]);   // '0 0 560 92' → width of the drawing band
  svg.innerHTML = [
    `<line x1="4" y1="${chart.axisBaseline}" x2="${viewW - 4}" y2="${chart.axisBaseline}" class="base"/>`,
    ...chart.bars.map((b) => `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="${b.fill}" rx="1.5"/>`),
    ...chart.labels.map((t) => `<text x="${t.x}" y="${t.y}" class="val">${esc(t.label)}</text>`),
    ...chart.dateLabels.map((t) => `<text x="${t.x}" y="${t.y}" class="ax">${esc(t.label)}</text>`),
  ].join('');
}

// ── bar rows: labels shortened (crowdsecurity/ prefix stripped, full name in the tooltip), sqrt-compressed
// bar heights live in public/charts.js; `full` is the untouched scenario name for topScenarios.
function renderBars(host, rows) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  host.innerHTML = rows.length === 0 ? '<div class="hint muted">no data yet</div>' : rows.map(([name, v, bans], i) => {
    const full = rows[i][3];   // topScenarios carries the original name; countries have none to restore
    const width = barWidthPct(v, max).toFixed(1);
    return `<div class="bar"><span class="lbl" title="${esc(full ?? name)}">${esc(name)}</span>
       <span class="track"><span style="width:${width}%"></span></span>
       <b>${n0(v)}</b>${bans !== null && bans !== undefined ? `<span class="bans">${n0(bans)} banned</span>` : ''}</div>`;
  }).join('');
}

// ── activity log ─────────────────────────────────────────────────────
let lastActivity = [];
function renderActivity(list) {
  if (list) lastActivity = list;
  $('activityLog').innerHTML = lastActivity.map((a) =>
    `<div class="line ${a.kind}"><span class="ts">${fmtTs(a.at)}</span>${esc(a.line)}</div>`).join('');
}

function banner(text, kind) {
  const b = $('banner');
  if (!text) { b.classList.add('hidden'); return; }
  b.className = `banner ${kind}`;
  b.textContent = text;
}

// ── settings form ────────────────────────────────────────────────────
function fillSettingsForm(s) {
  $('fLapiUrl').value = s.lapiUrl; $('fMachine').value = s.lapiMachine;
  $('fPass').value = s.lapiPassword; $('fBouncer').value = s.lapiBouncerKey;
  $('fPoll').value = s.pollIntervalSeconds; $('fRet').value = s.historyRetentionDays;
  $('fDur').value = s.permanentDuration; $('fPrefix').value = s.banReasonPrefix; $('fScenario').value = s.banScenario;
  $('fAutoBan').checked = s.autoBanEnabled; $('autoBanToggle').checked = s.autoBanEnabled;
  $('fGate').checked = s.scoring.safeCountryBanEnabled;
  $('fScoreGate').value = s.scoring.safeCountryBanScore;
  $('fSafe').value = (s.safeCountries ?? []).join(', ');
  $('fRecT').value = s.scoring.recidivistBanThreshold;
  $('fAgEvT').value = s.scoring.aggressiveEventThreshold;
  $('fAgScT').value = s.scoring.aggressiveScenarioThreshold;
  $('fEvW').value = s.scoring.eventWeight; $('fScW').value = s.scoring.scenarioWeight; $('fBanW').value = s.scoring.banWeight;
  $('fNotify').checked = s.notificationsEnabled !== false;
  $('fWebhook').value = s.notifyWebhookUrl ?? '';
  $('fNotifyFmt').value = s.notifyFormat === 'discord' ? 'discord' : s.notifyFormat === 'json' ? 'json' : 'text';
  // Working rows for the dedicated Blocklists tab, painted from `/api/state` settings — canonical floors/URLs as saved.
  uiLists = (s.blocklists ?? []).map(cleanBlockRow);
  renderBlockRows();
  updateHints();
}

function collectForm() {
  const num = (id, fallback) => { const v = Number($(id).value); return Number.isFinite(v) ? v : fallback; };
  return {
    lapiUrl: $('fLapiUrl').value.trim(), lapiMachine: $('fMachine').value.trim(),
    lapiPassword: $('fPass').value, lapiBouncerKey: $('fBouncer').value,
    pollIntervalSeconds: num('fPoll', settings.pollIntervalSeconds),
    historyRetentionDays: num('fRet', settings.historyRetentionDays),
    permanentDuration: $('fDur').value.trim() || settings.permanentDuration,
    banReasonPrefix: $('fPrefix').value.trim(), banScenario: $('fScenario').value.trim(),
    autoBanEnabled: $('fAutoBan').checked, notificationsEnabled: $('fNotify').checked,
    notifyWebhookUrl: $('fWebhook').value.trim(),
    // `discord` sends {"content": …} payloads split under 2000 characters; text/json stay ntfy-shaped.
    notifyFormat: ['json', 'discord'].includes($('fNotifyFmt').value) ? $('fNotifyFmt').value : 'text',
    blocklists: collectBlocklists(),   // dedicated tab rows as collected (canonical floors; URL-empty rows drop server-side too)
    safeCountries: $('fSafe').value.split(',').map((c) => c.trim()).filter(Boolean),
    scoring: {
      recidivistBanThreshold: num('fRecT', settings.scoring.recidivistBanThreshold),
      aggressiveEventThreshold: num('fAgEvT', settings.scoring.aggressiveEventThreshold),
      aggressiveScenarioThreshold: num('fAgScT', settings.scoring.aggressiveScenarioThreshold),
      eventWeight: num('fEvW', settings.scoring.eventWeight),
      scenarioWeight: num('fScW', settings.scoring.scenarioWeight),
      banWeight: num('fBanW', settings.scoring.banWeight),
      safeCountryBanEnabled: $('fGate').checked,
      safeCountryBanScore: num('fScoreGate', settings.scoring.safeCountryBanScore),
    },
  };
}

function updateHints() {
  const gate = $('fGate').checked, score = Number($('fScoreGate').value) || 0;
  $('gateSummary').textContent = !gate
    ? 'Safe list is ABSOLUTELY protected: the threshold is ignored, safe countries are never auto-banned.'
    : `Safe-list protection relative to composite score ${n0(score)} (safe country banned permanently at/above it).`;

  const ev = Number($('fEvW').value), sc = Number($('fScW').value), bn = Number($('fBanW').value);
  $('formulaPreview').textContent = `score = events × ${ev} + scenarios × ${sc} + bans × ${bn}`;

  // Webhook shape preview: what the configured URL will actually receive, and a warning when the format and the
  // host disagree (a Discord webhook with text/json bodies is exactly the HTTP 400 case).
  $('webhookHint').textContent = webhookHint($('fWebhook').value.trim(), $('fNotifyFmt').value);
}
['fGate', 'fScoreGate', 'fEvW', 'fScW', 'fBanW', 'fWebhook', 'fNotifyFmt'].forEach((id) => $(id).addEventListener('input', updateHints));

function webhookHint(url, format) {
  if (!url) return 'No webhook: alerts stay in the activity log only.';
  const discordish = /discordapp\.com|discord\.com/.test(url);
  const discordPath = /\/api\/webhooks\//.test(url);
  if (format === 'discord') {
    return discordPath
      ? 'Discord payload {"content": …} — long alerts are split into messages under 2000 characters.'
      : 'Format Discord but this URL has no /api/webhooks/ path: pick a real Discord webhook URL or switch format to text/json.';
  }
  if (discordish) return 'This looks like a Discord webhook: set the format to Discord, otherwise Discord rejects the body with HTTP 400.';
  return `${format === 'json' ? 'JSON {"title","message"}' : 'plain text + Title header'} — one alert per notification.`;
}

$('addBlockListBtn').addEventListener('click', () => { addBlockList(); $('blockMsg').textContent = '+ Add list: fill the URL, set schedule/grace/cap, then Save lists.'; });

async function submitSettings(form) {
  const r = await fetch('/api/settings', { method: 'POST', body: JSON.stringify(form) }).then((x) => x.json());
  if (r.ok) { settings = form; uiLists = form.blocklists.map(cleanBlockRow); renderBlockRows(); }   // working rows reflect the saved canonical floors/URLs
  return r;
}

$('saveBtn').addEventListener('click', async () => {
  const r = await submitSettings(collectForm());
  $('settingsMsg').textContent = r.ok ? 'Settings applied.' : `Save failed: ${r.message}`;
  if (r.storeWarning) banner(r.storeWarning, 'warn');
});

$('blockSaveBtn').addEventListener('click', async () => {
  const r = await submitSettings(collectForm());
  $('blockMsg').textContent = r.ok ? `Saved ${settings.blocklists.length} list row(s).` : `Save failed: ${r.message}`;
  if (r.storeWarning) banner(r.storeWarning, 'warn');
});

$('testBtn').addEventListener('click', async () => {
  const r = await fetch('/api/test', { method: 'POST' }).then((x) => x.json());
  $('settingsMsg').textContent = r.ok ? `Connection to ${settings.lapiUrl} is live.` : `Test failed: ${r.message}`;
});

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Timestamps render in one fixed form: `dd/mm/yyyy, hh:mm:ss` built by hand from the Date's local fields. A locale call
// (`toLocaleString('en-GB', …)`) varies its separator and digits between ICU versions (a Node 20 runner prints U+202F where a
// browser prints a space), so what the page shows — and therefore what the filter box can match — would not be stable.
const pad2 = (n) => String(n).padStart(2, '0');
const fmtTs = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}, ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

loadState();

// Named exports for the offline UI tests (`tests/render.test.js`, `tests/grid.test.js`): they execute this exact file under a minimal DOM shim in
// Node, so the render path a browser runs is verified without a browser — charts, stripped scenario labels, guard hints, grid sorting + filter matching,
// the optimistic ban/unban row removal, and now the dedicated Blocklists tab rows (+ Add list / collect). `loadState` is exported too: a fresh page must paint from `/api/state` alone (no SSE frame,
// no "Refresh now" click) — including fillSettingsForm painting the working rows from `/api/state` settings.
// The page itself loads app.js as an ES module and ignores these; zero dependencies stay.
export { renderCycle, guard, progressMarkup, loadState, searchCandidate, searchBanned, fillSettingsForm, collectBlocklists, addBlockList, renderBlockRows, setBatch, appendBatch, dropCandidate, restoreCandidate, dropBanned, restoreBanned, setLayoutColumns, setWidth, resetColumnWidths, colgroupMarkup, getLayoutState, setDashboardOrder, resetLayoutAll, applyDashboardOrder, flipReorder };
// ── test seam (harmless in a browser) ───────────────────────────────────────────────────────────────────────────────────
// The SSE wiring runs once at module init and `es` is a const binding, so a Node harness that imports this file twice gets
// the cached instance — its EventSource belongs to the first DOM shim — and cannot reach the second one's handlers. This
// export gives a test exactly that: it re-runs app.js's own `wireSse`, then hands back a fresh EventSource whose listeners
// are the page's shipped handler bodies. Nothing changes for a real page, which never calls it.
export const __testRebindEventSource = () => {
  if (globalThis.EventSource === undefined) return null;   // a page without EventSource has no SSE wiring to rebind

  // `es` is const, and an ES-class method sits on the prototype as a read-only own property — so neither instance can be
  // redirected. Instead the seam hands `wireSse` a recorder object whose `addEventListener` collects what gets wired;
  // nothing global is touched, so the page's own EventSource keeps behaving normally. The collected functions are the real
  // handler bodies, closing over the page's module state (`lastActivity`, `setStatus`, …) — no copied logic anywhere, and
  // they read `e.data` as a string exactly as a browser delivers it.
  const frames = {};
  wireSse({ addEventListener: (event, fn) => { frames[event] = fn; } });

  const next = new EventSource('/events');                // the instance a test can inspect and fire frames through
  Object.assign(next, { handlers: frames });              // real handler bodies, exposed for one test that needs them
  return next;
};
