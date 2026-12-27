// Ouroboros dashboard. Build-free; data comes from the local API.
// Untrusted text (paths, quotes, descriptions, diffs) is always set via text nodes.
//
// Pages, one question each:
//   Inbox      what waits for your decision (grouped by project, then by target file)
//   Home       is it working? (lessons saved and used, skills leaned on, what is idle, review yield);
//              its hash stays `#overview`
//   Learned    every lesson, by day, with what it changed and undo
//   Knowledge  what Claude knows (skills, memories, instruction files,
//              and a graph of how they connect)
//   Activity   what happened (sessions, reviews, proposals, dropped, corrections)
//   System     effect, health and cost (corrections, capture, reviewer, quality, budgets, problems)
//
// Page state lives in the URL hash: `#<tab>[/<segment or anchor>][?filters]`, e.g.
// `#learned?q=deploy&project=…` or `#activity/proposals?kind=skill&days=90`.
// Lists are paged by the server ("Showing 50 of 1,240" and "Load more").

import * as d3 from './d3.min.js';

const view = document.getElementById('view');
const tooltip = document.getElementById('tooltip');
const rangeSelect = document.getElementById('range');
const rangeWrap = document.getElementById('range-wrap');
const tabsEl = document.querySelector('.tabs');

/** Rows per page of a list, and per group of the inbox before "Load more". */
const PAGE = 50;
const INBOX_PER_GROUP = 20;
const INTERVAL_NOTE = 'The 95% interval is approximate: it treats every turn as independent, but corrections cluster by session, so the true interval is wider.';
/** Relative times ("3 h ago") up to this age; older ones show the date. */
const RELATIVE_FOR_MS = 7 * 86_400_000;
const SEARCH_DEBOUNCE_MS = 200;

const state = {
  tab: null,
  nav: { tab: null, sub: '', params: new URLSearchParams() },
  counts: null,
  home: null,
  projects: [],
  /** Rows loaded per list (by list key), so a re-render after an action keeps them. */
  loaded: {},
  overviewSig: null,
};

// ---------- DOM helpers ----------
const SVG_NS = 'http://www.w3.org/2000/svg';

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v; // CSSOM: allowed under the page's CSP
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, v);
  for (const c of children.flat()) if (c) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

// One stroke icon set, 16px grid, drawn here (no glyphs or emoji).
const ICONS = {
  inbox: 'M2 9.5h3.2l1 2h3.6l1-2H14 M3.6 3h8.8L14 9.5V13H2V9.5z',
  check: 'M3.5 8.5l3 3 6-7',
  x: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  undo: 'M6 3.5L3 6.5l3 3 M3 6.5h6.5a3.5 3.5 0 0 1 0 7H8',
  archive: 'M2.5 3.5h11v3h-11z M3.5 6.5v6h9v-6 M6.5 9h3',
  alert: 'M8 2.5l6 10.5H2z M8 6.5v3 M8 11.4v.1',
  info: 'M8 1.8a6.2 6.2 0 1 0 0 12.4a6.2 6.2 0 1 0 0-12.4z M8 7.2v3.8 M8 5v.1',
  sun: 'M8 5.3a2.7 2.7 0 1 0 0 5.4a2.7 2.7 0 1 0 0-5.4z M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1',
  moon: 'M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8z',
  refresh: 'M13 2.5v3.5H9.5 M12.6 6A5.2 5.2 0 1 0 13.2 9',
  wrench: 'M10.4 2.6a3 3 0 0 0-3.6 3.9L2.6 10.7l2.7 2.7 4.2-4.2a3 3 0 0 0 3.9-3.6l-1.9 1.9-1.8-.5-.5-1.8z',
  arrow: 'M3 8h10 M9 4l4 4-4 4',
  file: 'M4 1.8h5l3 3v9.4H4z M9 1.8v3h3',
  sortDown: 'M8 3.5v9 M4.5 9l3.5 3.5L11.5 9',
  sortUp: 'M8 12.5v-9 M4.5 7L8 3.5 11.5 7',
  sortBoth: 'M5 6l3-3 3 3 M5 10l3 3 3-3',
};
function icon(name) {
  return s('svg', { class: 'i', viewBox: '0 0 16 16', 'aria-hidden': 'true' }, s('path', { d: ICONS[name] }));
}

const fmt = {
  int: (n) => (n ?? 0).toLocaleString('en-US'),
  compact: (n) => Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n ?? 0),
  usd: (n) => (n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : n > 0 ? `$${n.toFixed(4)}` : '$0'),
  pct: (n) => `${Math.round(n)}%`,
  rate: (n) => (n === null || n === undefined ? '—' : n.toFixed(1)),
  date(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const opts = { month: 'short', day: 'numeric' };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString('en-US', opts);
  },
  datetime: (ts) => (ts ? new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'),
  ago(ts) {
    if (!ts) return 'never';
    const m = Math.round((Date.now() - ts) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    const hr = Math.round(m / 60);
    if (hr < 36) return `${hr} h ago`;
    return `${Math.round(hr / 24)} days ago`;
  },
  /** Relative for the last week, the date after that. */
  when: (ts) => (!ts ? 'never' : Date.now() - ts < RELATIVE_FOR_MS ? fmt.ago(ts) : fmt.date(ts)),
  day: (key) => new Date(`${key}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
  plural: (n, one, many = `${one}s`) => `${fmt.int(n)} ${n === 1 ? one : many}`,
};

/** A path as the user reads it: the home folder as `~`, forward slashes. */
function tilde(file) {
  const f = String(file || '').replace(/\\/g, '/');
  const home = state.home;
  if (!home) return f;
  const lower = f.toLowerCase();
  const hl = home.toLowerCase();
  return lower === hl ? '~' : lower.startsWith(`${hl}/`) ? `~${f.slice(home.length)}` : f;
}

/** The project's display name: from the server when the row carries it. */
function projectName(row) {
  if (row?.project_name) return row.project_name;
  if (row?.cwd) return String(row.cwd).split(/[\\/]/).filter(Boolean).pop() || row.cwd;
  if (!row?.project) return '—';
  // Claude Code project keys look like "C--Users-me-source-repos-app".
  return String(row.project).split('-').filter(Boolean).pop() || row.project;
}

/** "…/acme-deploy/SKILL.md" → { dir: "skills/acme-deploy/", name: "SKILL.md" }. */
function fileLabel(file) {
  const parts = String(file || '').split(/[\\/]/).filter(Boolean);
  const name = parts.pop() || file;
  return { dir: parts.slice(-2).join('/') + (parts.length ? '/' : ''), name };
}

const KIND_NAME = { skill: 'skill', rules: 'rule file', instructions: 'CLAUDE.md', memory: 'memory', profile: 'profile (retired)' };

/** Notes start with "adds to <path>: …" or "✎ corrects <path>: …"; keep the reason. */
function reasonOf(note) {
  return String(note || '')
    .replace(/^✎\s*/, '')
    .replace(/^(adds to|corrects|for)\s.+?\.md(\s›\s[^:]+)?:\s*/i, '')
    .replace(/^conflict(\s+with\s+#\d+)?:\s*/i, '')
    .replace(/^fix in the project(\s*\[[^\]]*\])?:\s*/i, '');
}

async function api(name, params = {}) {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const q = new URLSearchParams(clean).toString();
  const res = await fetch(`/api/${name}${q ? `?${q}` : ''}`);
  if (!res.ok) {
    let message = `${name}: HTTP ${res.status}`;
    try { message = (await res.json()).message || message; } catch { /* not JSON */ }
    throw new Error(message);
  }
  return res.json();
}

/** Promise.allSettled as values or Error objects, so one failed request only empties its own section. */
async function settle(promises) {
  return (await Promise.allSettled(promises)).map((r) => (r.status === 'fulfilled' ? r.value : (r.reason instanceof Error ? r.reason : new Error(String(r.reason)))));
}
const failed = (x) => x instanceof Error;

function sectionError(err, what = 'this section') {
  return h('div', { class: 'panel section-error', role: 'alert' }, icon('alert'),
    h('div', {}, h('b', {}, `Could not load ${what}. `), String(err?.message || err), ' Reload the page to try again.'));
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function showTip(target, ...lines) {
  tooltip.replaceChildren(...lines.filter(Boolean));
  tooltip.hidden = false;
  const r = target.getBoundingClientRect();
  const t = tooltip.getBoundingClientRect();
  let x = r.left + r.width / 2 - t.width / 2;
  x = Math.max(8, Math.min(x, window.innerWidth - t.width - 8));
  let y = r.top - t.height - 8;
  if (y < 64) y = r.bottom + 8;
  tooltip.style.left = `${x}px`;
  tooltip.style.top = `${y}px`;
}
function hideTip() { tooltip.hidden = true; }

/** A small static table (chart fallbacks). */
function table(columns, rows, { empty = 'Nothing yet.' } = {}) {
  if (!rows.length) return h('div', { class: 'empty' }, h('p', {}, empty));
  return h('div', { class: 'table-wrap' },
    h('table', {},
      h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.num ? 'num' : null, scope: 'col' }, c.label)))),
      h('tbody', {}, rows.map((r) => h('tr', {}, columns.map((c) => h('td', { class: c.num ? 'num' : null }, c.render(r))))))));
}

function cellMain(primary, secondary, { clamp = false } = {}) {
  return h('div', {}, h('div', { class: 'primary' }, primary), secondary ? h('div', { class: `secondary${clamp ? ' clamp2' : ''}` }, secondary) : null);
}

/** Budget meter: warning at 80%, critical at 100%. `plain` for values that aren't budgets. */
function meter(value, limit, { plain = false, label } = {}) {
  const ratio = limit ? value / limit : 0;
  const cls = plain ? 'meter' : ratio >= 1 ? 'meter over' : ratio >= 0.8 ? 'meter warn' : 'meter';
  return h('div', { class: cls, role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': limit, 'aria-valuenow': value },
    h('span', { style: `width:${Math.min(100, ratio * 100).toFixed(1)}%` }));
}

function confidence(c) {
  return h('span', { class: 'conf', title: 'Confidence' }, meter(c || 0, 1, { plain: true, label: 'Confidence' }), fmt.pct((c || 0) * 100));
}

function pill(text, tone = '', dot = null) {
  return h('span', { class: `pill ${tone}` }, dot ? h('span', { class: `dot ${dot}` }) : null, text);
}

function emptyState(title, text, iconName = 'check') {
  return h('div', { class: 'empty' }, icon(iconName), h('h2', {}, title), text ? h('p', {}, text) : null);
}

let clampSeq = 0;
/** Long text, clamped to a few lines with a toggle when it overflows. */
function clampText(text, tag = 'p') {
  const id = `clamp-${++clampSeq}`;
  const el = h(tag, { class: 'clamp', id }, text);
  const more = h('button', { class: 'more', type: 'button', hidden: true, 'aria-expanded': 'false', 'aria-controls': id }, 'Show more');
  more.addEventListener('click', () => {
    const open = el.classList.toggle('open');
    more.textContent = open ? 'Show less' : 'Show more';
    more.setAttribute('aria-expanded', String(open));
  });
  requestAnimationFrame(() => { if (el.scrollHeight > el.clientHeight + 2) more.hidden = false; });
  return h('div', {}, el, more);
}

function disclose(label, ...content) {
  return h('details', { class: 'disclose' }, h('summary', {}, label), ...content);
}

/** Name a <details> so a re-render keeps it open. */
function keyed(el, dk) {
  el.dataset.dk = dk;
  return el;
}

// ---------- URL state ----------
/** `#tab/sub?a=1` → { tab, sub, params }. */
function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#/, '');
  const [path, query = ''] = raw.split('?');
  const [tab = '', sub = ''] = path.split('/');
  return { tab, sub: decodeURIComponent(sub), params: new URLSearchParams(query) };
}

function hashOf(tab, sub, params) {
  const q = new URLSearchParams([...params].filter(([, v]) => v !== '' && v !== null && v !== undefined)).toString();
  return `#${tab}${sub ? `/${encodeURIComponent(sub)}` : ''}${q ? `?${q}` : ''}`;
}

/** Filters that follow the user from page to page. */
const SHARED = ['project'];

/**
 * Change the page state in the URL. `set` maps parameters to values (empty removes them);
 * `push` adds a history entry (back returns to it), otherwise the entry is replaced.
 */
function setNav({ tab = state.nav.tab, sub = state.nav.sub, set = {}, keep = true, push = true } = {}) {
  const params = new URLSearchParams(keep ? state.nav.params : [...state.nav.params].filter(([k]) => SHARED.includes(k)));
  for (const [k, v] of Object.entries(set)) {
    if (v === '' || v === null || v === undefined || v === false) params.delete(k);
    else params.set(k, String(v));
  }
  const hash = hashOf(tab, sub, params);
  state.nav = { tab, sub, params };
  if (hash !== location.hash) history[push ? 'pushState' : 'replaceState'](null, '', hash);
  paintNavLinks();
}

/** Navigate: new URL state, then a full render of the page. */
function go(opts, renderOpts = {}) {
  setNav(opts);
  state.tab = state.nav.tab;
  return render(renderOpts);
}

const param = (k, fallback = '') => state.nav.params.get(k) ?? fallback;

/** Navigation links carry the shared filters (the project), so the filter follows the user. */
function paintNavLinks() {
  const project = state.nav.params.get('project');
  for (const a of document.querySelectorAll('.tabs a')) {
    const keepsProject = ['inbox', 'learned', 'knowledge', 'activity'].includes(a.dataset.tab);
    a.setAttribute('href', `#${a.dataset.tab}${project && keepsProject ? `?project=${encodeURIComponent(project)}` : ''}`);
  }
}

// ---------- write actions ----------
let actionToken = null;

async function act(action, id) {
  // The token belongs to one server start: after a restart the open page's token is refused
  // ("bad token"), so fetch it again and retry once.
  const send = async () => {
    if (!actionToken) actionToken = (await api('token')).token;
    const r = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ouroboros-Token': actionToken },
      body: JSON.stringify({ action, id }),
    });
    return { res: r, body: await r.json().catch(() => ({})) };
  };
  let { res, body } = await send();
  if (res.status === 403 && body.error === 'bad token') {
    actionToken = null;
    ({ res, body } = await send());
  }
  if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`);
  return body;
}

const toastEl = document.getElementById('toast');
function toast(text, bad = false) {
  toastEl.textContent = text;
  toastEl.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toastEl._t);
  toastEl._t = setTimeout(() => { toastEl.className = 'toast'; }, 5000);
}

/** Every status an action can end in, as a sentence (the reason, when there is one, follows). */
const STATUS_TEXT = {
  not_found: 'It is no longer there: someone or something already decided it.',
  nothing: 'Nothing to undo: that change was already undone.',
  ambiguous: 'More than one learning matches; nothing was archived.',
  refused: 'Not archived: Ouroboros only changed this file, it did not create it. Undo its changes instead.',
  stale: 'The file changed since this was composed. Check it against knowledge again, then decide.',
  over_budget: 'Not saved: it would go over a budget.',
  duplicate: 'Not saved: it is already known.',
  rejected: 'Not saved: it did not pass the checks.',
  invalid: 'This cannot be done here.',
  error: 'Something went wrong while saving.',
  conflict: 'Not saved: it contradicts something already written. It is in the inbox as a conflict.',
  queued: 'It waits in the inbox.',
  busy: 'Another session is checking the inbox right now; it will pick these up.',
  budget: 'Stopped: this month’s reviewer budget is spent.',
  waiting: 'Saved your choice; the change will be composed at the next check.',
  skipped: 'Skipped.',
  changed: 'The inbox changed since this page loaded, so nothing was decided.',
  unknown: 'Done, with an unexpected result.',
};
const sentence = (r) => {
  const base = STATUS_TEXT[r.status] || STATUS_TEXT.unknown;
  const reason = r.reason ? ` (${String(r.reason).replace(/\.$/, '')})` : '';
  return `${base.replace(/\.$/, '')}${reason}.`;
};
const ACTION_LABEL = {
  undo: (r) => (r.status === 'undone' ? `Undone: ${r.title || r.id}` : sentence(r)),
  undo_change: (r) => (r.status === 'undone' ? `Change undone: ${r.title || ''}` : sentence(r)),
  undo_batch: (r) => (r.status === 'undone' ? `Undone: ${r.title || 'the change'}` : sentence(r)),
  pin: (r) => (r.status === 'kept' ? 'Kept: it will not be archived automatically' : r.status === 'unkept' ? 'Maintenance may archive it if it goes unused' : sentence(r)),
  forget: (r) => (r.status === 'archived' ? `Archived: ${r.title}` : sentence(r)),
  confirm: (r) => (r.status === 'confirmed' ? 'Confidence raised' : sentence(r)),
  approve: (r) => (r.status === 'created' || r.status === 'patched' ? `Saved: ${r.title}${r.rebased ? ' (applied on top of the newer file)' : ''}`
    : r.status === 'duplicate' ? `Already saved${r.target ? ` in ${r.target}` : ''}: nothing new was written, and the entry left the inbox` : sentence(r)),
  reject: (r) => (r.status === 'rejected_by_user' ? (r.recompose ? 'Removed; the rest of the change was composed again' : 'Rejected') : sentence(r)),
  triage_queue: (r) => (r.status !== 'done' ? sentence(r) : `Checked ${fmt.int(r.total)}${r.recomposed ? ` and recomposed ${r.recomposed}` : ''}: ${fmt.int(r.kept)} new, ${fmt.int(r.routed)} to files, ${fmt.int(r.dropped)} dropped, ${fmt.int(r.merged)} merged, ${fmt.int(r.suggested)} fixes (${fmt.usd(r.cost)})`),
  finding_done: (r) => (r.status === 'fixed' ? 'Marked as done' : sentence(r)),
  dismiss: (r) => (r.status === 'dismissed' ? 'Dismissed' : sentence(r)),
  resolve_conflict: (r) => (r.status === 'composed' ? `Composed as a change to approve: ${r.title}` : r.status === 'rejected_by_user' ? 'The current rule stands' : sentence(r)),
  restore: (r) => (r.status === 'restored' ? 'Back in the inbox' : sentence(r)),
  approve_many: (r) => (r.status === 'changed' ? `The inbox changed: ${fmt.plural(r.total, 'entry', 'entries')} match now. Nothing was decided; check and confirm again.`
    : `Saved ${fmt.int(r.saved)} of ${fmt.int(r.total)}${r.already ? `; ${fmt.int(r.already)} already saved` : ''}${r.other ? `; ${fmt.int(r.other)} not saved and still in the inbox (stale, over a budget, or an error)` : ''}`),
  reject_many: (r) => (r.status === 'changed' ? `The inbox changed: ${fmt.plural(r.total, 'entry', 'entries')} match now. Nothing was decided; check and confirm again.` : `Rejected ${fmt.int(r.rejected)}`),
};
const BAD = ['conflict', 'error', 'not_found', 'nothing', 'ambiguous', 'stale', 'rejected', 'over_budget', 'refused', 'invalid', 'changed', 'budget'];
/** Whether an action's answer is shown as not done: a bad status, or a bulk approval that left some waiting. */
const notDone = (action, r) => BAD.includes(r.status) || (action === 'approve_many' && r.other > 0);

/** The row or card a control belongs to, and the ones after it, for focus after an action. */
function focusCandidates(btn) {
  const own = btn.closest('[data-entry]');
  if (!own) return [];
  const all = [...view.querySelectorAll('[data-entry]')];
  const i = all.indexOf(own);
  return [own, ...all.slice(i + 1), ...all.slice(0, i).reverse()].map((e) => e.dataset.entry);
}

/**
 * A button that runs an action; `confirmText` asks for a second click first (it stays
 * armed until the user clicks elsewhere or presses Escape).
 */
function actionButton(label, action, id, { confirmText, title, variant = '', iconName, small = false, busyText, fk } = {}) {
  const btn = h('button', { class: `btn ${variant}${small ? ' small' : ''}`, type: 'button', title, 'data-fk': fk || `act:${action}:${typeof id === 'object' ? JSON.stringify(id) : id}` });
  const paint = (text) => btn.replaceChildren(...(iconName ? [icon(iconName)] : []), text);
  paint(label);
  let armed = false;
  const disarm = () => {
    if (!armed) return;
    armed = false;
    paint(label);
    btn.classList.remove('armed');
  };
  btn.addEventListener('blur', disarm);
  btn.addEventListener('keydown', (e) => { if (e.key === 'Escape' && armed) { e.preventDefault(); disarm(); } });
  btn.addEventListener('click', async () => {
    if (confirmText && !armed) {
      armed = true;
      paint(confirmText);
      btn.classList.add('armed');
      return;
    }
    armed = false;
    btn.classList.remove('armed');
    const candidates = focusCandidates(btn);
    const ownKey = btn.dataset.fk;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    if (busyText) paint(busyText);
    try {
      const r = await act(action, id);
      toast(ACTION_LABEL[action](r), notDone(action, r));
      await render({ keepScroll: true, focus: { fk: ownKey, entries: candidates } });
    } catch (err) {
      toast(String(err.message), true);
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      paint(label);
    }
  });
  return btn;
}

function pageHead(title, text, ...right) {
  return h('div', { class: 'page-head' },
    h('div', {}, h('h1', { tabindex: '-1' }, title), text ? h('p', {}, text) : null),
    right.filter(Boolean).length ? h('div', { class: 'btn-row' }, ...right) : null);
}

function sectionHead(title, text, ...right) {
  return h('div', { class: 'section-head' },
    h('div', {}, h('h2', {}, title), text ? h('p', {}, text) : null),
    right.filter(Boolean).length ? h('div', { class: 'btn-row' }, ...right) : null);
}

function segmented(options, current, onPick, label) {
  return h('div', { class: 'segmented', role: 'group', 'aria-label': label }, options.map(([value, text, n]) =>
    h('button', { type: 'button', 'aria-pressed': String(current === value), 'data-fk': `seg:${label}:${value}`, onclick: () => onPick(value) },
      text, n !== undefined && n !== null ? h('span', { class: 'n' }, fmt.int(n)) : null)));
}

function selectControl(value, options, label, onChange, { fk } = {}) {
  const el = h('select', { 'aria-label': label, 'data-fk': fk || `select:${label}` },
    options.map(([v, text]) => h('option', { value: v, selected: v === value }, text)));
  el.addEventListener('change', () => onChange(el.value));
  return el;
}

/** The Project filter shared by Inbox, Knowledge and Activity (kept in the URL). */
function projectFilter() {
  if (state.projects.length < 2 && !param('project')) return null;
  return selectControl(param('project'), [['', 'All projects'], ...state.projects.map((p) => [p.id, p.name])], 'Project',
    (v) => go({ set: { project: v, offset: '' } }));
}

function searchBox(value, placeholder, onSearch, fk) {
  const input = h('input', { type: 'search', value, placeholder, 'aria-label': placeholder, 'data-fk': fk, autocomplete: 'off', spellcheck: 'false' });
  const run = debounce(() => onSearch(input.value.trim()), SEARCH_DEBOUNCE_MS);
  input.addEventListener('input', run);
  return input;
}

// ---------- paged lists ----------
/** Focus a row (or its own heading) after it appears. */
function focusRow(el) {
  if (!el) return;
  const target = el.querySelector('[data-row-focus]') || el;
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest' });
}

/**
 * A list the server pages: the first page is given, "Load more" fetches the next one.
 * `list` is the element rows go into (a <ul>, a <tbody>, a grid); `key` remembers how many
 * rows were loaded so a re-render after an action keeps them.
 */
function paged({ key, first, load, list, row, size = PAGE, noun = ['item', 'items'] }) {
  let shown = 0;
  let total = first.total;
  const status = h('span', { class: 'list-status', role: 'status' });
  const more = h('button', { class: 'btn small', type: 'button', 'data-fk': `more:${key}` }, 'Load more');
  const foot = h('div', { class: 'list-foot' }, status, more);
  const add = (rows) => {
    const els = rows.map(row).filter(Boolean);
    list.append(...els);
    shown += rows.length;
    return els;
  };
  // A list that fits on its first page needs no footer; one that was paged keeps its count.
  let paged = false;
  const paint = () => {
    status.textContent = shown < total ? `Showing ${fmt.int(shown)} of ${fmt.int(total)}` : `All ${fmt.int(total)} ${total === 1 ? noun[0] : noun[1]} shown`;
    more.hidden = shown >= total;
    foot.hidden = !total || (!paged && shown >= total);
  };
  add(first.rows);
  paged = shown < total;
  paint();
  more.addEventListener('click', async () => {
    // Busy, not disabled: a disabled button would drop keyboard focus to the page.
    if (more.getAttribute('aria-busy') === 'true') return;
    more.setAttribute('aria-busy', 'true');
    more.textContent = 'Loading…';
    try {
      const r = await load(shown, size);
      total = r.total;
      const els = add(r.rows);
      state.loaded[key] = shown;
      paint();
      if (more.hidden) focusRow(els[0]);
    } catch (err) {
      toast(`Could not load more: ${err.message}`, true);
    } finally {
      more.removeAttribute('aria-busy');
      more.textContent = 'Load more';
    }
  });
  return foot;
}

/** How many rows to ask for first: a page, or what was loaded before a re-render. */
const firstLimit = (key, size = PAGE) => Math.min(500, Math.max(size, state.loaded[key] || 0));

/**
 * A table with optional server-side sorting: columns with `sort` get a button in the
 * header and `aria-sort`. Cells carry their column label for the stacked mobile layout.
 */
function dataTable(columns, { sort, dir, onSort, stack = false, fkPrefix = 'sort' } = {}) {
  const tbody = h('tbody');
  const head = h('tr', {}, columns.map((c) => {
    const cls = c.num ? 'num' : c.cls || null;
    if (!c.sort) return h('th', { class: cls, scope: 'col' }, c.label);
    const active = sort === c.sort;
    const nextDir = active ? (dir === 'asc' ? 'desc' : 'asc') : c.firstDir || 'desc';
    return h('th', { class: cls, scope: 'col', 'aria-sort': active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none' },
      h('button', { class: 'sort', type: 'button', 'data-fk': `${fkPrefix}:${c.sort}`, onclick: () => onSort(c.sort, nextDir) },
        c.label, icon(active ? (dir === 'asc' ? 'sortUp' : 'sortDown') : 'sortBoth')));
  }));
  const row = (r) => h('tr', { 'data-entry': r._key || null },
    columns.map((c, i) => h('td', { class: [c.num ? 'num' : c.cls || '', i === 0 ? 'lead' : ''].join(' ').trim() || null, 'data-label': c.label || null }, c.render(r))));
  const el = h('div', { class: 'table-wrap' }, h('table', { class: stack ? 'stack' : null }, h('thead', {}, head), tbody));
  return { el, tbody, row };
}

// ---------- bar chart ----------
// Single series, vertical bars, 4px rounded data end, recessive grid, per-bar tooltip
// (hover and keyboard focus) and a table view so no value is hover-only. The bars are one
// tab stop: arrow keys move between days, each bar names its day and value.
function barChart({ title, sub, data, value, format, tip, emptyText = 'No data in this period', marker = null, height = 170, wide = false }) {
  const holder = h('div');
  const wrap = h('div', { class: `panel chart${wide ? ' wide' : ''}` },
    h('div', { class: 'chart-head' }, h('h3', {}, title), sub ? h('span', { class: 'sub' }, sub) : null), holder);
  let focusedDay = null;

  const draw = () => {
    const width = Math.max(240, holder.clientWidth || 600);
    const pad = { top: 8, right: 4, bottom: 22, left: 36 };
    const values = data.map(value);
    const max = Math.max(0, ...values.filter((v) => v !== null));
    const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, height, role: max ? 'group' : 'img', 'aria-label': max ? `${title}, by day. Arrow keys move between days.` : `${title}: ${emptyText}` });
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;
    if (!max) {
      svg.append(s('line', { x1: pad.left, x2: width - pad.right, y1: pad.top + innerH, y2: pad.top + innerH, stroke: 'var(--grid)' }),
        s('text', { x: width / 2, y: height / 2, 'text-anchor': 'middle', class: 'empty-text', 'aria-hidden': 'true' }, emptyText));
      holder.replaceChildren(svg);
      return;
    }
    const nice = niceMax(max);
    const integers = values.every((v) => v === null || Number.isInteger(v));
    const ticks = integers && nice <= 2 ? [0, nice] : [0, nice / 2, nice];
    const grid = s('g', { class: 'grid', 'aria-hidden': 'true' });
    const axis = s('g', { class: 'axis', 'aria-hidden': 'true' });
    for (const t of ticks) {
      const y = pad.top + innerH - (t / nice) * innerH;
      grid.append(s('line', { x1: pad.left, x2: width - pad.right, y1: y, y2: y }));
      axis.append(s('text', { x: pad.left - 6, y: y + 4, 'text-anchor': 'end' }, format(t)));
    }
    svg.append(grid, axis);
    const step = innerW / data.length;
    const gap = Math.min(2, step * 0.2);
    const bw = Math.max(1, Math.min(24, step - gap));
    const labelEvery = Math.ceil(data.length / Math.max(2, Math.floor(innerW / 64)));
    const bars = [];
    data.forEach((d, i) => {
      const v = values[i];
      const cx = pad.left + step * i + step / 2;
      if (i % labelEvery === 0) axis.append(s('text', { x: cx, y: height - 6, 'text-anchor': 'middle' }, fmt.day(d.day)));
      if (v === null) return;
      const bh = (v / nice) * innerH;
      const x = cx - bw / 2;
      const y0 = pad.top + innerH;
      const r = Math.min(4, bw / 2, bh);
      const bar = s('path', {
        class: 'bar', tabindex: -1, role: 'img', 'data-fk': `bar:${title}:${d.day}`,
        'aria-label': `${fmt.day(d.day)}: ${format(v)}. ${tip(d).slice(1).join('. ')}`,
        d: bh <= 0 ? `M${x},${y0} H${x + bw}` : `M${x},${y0} V${y0 - bh + r} Q${x},${y0 - bh} ${x + r},${y0 - bh} H${x + bw - r} Q${x + bw},${y0 - bh} ${x + bw},${y0 - bh + r} V${y0} Z`,
      });
      bar.dataset.day = d.day;
      const hit = s('rect', { class: 'hit', x: pad.left + step * i, y: pad.top, width: step, height: innerH, 'aria-hidden': 'true' });
      const show = () => showTip(bar, h('strong', {}, format(v)), ...tip(d).map((t) => h('div', { class: 'muted' }, t)));
      for (const el of [bar, hit]) {
        el.addEventListener('pointerenter', show);
        el.addEventListener('pointerleave', hideTip);
      }
      bar.addEventListener('focus', () => { focusedDay = d.day; show(); });
      bar.addEventListener('blur', hideTip);
      svg.append(hit, bar);
      bars.push(bar);
    });
    // Roving tab stop: the last day with data (or the one last focused) is the one Tab reaches.
    const current = bars.find((b) => b.dataset.day === focusedDay) || bars[bars.length - 1];
    if (current) current.setAttribute('tabindex', '0');
    svg.addEventListener('keydown', (e) => {
      const i = bars.indexOf(document.activeElement);
      if (i < 0) return;
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: bars.length - 1 }[e.key];
      if (next === undefined || !bars[next]) return;
      e.preventDefault();
      bars[i].setAttribute('tabindex', '-1');
      bars[next].setAttribute('tabindex', '0');
      bars[next].focus();
    });
    const mi = marker ? data.findIndex((d) => d.day === marker.day) : -1;
    if (mi >= 0) {
      const mx = pad.left + step * mi;
      svg.append(
        s('line', { class: 'marker', x1: mx, x2: mx, y1: pad.top, y2: pad.top + innerH, 'aria-hidden': 'true' }),
        // Near the right edge the label sits to the left of the rule.
        mx > width - 90
          ? s('text', { class: 'marker-label', x: mx - 4, y: pad.top + 10, 'text-anchor': 'end', 'aria-hidden': 'true' }, marker.label)
          : s('text', { class: 'marker-label', x: mx + 4, y: pad.top + 10, 'aria-hidden': 'true' }, marker.label));
    }
    const hadFocus = holder.contains(document.activeElement);
    holder.replaceChildren(svg);
    if (hadFocus) current?.focus();
  };
  requestAnimationFrame(draw);
  let lastWidth = 0;
  new ResizeObserver(() => { if (holder.clientWidth !== lastWidth) { lastWidth = holder.clientWidth; draw(); } }).observe(holder);
  wrap.append(h('details', { class: 'table-view', 'data-dk': `table:${title}` }, h('summary', {}, 'Show as table'),
    table([{ label: 'Day', render: (d) => fmt.day(d.day) }, { label: title, num: true, render: (d) => (value(d) === null ? '—' : format(value(d))) }],
      data.filter((d) => value(d) !== null && value(d) !== 0))));
  return wrap;
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function dayOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------- diffs ----------
/** Word-level diff of two texts: [{ op: '=', '-' or '+', text }]. */
function wordDiff(a, b) {
  const A = a.split(/(\s+)/);
  const B = b.split(/(\s+)/);
  if (A.length * B.length > 250_000) return [{ op: '-', text: a }, { op: '+', text: b }];
  const L = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  const push = (op, text) => (out.length && out[out.length - 1].op === op ? (out[out.length - 1].text += text) : out.push({ op, text }));
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) { push('=', A[i]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) { push('-', A[i++]); } else { push('+', B[j++]); }
  }
  while (i < A.length) push('-', A[i++]);
  while (j < B.length) push('+', B[j++]);
  return legible(out);
}

/** A word or two shared by chance inside a rewrite make it unreadable: show old, then new, whole. */
function legible(parts) {
  const out = [];
  let was = '';
  let now = '';
  const flush = () => {
    if (was) out.push({ op: '-', text: was });
    if (now) out.push({ op: '+', text: now });
    was = now = '';
  };
  parts.forEach((p, i) => {
    if (p.op === '-') was += p.text;
    else if (p.op === '+') now += p.text;
    else if (i > 0 && i < parts.length - 1 && p.text.trim().split(/\s+/).length < 4) { was += p.text; now += p.text; } else { flush(); out.push(p); }
  });
  flush();
  return out;
}

/** One edit: unchanged context faint (trimmed), removed struck through, added highlighted. */
function editDiff(e) {
  if (e.move !== undefined) {
    return h('div', { class: 'diff' }, h('span', { class: 'diff-label' }, `${e.move.replace(/^#+\s*/, '')} \u2192 ${e.to} (${fmt.int(e.text.length)} characters, word for word)`),
      h('ins', {}, e.pointer), disclose('Text that moves', h('pre', { class: 'diff' }, e.text)));
  }
  if (e.append !== undefined) {
    return h('pre', { class: 'diff' }, h('span', { class: 'diff-label' }, `Added under "${e.section || 'end of file'}"`), h('ins', {}, e.append));
  }
  const parts = wordDiff(e.old || '', e.new || '');
  const trim = (t, end) => (t.length > 140 ? (end ? `…${t.slice(-140)}` : `${t.slice(0, 140)}…`) : t);
  return h('pre', { class: 'diff', 'aria-label': 'Proposed edit' }, parts.map((p, k) => (p.op === '+' ? h('ins', {}, p.text)
    : p.op === '-' ? h('del', {}, p.text)
      : h('span', { class: 'ctx' }, k === 0 ? trim(p.text, true) : k === parts.length - 1 ? trim(p.text, false) : p.text))));
}

// ---------- Inbox ----------
function itemTitle(text, cls = 'item-title') {
  return h('h4', { class: cls, tabindex: '-1', 'data-row-focus': '' }, text);
}

function conflictCard(c) {
  const target = c.target ? fileLabel(c.target) : null;
  return h('article', { class: 'item attention', 'data-entry': c.key },
    itemTitle(c.title),
    h('div', { class: 'item-meta' },
      pill('Conflict', 'warn', 'warn'),
      target ? h('span', { title: tilde(c.target) }, 'with ', h('span', { class: 'mono' }, `${target.dir}${target.name}`)) : null,
      h('span', {}, `${projectName(c)} · ${fmt.datetime(c.session_started_at)}`)),
    h('div', { class: 'item-body' }, clampText(c.claim || c.summary)),
    c.note ? h('div', { class: 'item-reason' }, h('b', {}, 'Why it conflicts: '), reasonOf(c.note)) : null,
    c.evidence ? keyed(disclose('Evidence', h('div', { class: 'evidence' }, c.evidence)), `ev:${c.key}`) : null,
    h('div', { class: 'item-foot' },
      h('div', { class: 'btn-row' },
        actionButton('It is a new rule', 'resolve_conflict', `${c.id}:new`, { variant: 'primary', busyText: 'Composing…', title: 'Write it, correcting what the file says now. It comes back as a change to approve.' }),
        actionButton('Keep the current rule', 'resolve_conflict', `${c.id}:keep`, { title: 'Reject this learning' })),
      h('span', { class: 'small faint' }, 'A new rule comes back as a change for you to approve.')));
}

function changeCard(c) {
  const f = fileLabel(c.file);
  const stale = c.status === 'stale';
  return h('article', { class: `item${stale || c.changed ? ' attention' : ''}`, 'data-entry': c.key },
    h('h4', { class: 'item-title file-title', tabindex: '-1', 'data-row-focus': '' }, h('span', { class: 'dir' }, f.dir), f.name),
    h('div', { class: 'item-meta' },
      c.corrects ? pill('Correction', 'warn', 'warn') : pill('Addition', 'accent', 'info'),
      h('span', {}, KIND_NAME[c.kind] || c.kind),
      h('span', {}, fmt.plural(c.claims.length, 'learning')),
      h('span', {}, fmt.datetime(c.session_started_at || c.created_at))),
    h('div', { class: 'path', title: c.file }, tilde(c.file)),
    stale ? h('div', { class: 'callout' }, icon('alert'), h('div', {}, h('b', {}, 'Needs a new check. '), c.note || 'The file changed since this was composed.'))
      : c.changed ? h('div', { class: 'callout' }, icon('alert'), 'The file changed since this was composed. Approving re-applies the edits if they still fit.') : null,
    h('div', { class: 'diffs' }, c.edits.map(editDiff)),
    h('ol', { class: 'claims', 'aria-label': 'Learnings behind this change' }, c.claims.map((l, i) => h('li', {},
      h('span', { class: 'n' }, `${i + 1}.`),
      h('div', { class: 'claim-text' }, l.claim || l.title, l.note ? h('div', { class: 'small muted' }, reasonOf(l.note)) : null,
        l.meanwhile ? h('div', { class: 'small muted', title: tilde(l.meanwhile) }, 'Already active as a project memory. Approving writes it here and retires that memory; rejecting keeps the memory.') : null),
      c.claims.length > 1
        ? actionButton('Remove', 'reject', String(l.id), { variant: 'quiet', small: true, confirmText: 'Remove it?', title: 'Reject this learning; the rest of the change is composed again without it' })
        : h('span'),
      l.evidence ? h('div', { class: 'claim-extra' }, keyed(disclose('Evidence', h('div', { class: 'evidence' }, l.evidence)), `ev:${c.key}:${l.id}`)) : null))),
    h('div', { class: 'item-foot' },
      h('div', { class: 'btn-row' },
        stale ? null : actionButton('Approve change', 'approve', c.key, { variant: 'primary', iconName: 'check' }),
        actionButton('Reject', 'reject', c.key, { confirmText: 'Reject the whole change?' })),
      c.note && !stale ? h('span', { class: 'small faint' }, c.note) : null));
}

function itemCard(q) {
  const kind = q.memory_type ? `${q.kind} · ${q.memory_type}` : q.kind;
  return h('article', { class: 'item', 'data-entry': q.key },
    itemTitle(q.title || q.target || '(untitled)'),
    h('div', { class: 'item-meta' },
      pill(`New ${kind}`, 'accent', 'info'),
      h('span', {}, `${projectName(q)} · ${fmt.datetime(q.session_started_at || q.ts)}`),
      confidence(q.confidence),
      q.triaged_at ? null : pill('Not checked yet', '', 'warn')),
    q.target ? h('div', { class: 'path', title: q.target }, tilde(q.target)) : null,
    q.description && q.description !== q.summary ? h('div', { class: 'item-reason' }, q.description) : null,
    h('div', { class: 'item-body' }, clampText(q.summary)),
    q.note ? h('div', { class: 'item-reason' }, reasonOf(q.note)) : null,
    q.evidence ? keyed(disclose('Evidence', h('div', { class: 'evidence' }, q.evidence)), `ev:${q.key}`) : null,
    h('div', { class: 'item-foot' },
      h('div', { class: 'btn-row' },
        actionButton('Approve', 'approve', q.key, { variant: 'primary', iconName: 'check' }),
        actionButton('Reject', 'reject', q.key, { confirmText: 'Reject it?' }))));
}

function fixRow(f) {
  return h('li', { 'data-entry': f.key },
    h('div', { class: 'row-main' },
      h('div', { class: 'row-title', tabindex: '-1', 'data-row-focus': '' }, reasonOf(f.note) || f.title),
      h('div', { class: 'small faint' }, `Instead of learning “${f.title}” · ${projectName(f)}`)),
    h('div', { class: 'btn-row' },
      actionButton('Done or not needed', 'dismiss', f.id, { small: true, title: 'Remove it from the inbox' }),
      actionButton('Learn it instead', 'restore', f.id, { small: true, variant: 'quiet', title: 'Treat it as a learning after all' })));
}

/** What the weekly comparison (or the daily look at large skills) found: what each file says, what goes wrong, and the change to every file. */
function findingCard(f) {
  const ready = f.files.length > 0;
  return h('article', { class: `item${f.problem ? ' attention' : ''}`, 'data-entry': f.key },
    itemTitle(f.title),
    h('div', { class: 'item-meta' },
      pill(f.label, f.kind === 'contradiction' ? 'warn' : 'accent', f.kind === 'contradiction' ? 'warn' : 'info'),
      f.yours ? pill('Only you can tell') : null,
      h('span', {}, `${projectName(f)} · ${fmt.datetime(f.created_at)}`)),
    h('div', { class: 'item-body' }, clampText(f.harm)),
    f.kind === 'split' ? null : h('ul', { class: 'quotes', 'aria-label': 'What the files say' }, f.evidence.map((e) => h('li', {},
      h('span', { class: 'path', title: tilde(e.file) }, fileLabel(e.file).dir, fileLabel(e.file).name),
      h('q', {}, e.quote)))),
    f.checked || f.note ? keyed(disclose(f.kind === 'split' ? 'Why these sections' : 'How it was checked', h('div', { class: 'evidence' }, f.checked, f.note ? h('p', {}, h('b', {}, 'Second reading: '), f.note) : null)), `ev:${f.key}`) : null,
    f.problem ? h('div', { class: 'callout' }, icon('alert'), h('div', {}, h('b', {}, 'The change no longer fits. '), f.problem))
      : !ready ? h('div', { class: 'callout info' }, icon('info'), 'It takes a rewrite, so no exact change is proposed. Ask Claude for it with /ouroboros:inbox, or make it yourself.') : null,
    f.elsewhere.length ? h('div', { class: 'callout info' }, icon('info'), h('div', {}, h('b', {}, 'Also says the old thing, and is not changed here: '), f.elsewhere.map(tilde).join(', '))) : null,
    f.files.filter((x) => x.edits.length).map((x) => h('div', { class: 'finding-file' }, h('div', { class: 'path', title: tilde(x.file) }, tilde(x.file)), h('div', { class: 'diffs' }, x.edits.map(editDiff)))),
    h('div', { class: 'item-foot' },
      h('div', { class: 'btn-row' },
        ready ? actionButton(f.files.length > 1 ? `Change ${f.files.length} files` : 'Approve change', 'approve', f.key, { variant: 'primary', iconName: 'check' })
          : actionButton('Done', 'finding_done', f.id, { title: 'You already changed the files' }),
        actionButton('Reject', 'reject', f.key, { confirmText: 'Reject it?', title: 'It is not proposed again' }))));
}

const CARD = { conflict: conflictCard, change: changeCard, item: itemCard, finding: findingCard };

function inboxGroup(g) {
  const fixes = g.id.endsWith('|fixes');
  const list = fixes ? h('ul', { class: 'rows' }) : h('div', { class: 'items' });
  const key = `inbox:${g.id}`;
  const foot = paged({
    key, first: { rows: g.entries, total: g.total }, list, size: PAGE, noun: ['entry', 'entries'],
    row: (e) => (fixes ? fixRow(e) : CARD[e.type]?.(e)),
    load: (offset, limit) => api('inbox', { group: g.id, offset, limit }),
  });
  // A group of one change needs no heading: the card names its file.
  const lone = g.total === 1 && g.types.change === 1;
  const label = g.file
    ? h('span', { class: 'group-file', title: g.path }, h('span', { class: 'dir' }, fileLabel(g.file).dir), fileLabel(g.file).name)
    : g.label;
  const head = lone ? null : h('div', { class: 'group-head' },
    h('h3', {}, label, h('span', { class: 'group-n' }, fmt.int(g.total))),
    h('div', { class: 'btn-row' },
      g.approvable > 1 ? actionButton(`Approve ${fmt.int(g.approvable)}`, 'approve_many', { group: g.id, expect: g.approvable }, { small: true, confirmText: `Save all ${fmt.int(g.approvable)}?`, title: 'Approve every new item and ready change in this group' }) : null,
      g.rejectable > 1 ? actionButton(`Reject ${fmt.int(g.rejectable)}`, 'reject_many', { group: g.id, expect: g.rejectable }, { small: true, variant: 'quiet', confirmText: `Reject all ${fmt.int(g.rejectable)}?` }) : null));
  const body = fixes ? h('div', { class: 'panel' }, list) : list;
  return h('div', { class: 'group', 'data-entry': `g:${g.id}` }, head, body, foot);
}

async function renderInbox() {
  const project = param('project');
  const data = await api('inbox', { project, per: INBOX_PER_GROUP });
  // Groups the user expanded with "Load more" stay expanded after an action.
  await Promise.all(data.projects.flatMap((p) => p.groups).map(async (g) => {
    const want = state.loaded[`inbox:${g.id}`] || 0;
    if (want > g.entries.length && g.entries.length < g.total) {
      const more = await api('inbox', { group: g.id, offset: g.entries.length, limit: Math.min(500, want - g.entries.length) });
      g.entries.push(...more.rows);
    }
  }));
  const scope = project ? { project, expect: data.approvable } : { expect: data.approvable };
  const head = pageHead('Inbox', 'Learnings that wait for your decision, by project and then by file, oldest session first. Nothing here is written until you approve it.',
    data.unchecked ? actionButton(`Check ${fmt.int(data.unchecked)} against knowledge`, 'triage_queue', false, { iconName: 'refresh', busyText: 'Checking…', title: 'Screen new proposals with the rubric and compose the changes to each file' }) : null,
    data.approvable > 1 ? actionButton(`Approve all ${fmt.int(data.approvable)}`, 'approve_many', scope, { confirmText: `Save all ${fmt.int(data.approvable)}?`, title: project ? 'Every new item and ready change of this project' : 'Every new item and ready change' }) : null,
    data.rejectable > 1 ? actionButton(`Reject all ${fmt.int(data.rejectable)}`, 'reject_many', { ...scope, expect: data.rejectable }, { variant: 'quiet', confirmText: `Reject all ${fmt.int(data.rejectable)}?` }) : null);

  const filter = projectFilter();
  const c = data.counts;
  const summary = h('p', { class: 'toolbar-note' }, [[c.conflicts, 'conflict'], [c.changes, 'change to a file', 'changes to files'], [c.items, 'new item'], [c.findings, 'finding'], [c.fixes, 'suggested fix', 'suggested fixes']]
    .filter(([n]) => n).map(([n, one, many]) => fmt.plural(n, one, many)).join(' · '));
  const toolbar = h('div', { class: 'toolbar' }, data.total ? summary : h('span'), filter);

  if (!data.total) {
    return [head, filter ? toolbar : null, h('div', { class: 'panel' }, emptyState(project ? 'Nothing waits in this project' : 'All caught up',
      'Learnings land here when your autonomy setting holds them for approval, when they would change a rule file or CLAUDE.md, or when they contradict a rule already written. Everything saved shows up in Knowledge.'))];
  }

  const legend = keyed(disclose('What each kind of entry means', h('dl', { class: 'legend' },
    h('dt', {}, 'Conflict'), h('dd', {}, 'Contradicts a rule already written, or another learning, and nothing in the project settles which is right. Nothing was written.'),
    h('dt', {}, 'Change to a file'), h('dd', {}, 'Every learning for one file gathered into one edit, shown as a diff. Approving applies it to the current file; Undo in Knowledge reverts it.'),
    h('dt', {}, 'New item'), h('dd', {}, 'A new memory or skill. No existing file owned its topic.'),
    h('dt', {}, 'Finding'), h('dd', {}, 'Something that only shows when a project\u2019s files are read together: two rules that contradict each other, a copy that will drift, a missing pointer. Or a large skill with sections most sessions do not need. Approving changes every file it names; one Undo reverts them all.'),
    h('dt', {}, 'Suggested fix'), h('dd', {}, 'A workaround the project could remove with one change. It is not learned; fix it, or learn it anyway.'))), 'inbox:legend');

  const strip = data.projects.length > 1 ? h('nav', { class: 'summary-strip', 'aria-label': 'Projects in the inbox' }, data.projects.map((p) =>
    h('a', { href: hashOf('inbox', `p-${p.id || 'none'}`, state.nav.params), onclick: (e) => { e.preventDefault(); jumpTo(`p-${p.id || 'none'}`); } },
      h('b', {}, fmt.int(p.total)), p.name))) : null;

  const sections = data.projects.map((p) => h('section', { class: 'section project-section', id: `p-${p.id || 'none'}` },
    sectionHead(p.name, p.path && p.path !== p.name ? p.path : null),
    p.groups.map(inboxGroup)));
  return [head, toolbar, legend, strip, ...sections];
}

/** Scroll to an anchor inside the page (the Inbox's projects) and move focus to its heading. */
function jumpTo(id) {
  const el = document.getElementById(id);
  if (!el) return;
  history.replaceState(null, '', hashOf(state.nav.tab, id, state.nav.params));
  state.nav.sub = id;
  el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  const heading = el.querySelector('h2');
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
}

// ---------- Overview ----------
async function overviewData() {
  return settle([api('home', { days: state.days }), api('overview', { days: state.days }), api('repeated', { days: state.days })]);
}

/** How a lesson came to be saved, for a sentence. */
const LEARNED_HOW = { inloop: 'during the session', background: 'by a review', requested: 'because you asked', manual: 'approved by you' };

/** The first sentence of the reason, without the "- <title>:" some older reviews start it with. */
function shortWhy(why, title) {
  let t = String(why || '').replace(/^[-*]\s+/, '').trim();
  if (title && t.startsWith(`${title}:`)) t = t.slice(title.length + 1).trim();
  const first = t.split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/)[0];
  return first.length > 220 ? `${first.slice(0, first.lastIndexOf(' ', 217))}…` : first;
}

/** "a", "a and b", "a, b and 2 more". */
function listOf(names, max = 2) {
  if (names.length <= max) return names.join(' and ');
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/**
 * The period as a ring, one spoke per day, today closing it: outside, the lessons saved;
 * inside, the sessions that used one. Length follows the square root, so one busy day does
 * not flatten the others; the exact figures are in the tooltip and in the table below it.
 */
function learningRing(data) {
  const days = data.series;
  const n = days.length;
  const R = 160;
  const OUT = 62;
  const IN = 46;
  const gap = n > 10 ? 0.3 : 0.5;
  const step = (Math.PI * 2 - gap) / n;
  const maxSaved = Math.max(1, ...days.map((d) => d.saved));
  const maxUsed = Math.max(1, ...days.map((d) => d.used));
  const wide = Math.max(2.5, Math.min(11, R * step * 0.36));
  const at = (r, i) => { const a = -Math.PI / 2 + gap / 2 + step * (i + 0.5); return [Math.cos(a) * r, Math.sin(a) * r]; };
  const spoke = (i, from, to, cls, width) => {
    const [x1, y1] = at(from, i);
    const [x2, y2] = at(to, i);
    return s('line', { x1, y1, x2, y2, class: cls, 'stroke-width': width });
  };
  const svg = s('svg', { class: 'ring', viewBox: '-250 -250 500 500', role: 'group', 'aria-label': `Lessons saved and sessions that used one, by day, last ${data.days} days. Arrow keys move between days.` });
  const spokes = [];
  days.forEach((d, i) => {
    const label = `${fmt.day(d.day)}: ${fmt.plural(d.saved, 'lesson')} saved, ${d.used} of ${fmt.plural(d.sessions, 'session')} used one`;
    const [hx, hy] = at(R, i);
    const g = s('g', { class: 'spoke', tabindex: '-1', role: 'img', 'aria-label': label, 'data-fk': `ring:${d.day}` },
      s('line', { x1: hx * 0.62, y1: hy * 0.62, x2: hx * 1.46, y2: hy * 1.46, class: 'spoke-hit', 'stroke-width': Math.max(6, R * step) }),
      d.saved ? spoke(i, R + 9, R + 9 + Math.max(2, Math.sqrt(d.saved / maxSaved) * OUT), 'spoke-saved', wide) : s('circle', { cx: at(R + 9, i)[0], cy: at(R + 9, i)[1], r: Math.min(2.5, wide / 2), class: 'spoke-none' }),
      d.used ? spoke(i, R - 9, R - 9 - Math.max(2, Math.sqrt(d.used / maxUsed) * IN), 'spoke-used', wide * 0.64) : null);
    const show = () => showTip(g, h('strong', {}, fmt.day(d.day)), h('div', {}, `${fmt.plural(d.saved, 'lesson')} saved`), h('div', { class: 'muted' }, d.sessions ? `${d.used} of ${fmt.plural(d.sessions, 'session')} used one` : 'No sessions'));
    g.addEventListener('pointerenter', show);
    g.addEventListener('pointerleave', hideTip);
    g.addEventListener('focus', show);
    g.addEventListener('blur', hideTip);
    svg.append(g);
    spokes.push(g);
  });
  const every = Math.max(1, Math.round(n / 6));
  for (let i = 0; i < n; i += every) {
    // The last label would touch the first across the gap.
    if (n > 10 && n - i < every * 0.7) break;
    const [x, y] = at(R + OUT + 24, i);
    svg.append(s('text', { x, y: y + 4, class: 'ring-day', 'text-anchor': 'middle', 'aria-hidden': 'true' }, fmt.day(days[i].day)));
  }
  svg.append(
    s('text', { y: 16, class: 'ring-total', 'text-anchor': 'middle' }, fmt.int(data.saved)),
    s('text', { y: 44, class: 'ring-unit', 'text-anchor': 'middle' }, data.saved === 1 ? 'lesson saved' : 'lessons saved'));
  const last = Math.max(days.findLastIndex((d) => d.saved || d.used), 0);
  spokes[last]?.setAttribute('tabindex', '0');
  svg.addEventListener('keydown', (e) => {
    const i = spokes.indexOf(document.activeElement);
    const next = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: n - 1 }[e.key];
    if (i < 0 || next === undefined || !spokes[next]) return;
    e.preventDefault();
    spokes[i].setAttribute('tabindex', '-1');
    spokes[next].setAttribute('tabindex', '0');
    spokes[next].focus();
  });
  return svg;
}

/** The sentence that answers "is it working?", from what the period has. */
function homeHeadline(d) {
  if (!d.sessions && !d.saved) return ['No sessions in this period yet.', 'Work with Claude Code as usual: what it learns shows up here.'];
  if (!d.saved && !d.used) return ['Nothing learned in this period.', `Claude worked in ${fmt.plural(d.sessions, 'session')}. A lesson is saved when you correct it, or when it finds a way of working that is worth keeping.`];
  const grown = d.skills.filter((x) => x.lessons).sort((a, b) => b.lessons - a.lessons).slice(0, 2).map((x) => x.name);
  const most = grown.length ? `Most new lessons went to ${listOf(grown)}.` : '';
  if (!d.used) return [`${fmt.plural(d.saved, 'lesson')} saved, and no session has used one yet.`, most];
  return [`${fmt.int(d.used)} of ${fmt.plural(d.sessions, 'session')} worked with something Ouroboros taught.`, most];
}

function fact(k, v, note, href) {
  return h('div', {}, h('dt', {}, href ? h('a', { href }, k) : k), h('dd', {}, v, note ? h('small', {}, ` ${note}`) : null));
}

const YIELD_NAME = { fork: 'Background copies', inloop: 'During the session', background: 'After the session', requested: 'You asked', approved: 'You approved' };

async function renderOverview() {
  const [d, o, rep] = await overviewData();
  state.overviewSig = JSON.stringify([d, o, rep].map((x) => (failed(x) ? String(x) : x)));
  if (failed(d)) throw d;
  const waiting = inboxTotal();
  const [headline, text] = homeHeadline(d);

  const budget = failed(o) ? 0 : (o.cost.budget || 0) + (o.cost.forkBudget || 0) + (o.cost.setBudget || 0);
  const repeated = failed(rep) ? null : fact('Saved rules you repeated', fmt.int(rep.total),
    !rep.now.turns && rep.unchecked ? 'not checked yet' : rep.unchecked ? `${fmt.plural(rep.unchecked, 'session')} not checked yet` : `in ${fmt.plural(rep.now.sessions, 'session')}`, '#system/effect');
  const hero = h('section', { class: 'hero' },
    learningRing(d),
    h('div', { class: 'hero-text' },
      h('h1', { tabindex: '-1' }, headline),
      h('p', {}, text, waiting ? null : ' Nothing waits for your decision.'),
      waiting ? h('a', { class: 'btn primary', href: '#inbox' }, `Decide on ${fmt.plural(waiting, 'item')}`, icon('arrow')) : null,
      h('dl', { class: 'hero-facts' },
        repeated,
        fact('Undone by you', fmt.int(d.undone), `of ${fmt.int(d.saved + d.undone)}`, '#learned?undone=1'),
        failed(o) ? null : fact('Cost this month', fmt.usd((o.cost.month || 0) + (o.cost.forks || 0) + (o.cost.sets || 0)), budget ? `of ${fmt.usd(budget).replace(/\.00$/, '')}` : null, '#system/cost')),
      h('div', { class: 'ring-key' },
        h('span', {}, h('i', { class: 'key-saved' }), 'Outside: lessons saved that day'),
        h('span', {}, h('i', { class: 'key-used' }), 'Inside: sessions that used a lesson')),
      h('details', { class: 'table-view', 'data-dk': 'table:ring' }, h('summary', {}, 'Show as table'),
        table([{ label: 'Day', render: (x) => fmt.day(x.day) }, { label: 'Lessons saved', num: true, render: (x) => fmt.int(x.saved) }, { label: 'Sessions that used one', num: true, render: (x) => `${fmt.int(x.used)} of ${fmt.int(x.sessions)}` }],
          d.series.filter((x) => x.saved || x.sessions).reverse()))));

  const lessons = h('section', {}, sectionHead('What Claude learned', null, d.saved > d.lessons.length ? h('a', { href: '#learned', class: 'btn quiet small' }, `All ${fmt.int(d.saved)}`, icon('arrow')) : null),
    d.lessons.length ? h('ul', { class: 'lessons' }, d.lessons.map((l) => h('li', {},
      h('div', { class: 'lesson-main' }, h('h3', {}, l.title), l.why ? h('p', {}, shortWhy(l.why, l.title)) : null),
      h('div', { class: 'lesson-side' }, h('span', { class: 'place', title: l.places.join(', ') }, listOf(l.places, 1)),
        h('span', { title: `${fmt.datetime(l.ts)}, ${LEARNED_HOW[l.actor] || l.actor}` }, fmt.when(l.ts))))))
      : h('p', { class: 'quiet-empty' }, 'Nothing in this period. Ask Claude to remember something, or correct it: it will show up here.'));

  const top = Math.max(1, ...d.skills.map((x) => x.sessions));
  const skills = h('section', {}, sectionHead('Skills it leans on', null, d.skillsTotal > d.skills.length ? h('a', { href: '#knowledge/skills?sort=uses', class: 'btn quiet small' }, `All ${fmt.int(d.skillsTotal)}`, icon('arrow')) : null),
    d.skills.length ? h('ul', { class: 'leans' }, d.skills.map((x) => h('li', { title: x.path },
      h('span', { class: 'lean-name' }, x.name),
      h('span', { class: 'lean-bar', 'aria-hidden': 'true' }, x.sessions ? h('span', { style: `width:${(x.sessions / top) * 100}%` }) : null),
      h('span', { class: 'lean-n' }, fmt.plural(x.sessions, 'session')),
      h('span', { class: 'lean-new' }, x.lessons ? `+${fmt.plural(x.lessons, 'lesson')}` : ''))))
      : h('p', { class: 'quiet-empty' }, 'No session loaded a skill of yours in this period.'));

  const idle = h('section', { class: 'section' }, sectionHead(`Not used for ${d.idleDays} days`, d.idle?.rows.some((x) => x.kind === 'memory') ? 'For a memory, nobody opened the file; its line in the index is still read.' : null),
    !d.idle ? h('p', { class: 'quiet-empty' }, `Ouroboros has watched for less than ${d.idleDays} days: too early to say.`)
      : !d.idle.total ? h('p', { class: 'quiet-empty' }, 'Every skill and memory you have was used or changed lately.')
        : [h('ul', { class: 'idles' }, d.idle.rows.map((x) => h('li', { 'data-entry': `idle:${x.path}` },
            h('div', {}, h('span', { class: 'idle-name' }, x.name), h('span', { class: 'idle-meta', title: x.path }, [x.kind, x.project_name, x.last ? `last used ${fmt.when(x.last)}` : 'never used'].filter(Boolean).join(', '))),
            x.archive ? actionButton('Archive', 'forget', x.archive, { small: true, variant: 'quiet', iconName: 'archive', confirmText: 'Archive it?', title: 'Stop loading it; restorable with undo' }) : null))),
          d.idle.total > d.idle.rows.length ? h('p', { class: 'small faint' }, `And ${fmt.int(d.idle.total - d.idle.rows.length)} more.`) : null]);

  const y = d.yield;
  const yields = h('section', {}, sectionHead('What the reviews yield', y.perLesson !== null ? `$${y.perLesson.toFixed(2)} per lesson saved, everything included.` : null),
    y.rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'plain' },
      h('thead', {}, h('tr', {}, ['Where', 'Reviews', 'Lessons', 'Cost'].map((x, i) => h('th', { scope: 'col', class: i ? 'num' : null }, x)))),
      h('tbody', {}, y.rows.map((r) => h('tr', {}, h('td', {}, YIELD_NAME[r.id]), h('td', { class: 'num' }, r.reviews === null ? '' : fmt.int(r.reviews)), h('td', { class: 'num' }, fmt.int(r.lessons)),
        h('td', { class: 'num' }, r.usd === null ? '' : r.id === 'inloop' && !r.usd ? 'your plan' : `$${r.usd.toFixed(2)}`))),
      y.otherUsd > 0.005 ? h('tr', {}, h('td', {}, 'Measuring and upkeep'), h('td'), h('td'), h('td', { class: 'num' }, `$${y.otherUsd.toFixed(2)}`)) : null)))
      : h('p', { class: 'quiet-empty' }, 'No review finished in this period.'));

  return [
    hero,
    h('div', { class: 'home-grid' }, lessons, h('div', { class: 'home-side' }, skills, yields)),
    failed(rep) || !rep.rows.length ? null : h('section', { class: 'section' }, sectionHead('Saved rules you had to repeat', 'Claude had these and you still had to say them: reword or move them.'), repeatedList(rep.rows)),
    idle,
  ];
}

/** Is learning working? Repeated rules and corrections, with what can and cannot be said about them (System). */
function effectSection(v, o, rep) {
  if (failed(v) || failed(o)) return [sectionError(failed(v) ? v : o, 'the before/after comparison')];
  const vd = v.verdict;
  const marker = v.enabledAt ? { day: dayOf(v.enabledAt), label: 'learning on' } : null;
  return [
    h('div', { class: 'panel effect' },
      failed(rep) ? sectionError(rep, 'the repeated rules') : repeatedFigure(rep),
      h('div', {},
        h('h3', {}, 'All corrections, per 100 turns'),
        h('div', { class: 'figures' },
          v.enabledAt ? h('div', { class: 'figure before' }, h('div', { class: 'v' }, fmt.rate(v.before.rate)), h('div', { class: 'k' }, `before, ${fmt.int(v.before.turns)} turns`)) : null,
          v.enabledAt ? h('div', { class: 'figure' }, h('div', { class: 'v' }, fmt.rate(v.after.rate)), h('div', { class: 'k' }, `since ${fmt.date(v.enabledAt)}, ${fmt.int(v.after.turns)} turns`))
            : h('div', { class: 'figure' }, h('div', { class: 'v' }, fmt.rate(o.correctionRate)), h('div', { class: 'k' }, fmt.plural(o.reviewed.turns, 'reviewed turn')))),
        h('p', { class: 'sentence' }, vd.text),
        controlNote(v.concurrent),
        keyed(disclose('How this is counted',
          h('p', { class: 'small muted' }, `Includes what you say for the first time, such as feedback on a new screen, so it moves with the work and does not judge learning by itself. Counted the same way before and after: one corrections-only reading of each whole session.${v.selfReported?.turns ? ` Not included: what the learning reviews counted themselves (${fmt.rate(v.selfReported.rate)} per 100 on ${fmt.int(v.selfReported.turns)} turns).` : ''}`),
          vd.low !== undefined ? h('p', { class: 'small muted' }, INTERVAL_NOTE) : null), 'effect:how'))),
    // The 7-day moving average computed by the API (§9.2), not each day's own ratio.
    h('div', { class: 'charts spaced' }, barChart({ title: 'Corrections per 100 turns', sub: '7-day average, by the day the session started; lower is better', data: o.series, value: (d) => d.rate7, format: (x) => x.toFixed(x > 0 && x < 10 ? 1 : 0), marker, wide: true, height: 190,
      tip: (d) => [fmt.day(d.day), `That day: ${d.corrections} corrections, ${d.reviewedTurns} turns reviewed`, `Last 7 days: ${d.corrections7} corrections, ${d.turns7} turns`], emptyText: 'No reviewed sessions in this period' })),
  ];
}

/** The main figure: how often the user had to say again what a saved rule already says. */
function repeatedFigure(r) {
  return h('div', {},
    h('h3', {}, 'Saved rules you had to repeat, per 100 turns'),
    h('div', { class: 'figures' },
      r.previous.rate !== null ? h('div', { class: 'figure before' }, h('div', { class: 'v' }, fmt.rate(r.previous.rate)), h('div', { class: 'k' }, `${r.days} days before, ${fmt.int(r.previous.count)} in ${fmt.int(r.previous.turns)} turns`)) : null,
      h('div', { class: 'figure' }, h('div', { class: 'v' }, fmt.rate(r.now.rate)), h('div', { class: 'k' }, `last ${r.days} days, ${fmt.int(r.now.count)} in ${fmt.int(r.now.turns)} turns`))),
    h('p', { class: 'sentence' }, r.verdict.text));
}

/** Which rules, where they are and what the user said, so each one can be reworded or moved. */
function repeatedList(rows) {
  return h('div', { class: 'panel' }, h('ul', { class: 'feed' }, rows.map((r) => h('li', {},
    h('span', { class: 'when', title: fmt.datetime(r.last) }, fmt.when(r.last)),
    h('div', { class: 'what' },
      h('div', {}, h('b', {}, r.rule || '(untitled)'), ` · ${fmt.plural(r.sessions, 'session')}`),
      r.quote ? h('div', { class: 'small muted' }, `“${r.quote}”`) : null,
      h('div', { class: 'path' }, r.file))))));
}

// ---------- Knowledge ----------
/** What one write changed in one file: removed lines struck, added lines highlighted. */
function hunkDiff(hk) {
  return h('pre', { class: 'diff' },
    hk.before.map((l) => h('del', { class: 'line' }, l || ' ')),
    hk.after.map((l) => h('ins', { class: 'line' }, l || ' ')),
    hk.more ? h('span', { class: 'diff-label' }, `… ${hk.more} more line${hk.more > 1 ? 's' : ''}`) : null);
}

function changeKind(c) {
  const l = c.learning;
  const fixes = c.files.some((f) => (f.hunks || []).some((hk) => hk.before.length));
  if (c.op === 'consolidate') return 'Consolidation';
  if (c.op === 'create') return l?.kind === 'profile' ? 'Profile fact (retired)' : l?.kind === 'skill' ? 'New skill' : `New memory${l?.memory_type ? ` · ${l.memory_type}` : ''}`;
  return `${fixes ? 'Correction' : 'Addition'} to ${KIND_NAME[l?.kind] || 'a file'}`;
}

const ORIGIN = { inloop: 'in session', background: 'end-of-session review', manual: 'you asked', requested: 'you asked' };

function lifecycleNote(c) {
  const lc = c.lifecycle;
  if (!lc) return null;
  if (lc.state === 'index') return h('span', { title: 'A rule Claude follows from its line in the memory index, without opening the file: not being read does not mean it is unused, so it is not archived for that' }, 'Applies from the index');
  if (lc.state === 'kept') return h('span', { title: 'Never archived automatically' }, 'Kept');
  if (lc.state === 'confident') return h('span', { title: 'Confident learnings are not archived when unused' }, 'Not archived when unused');
  return h('span', { title: 'Unused, low-confidence learnings are archived to ~/.ouroboros/archive (restorable). Keep it to stop that.' },
    lc.at > Date.now() ? `Archived ${fmt.date(lc.at)} if unused` : 'Archived at the next maintenance if unused');
}

/**
 * The control group next to the learning projects, over the same days: the comparison
 * that does not depend on the work, the model or the user having changed since "before".
 */
function controlNote(c) {
  if (!c || !c.control.turns) return null;
  const side = (label, a) => `${label}: ${fmt.rate(a.rate)} per 100 on ${fmt.int(a.turns)} turns`;
  return h('p', { class: 'small', title: `Control projects are listed in controlProjects (~/.ouroboros/config.json): measured with the same instrument, never learned from. ${INTERVAL_NOTE}` },
    `Same period, since ${fmt.date(c.since)} · ${side('learning projects', c.learning)} · ${side('control projects', c.control)}`,
    h('span', { class: 'faint' }, ` · ${c.verdict.text}`));
}

function learnedRow(c, { newDay = false, again = false } = {}) {
  const l = c.learning;
  const main = c.files[0];
  const f = main ? fileLabel(main.file) : null;
  const archived = l && l.status === 'archived' && c.op === 'create';
  // The file is gone, and Ouroboros did not remove it: the user deleted it, Claude Code tidied its memory, or it is on another branch.
  const removed = l && l.status === 'removed';
  const used = l && l.uses ? `used ${fmt.plural(l.uses, 'time')}${l.last_used_at ? `, last ${fmt.when(l.last_used_at)}` : ''}` : null;
  const wrote = c.files.flatMap((x) => (x.created ? [h('pre', { class: 'diff' }, h('ins', { class: 'line' }, x.text || '(empty)'))]
    : x.removed ? [h('div', { class: 'small muted' }, `Removed ${tilde(x.file)}`)]
      : x.hunks.map(hunkDiff)));
  const origin = ORIGIN[c.actor] || c.actor;
  const place = main ? (l?.kind === 'memory' && c.op === 'create' ? 'memory' : f.name === 'SKILL.md' ? f.dir.split('/').at(-2) : f.name) : null;
  const day = new Date(c.ts);
  return h('li', { class: `learned${c.undone || archived || removed ? ' faded' : ''}${newDay ? ' new-day' : ''}${again ? ' again' : ''}`, 'data-entry': `b:${c.batch}` },
    h('div', { class: 'day' }, newDay ? h('time', { datetime: dayOf(c.ts) }, h('b', {}, day.getDate()), day.toLocaleDateString('en-US', { month: 'short', ...(day.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })) : null),
    h('div', { class: 'row-main' },
      h('h3', { class: `row-title${again ? ' sr-only' : ''}`, tabindex: '-1', 'data-row-focus': '' }, c.title),
      c.why && !again ? h('div', { class: 'item-reason' }, clampText(c.why.replace(/^[-*]\s+/, ''), 'div')) : null,
      h('div', { class: 'item-meta' },
        c.undone ? pill('Undone', 'bad', 'bad') : removed ? h('span', { class: 'pill warn', title: 'Its file is no longer there: deleted outside Ouroboros (by you, or by Claude Code tidying its memory), or, in a repository, on another branch. It is out of every count, and active again if the file returns.' }, 'File gone') : archived ? pill('Archived', '') : h('span', {}, again ? `${changeKind(c)} ` : `${changeKind(c)} `),
        place ? h('span', { class: 'place', title: tilde(main.file) }, place) : null,
        h('span', { title: fmt.datetime(c.ts) }, day.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })),
        h('span', {}, c.project_name ? `${origin}, ${c.project_name}` : origin),
        used ? h('span', {}, used) : null,
        c.misses ? h('span', { class: 'warn', title: 'You had to tell Claude this again although it was saved: it may not say clearly when it applies' }, `Repeated ${fmt.plural(c.misses, 'time')}`) : null,
        lifecycleNote(c)),
      wrote.length ? keyed(disclose(c.op === 'create' ? 'What it saved' : 'What it changed', h('div', { class: 'diffs' }, wrote)), `wrote:${c.batch}`) : null),
    h('div', { class: 'btn-row row-actions' },
      !c.undone ? actionButton('Undo', 'undo_batch', c.batch, { small: true, variant: 'quiet', iconName: 'undo', confirmText: 'Undo this change?', title: 'Revert only what this wrote; later edits to the file stay' }) : null,
      c.lifecycle && ['decays', 'kept'].includes(c.lifecycle.state)
        ? actionButton(c.lifecycle.state === 'kept' ? 'Stop keeping' : 'Keep', 'pin', `${l.id}:${c.lifecycle.state === 'kept' ? 'off' : 'on'}`, { small: true, variant: 'quiet', iconName: 'check', fk: `pin:${l.id}`, title: c.lifecycle.state === 'kept' ? 'Let maintenance archive it if it goes unused' : 'Never archive it automatically' })
        : null,
      c.canArchive ? actionButton('Archive', 'forget', l.id, { small: true, variant: 'quiet', iconName: 'archive', confirmText: 'Archive it?', title: 'Stop loading it; restorable with undo' }) : null));
}

const KNOWLEDGE_SEGS = ['skills', 'memories', 'instructions', 'graph'];

/** Columns of each inventory list; `sort` names the server-side sort key. */
const INVENTORY_COLUMNS = {
  skills: [
    { label: 'Skill', sort: 'name', firstDir: 'asc', render: (r) => cellMain(h('span', {}, r.name, r.origin ? h('span', { class: 'gap-left' }, pill('learned', 'accent')) : null), r.description, { clamp: true }) },
    { label: 'Project', render: (r) => (r.project_name || h('span', { class: 'faint' }, r.scope === 'plugin' ? 'plugin' : 'everywhere')) },
    { label: 'Uses', num: true, sort: 'uses', render: (r) => fmt.int(r.uses) },
    { label: 'Last used', sort: 'last', render: (r) => (r.lastUsed ? h('span', { title: fmt.datetime(r.lastUsed) }, fmt.when(r.lastUsed)) : h('span', { class: 'faint' }, 'not yet')) },
    { label: 'Description', num: true, render: (r) => `${fmt.int(r.descriptionChars)} chars` },
  ],
  memories: [
    { label: 'Memory', sort: 'name', firstDir: 'asc', render: (r) => cellMain(r.name, r.description, { clamp: true }) },
    { label: 'Type', render: (r) => (r.type ? pill(r.type) : '—') },
    { label: 'Reads', num: true, sort: 'reads', render: (r) => fmt.int(r.reads) },
    { label: 'Updated', sort: 'updated', render: (r) => fmt.date(r.mtime) },
  ],
  instructions: [
    { label: 'File', sort: 'name', firstDir: 'asc', render: (r) => h('span', { class: 'mono', title: r.file }, r.path) },
    { label: 'Project', render: (r) => r.project_name || h('span', { class: 'faint' }, 'everywhere') },
    { label: 'Lines', num: true, sort: 'lines', render: (r) => fmt.int(r.lines) },
    { label: 'Updated', sort: 'updated', render: (r) => fmt.date(r.mtime) },
  ],
};

let knowledgeSeq = 0;

async function renderKnowledge() {
  const seg = KNOWLEDGE_SEGS.includes(state.nav.sub) ? state.nav.sub : 'skills';
  const project = param('project');
  const [counts] = await settle([api('knowledge_counts', { project })]);
  const n = failed(counts) ? {} : counts;

  const results = h('div', { class: 'results' });
  const search = searchBox(param('q'), seg === 'graph' ? 'Find an item' : 'Filter by name, text or path',
    (q) => { setNav({ set: { q }, push: false }); if (seg === 'graph') state.graph?.search(q); else fillKnowledge(results, seg); }, 'search:knowledge');

  const toolbar = h('div', { class: 'toolbar' },
    segmented([['skills', 'Skills', n.skills], ['memories', 'Memories', n.memories], ['instructions', 'Instruction files', n.instructions], ['graph', 'Graph']],
      seg, (next) => go({ sub: next, keep: false, set: { project } }), 'Knowledge lists'),
    h('div', { class: 'filters' }, projectFilter(), search));
  await fillKnowledge(results, seg);
  return [
    pageHead('Knowledge', 'Every skill, memory and instruction file Claude reads on this machine, and how they connect.'),
    toolbar,
    results,
  ];
}

/** Everything learned, by day, newest first. */
async function renderLearned() {
  const project = param('project');
  const [counts] = await settle([api('knowledge_counts', { project })]);
  const n = failed(counts) ? {} : counts;
  const results = h('div', { class: 'results' });
  const undoneToggle = n.undone || param('undone') ? h('label', { class: 'check small muted' },
    h('input', { type: 'checkbox', checked: param('undone') === '1', 'data-fk': 'undone', onchange: (e) => { setNav({ set: { undone: e.target.checked ? '1' : '' }, push: false }); fillKnowledge(results, 'learned'); } }),
    h('span', { class: 'undone-label' }, `Show undone (${fmt.int(n.undone)})`)) : null;
  const search = searchBox(param('q'), 'Filter by title, reason or file', (q) => { setNav({ set: { q }, push: false }); fillKnowledge(results, 'learned'); }, 'search:learned');
  await fillKnowledge(results, 'learned');
  return [
    pageHead('Learned', 'What Ouroboros wrote down, by day. Undo reverts only what that entry wrote; later edits to the file stay.'),
    h('div', { class: 'toolbar' }, h('div', { class: 'filters' }, projectFilter(), search, undoneToggle)),
    results,
  ];
}

/** Fill the results of the current Knowledge list; a newer request wins over a slower older one. */
async function fillKnowledge(results, seg) {
  const seq = ++knowledgeSeq;
  const q = param('q');
  const project = param('project');
  let content;
  try {
    state.graph?.stop();
    state.graph = null;
    content = seg === 'learned' ? await learnedList(q, project) : seg === 'graph' ? await graphList(project) : await inventoryList(seg, q, project);
  } catch (err) {
    content = sectionError(err, 'this list');
  }
  if (seq !== knowledgeSeq) return;
  const focusKey = results.contains(document.activeElement) ? document.activeElement.dataset.fk : null;
  results.replaceChildren(content);
  if (focusKey) results.querySelector(`[data-fk="${CSS.escape(focusKey)}"]`)?.focus();
}

async function learnedList(q, project) {
  const undone = param('undone') === '1' ? '1' : '';
  const key = `learned:${q}:${project}:${undone}`;
  const first = await api('changes', { q, project, undone, limit: firstLimit(key) });
  const label = document.querySelector('.undone-label');
  if (label && !q) label.textContent = `Show undone (${fmt.int(first.undone)})`;
  if (!first.total) {
    return h('div', { class: 'panel' }, h('div', { class: 'empty' }, h('p', {}, q || project ? 'No learning matches the filter.' : 'Nothing learned yet. Ask Claude to remember something, or approve items in the inbox.')));
  }
  const list = h('ul', { class: 'learned-list' });
  // Rows come newest first: a day heads its first entry, and a lesson written to several
  // files says its title and reason once.
  let prev = null;
  const row = (c) => {
    const newDay = !prev || dayOf(prev.ts) !== dayOf(c.ts);
    const again = !newDay && prev.title === c.title && prev.why === c.why && prev.undone === c.undone;
    prev = c;
    return learnedRow(c, { newDay, again });
  };
  const foot = paged({ key, first, list, row, noun: ['learning', 'learnings'], load: (offset, limit) => api('changes', { q, project, undone, offset, limit }) });
  return h('div', {}, list, foot);
}

async function inventoryList(kind, q, project) {
  const sort = param('sort') || 'name';
  const dir = param('dir') || (sort === 'name' ? 'asc' : 'desc');
  const data = await api('inventory', { kind, q, project, sort, dir, per: 20 });
  if (!data.total) {
    const noun = { skills: 'skill', memories: 'memory', instructions: 'instruction file' }[kind];
    return h('div', { class: 'panel' }, h('div', { class: 'empty' }, h('p', {}, q || project ? `No ${noun} matches the filter.` : `No ${noun} found.`)));
  }
  const onSort = (key, d) => { setNav({ set: { sort: key, dir: d }, push: false }); fillKnowledge(document.querySelector('.results'), kind); };
  return h('div', { class: 'groups' }, data.groups.map((g) => {
    const t = dataTable(INVENTORY_COLUMNS[kind], { sort, dir, onSort, fkPrefix: `sort:${g.id}` });
    const key = `inv:${kind}:${g.id}:${q}:${project}:${sort}:${dir}`;
    const foot = paged({
      key, first: g, list: t.tbody, row: t.row, size: PAGE, noun: [{ skills: 'skill', memories: 'memory', instructions: 'file' }[kind], { skills: 'skills', memories: 'memories', instructions: 'files' }[kind]],
      load: (offset, limit) => api('inventory', { kind, q, project, sort, dir, group: g.id, offset, limit }),
    });
    return h('details', { class: 'panel group-panel', open: true, 'data-dk': `inv:${kind}:${g.id}` },
      h('summary', {}, h('span', { class: 'group-label' }, g.label), h('span', { class: 'group-n' }, fmt.int(g.total))),
      t.el, foot);
  }));
}

// ---------- Knowledge › Graph ----------
const GRAPH_KINDS = [
  ['skill', 'Skills'], ['reference', 'Reference files'], ['memory', 'Memories'],
  ['instructions', 'CLAUDE.md'], ['rules', 'Rule files'],
];
const GRAPH_KIND_ONE = { skill: 'skill', reference: 'reference file', memory: 'memory', instructions: 'CLAUDE.md', rules: 'rule file' };
const GRAPH_EDGES = [
  ['link', 'Links', 'An explicit [[link]] or markdown link between two files'],
  ['mention', 'Mentions', 'A file names a skill'],
  ['contains', 'Contains', 'A skill and its reference files'],
  ['used', 'Used together', 'Used in the same sessions, at least twice'],
  ['similar', 'Similar', 'Close wording: a hint, not a relation'],
];
/** Hidden until turned on: "similar" is only a hint. */
const GRAPH_OFF_DEFAULT = ['similar'];
/** How an edge reads from the selected item's side: [outgoing, incoming]. */
const EDGE_READS = {
  link: ['Links to', 'Linked from'], mention: ['Names', 'Named by'], contains: ['Contains', 'Part of'],
  used: ['Used together with', 'Used together with'], similar: ['Similar wording', 'Similar wording'],
};
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 5;
/** Lines drawn at rest: each item's strongest ones, so the map stays readable. */
const MAIN_PER_ITEM = 1;
/** Room around an item for its name, and between groups for theirs (drawing units). */
const ROOM = { item: 25, alone: 33, reference: 13, inside: 6, subject: 22, region: 34 };
const GENERAL_REGION = 'general';
const GENERAL_NAME = 'Works everywhere';
const NO_SUBJECT = 'Not read yet';
const NO_SUBJECT_PLUGIN = 'Plugin skills';

const listParam = (k) => new Set(param(k).split(',').filter(Boolean));
/** Connection types hidden now: the URL's list, the defaults when it names none, nothing for `none`. */
function offEdges() {
  const raw = param('off');
  if (!raw) return new Set(GRAPH_OFF_DEFAULT);
  return raw === 'none' ? new Set() : listParam('off');
}

function nodeRadius(n) {
  const base = { skill: 8, reference: 4.5, memory: 7, instructions: 7.5, rules: 6 }[n.kind] || 6;
  return Math.min(base + Math.sqrt(n.uses || 0) * 1.1 + Math.min(n.degree || 0, 12) * 0.2 + Math.sqrt(n.folded || 0) * 0.8, 20);
}

/** Where an item lives in the Knowledge lists, to see it there. */
function knowledgeLink(n) {
  const seg = { skill: 'skills', memory: 'memories', instructions: 'instructions' }[n.kind];
  if (!seg) return null;
  return hashOf('knowledge', seg, new URLSearchParams({ q: n.kind === 'instructions' ? n.path : n.name }));
}

/** How strong a connection is, to choose the ones drawn at rest: a written link, then shared use, then a mention. */
const edgeStrength = (e) => ({ contains: 1000, link: 100, mention: 40, used: 30 + Math.min(e.sessions || 0, 60), similar: 10 * (e.score || 0) }[e.type] || 0);

/** The connections to draw at rest: the strongest of each item. A skill's own files always show theirs. */
function mainEdges(edges) {
  const by = new Map();
  for (const e of [...edges].sort((a, b) => edgeStrength(b) - edgeStrength(a))) {
    if (e.type === 'contains') continue;
    for (const id of [e.source, e.target]) {
      const list = by.get(id) || [];
      if (list.length < MAIN_PER_ITEM) by.set(id, [...list, e]);
    }
  }
  return new Set([...edges.filter((e) => e.type === 'contains'), ...[...by.values()].flat()]);
}

/**
 * Where everything goes: a circle per region (a project, or what works everywhere), in it a
 * circle per subject, in it the items; an open skill is a circle of its own with its files.
 * Nothing overlaps and nothing sits in a circle it is not part of. Packed from the data
 * alone, largest first, so the same knowledge always gives the same map.
 */
function layoutMap(items, regions, open) {
  const nameOf = new Map(regions.map((r) => [r.id, r]));
  const groups = new Map();
  const add = (map, key, make) => { if (!map.has(key)) map.set(key, make()); return map.get(key); };
  const files = new Map();
  for (const n of items) if (n.kind === 'reference' && n.parent && (open === true || n.parent === open)) add(files, n.parent, () => []).push(n);
  for (const n of items) {
    if (files.get(n.parent)?.includes(n) && items.some((m) => m.id === n.parent)) continue;
    const rid = n.place?.region || GENERAL_REGION;
    const region = add(groups, rid, () => ({ id: rid, name: nameOf.get(rid)?.name || GENERAL_NAME, inside: nameOf.get(rid)?.inside || [], subjects: new Map() }));
    const subject = n.place?.subject || (n.place?.basis === 'plugin' ? NO_SUBJECT_PLUGIN : NO_SUBJECT);
    add(region.subjects, subject, () => ({ id: `${rid}|${subject}`, name: subject, region: rid, items: [] })).items.push(n);
  }
  const leaf = (n, alone) => ({ node: n, room: n.kind === 'reference' ? ROOM.reference : Math.max(ROOM.item, n.r + 14, alone ? ROOM.alone : 0) });
  const tree = {
    children: [...groups.values()].map((region) => ({
      region,
      children: [...region.subjects.values()].map((subject) => ({
        subject,
        children: subject.items.sort((a, b) => b.r - a.r || a.label.localeCompare(b.label)).map((n) => (files.has(n.id)
          ? { family: n, children: [leaf(n), ...files.get(n.id).sort((a, b) => a.label.localeCompare(b.label)).map((f) => leaf(f))] }
          : leaf(n, subject.items.length < 3))),
      })),
    })),
  };
  const root = d3.hierarchy(tree).sum((d) => (d.room ? d.room ** 2 : 0)).sort((a, b) => b.value - a.value || 0);
  d3.pack().radius((d) => d.data.room).padding((d) => (d.depth === 0 ? ROOM.region : d.depth === 1 ? ROOM.subject : d.data.family ? 2 : ROOM.inside))(root);
  const out = { items: new Map(), regions: [], subjects: [], families: [] };
  root.each((d) => {
    const at = { x: d.x - root.x, y: d.y - root.y, r: d.r };
    if (d.data.node) out.items.set(d.data.node.id, at);
    else if (d.data.family) out.families.push({ ...at, id: d.data.family.id, files: d.children.length - 1 });
    // The item circles already hold the room for the names: the drawn ring adds a little.
    else if (d.data.subject) out.subjects.push({ ...d.data.subject, ...at, r: at.r });
    else if (d.data.region) out.regions.push({ ...d.data.region, ...at, r: at.r + 14, items: [...d.data.region.subjects.values()].flatMap((x) => x.items) });
  });
  return out;
}

async function graphList(project) {
  const plugins = param('plugins') === 'all' ? 'all' : '';
  const data = await api('graph', { project, plugins });
  // Another set of items is another map: the view of the last one says nothing about it.
  const shown = `${project}|${plugins}`;
  if (state.graphShown !== shown) Object.assign(state, { graphShown: shown, graphCam: null, graphGlided: false });
  if (data.map.running) followMap();
  if (!data.stats.items) {
    return h('div', { class: 'panel' }, h('div', { class: 'empty' }, h('p', {}, project ? 'Nothing Claude knows belongs to this project yet.' : 'Nothing to draw yet: no skill, memory or instruction file was found.')));
  }
  return graphView(data);
}

/** Load the graph again (a place changed, the map was updated), keeping the view. */
const reloadGraph = () => fillKnowledge(document.querySelector('.results'), 'graph');

/**
 * The graph page: filters, the drawing and a side panel with the selected item (or a
 * summary). Everything the drawing shows is also reachable from the panel's lists, so the
 * page works with a keyboard and a screen reader.
 *
 * To stay legible it draws less than the data holds: a skill's reference files fold into
 * it until the skill (or one of its files) is selected, and at rest only the strongest
 * connections of each item are drawn; pointing at an item draws all of its own.
 */
function graphView(data) {
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const hasRefs = new Set(data.nodes.filter((n) => n.kind === 'reference' && n.parent).map((n) => n.parent));
  const wrap = h('div', { class: 'graph-page' });

  const kindChips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Kinds of items' }, GRAPH_KINDS
    .filter(([k]) => data.nodes.some((n) => n.kind === k))
    .map(([k, label]) => h('button', {
      type: 'button', class: 'chip', 'data-fk': `kind:${k}`,
      onclick: () => { toggleHidden(k); paint(); },
    }, h('span', { class: `swatch k-${k}` }), label, h('span', { class: 'n' }, fmt.int(data.nodes.filter((n) => n.kind === k).length)))));
  const edgeChips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Kinds of connections' }, GRAPH_EDGES
    .filter(([t]) => data.stats.edges[t])
    .map(([t, label, tip]) => h('button', {
      type: 'button', class: 'chip', title: tip, 'data-fk': `edge:${t}`,
      onclick: () => { toggleOff(t); paint(); },
    }, s('svg', { class: 'edge-sample', viewBox: '0 0 18 6', 'aria-hidden': 'true' }, s('line', { x1: 1, y1: 3, x2: 17, y2: 3, class: `e-${t}` })), label, h('span', { class: 'n' }, fmt.int(data.stats.edges[t])))));
  const check = (key, on, label, title, change) => h('label', { class: 'check small muted', title },
    h('input', { type: 'checkbox', checked: on, 'data-fk': key, onchange: (e) => change(e.target.checked) }), label);
  const toggles = h('div', { class: 'graph-toggles' },
    check('lines', param('lines') === 'all', 'Every connection', 'At rest only the strongest connection of each item is drawn; pointing at an item shows all of its own', (on) => { setNav({ set: { lines: on ? 'all' : '' }, push: false }); paint(); }),
    check('refs', param('refs') === 'all', 'Open every skill', 'Reference files fold into their skill; selecting a skill opens it', (on) => { setNav({ set: { refs: on ? 'all' : '' }, push: false }); paint(); }),
    check('plugins', param('plugins') === 'all', 'All plugin skills', 'Plugin skills nothing here uses or names are left out by default', (on) => { setNav({ set: { plugins: on ? 'all' : '' }, push: false }); reloadGraph(); }));

  function toggleHidden(kind) {
    const set = listParam('hide');
    if (set.has(kind)) set.delete(kind); else set.add(kind);
    setNav({ set: { hide: [...set].join(',') }, push: false });
  }
  function toggleOff(type) {
    const set = offEdges();
    if (set.has(type)) set.delete(type); else set.add(type);
    const isDefault = set.size === GRAPH_OFF_DEFAULT.length && GRAPH_OFF_DEFAULT.every((t) => set.has(t));
    setNav({ set: { off: isDefault ? '' : set.size ? [...set].join(',') : 'none' }, push: false });
  }

  /** The skill whose reference files are open: the selected skill, or the selected file's skill. */
  function familyOf(id) {
    const n = byId.get(id);
    if (!n) return null;
    if (n.kind === 'skill' && hasRefs.has(n.id)) return n.id;
    return n.kind === 'reference' && n.parent ? n.parent : null;
  }
  /** Whether selecting an item can bring it into the drawing (only a kind filter keeps it out). */
  const revealable = (id) => byId.has(id) && !listParam('hide').has(byId.get(id).kind);

  /** What to draw now: the visible items and their connections (a folded file's drawn from its skill). */
  function visible() {
    const hidden = listParam('hide');
    const off = offEdges();
    const allRefs = param('refs') === 'all';
    const open = allRefs ? null : familyOf(param('sel'));
    const items = data.nodes.filter((n) => !hidden.has(n.kind) && (n.kind !== 'reference' || !n.parent || allRefs || n.parent === open));
    const ids = new Set(items.map((n) => n.id));
    const at = (id) => {
      if (ids.has(id)) return id;
      const n = byId.get(id);
      return n?.kind === 'reference' && n.parent && ids.has(n.parent) ? n.parent : null;
    };
    const edges = [];
    const seen = new Set();
    for (const e of data.edges) {
      if (off.has(e.type)) continue;
      const a = at(e.source);
      const b = at(e.target);
      if (!a || !b || a === b) continue;
      const key = a < b ? `${a}|${b}|${e.type}` : `${b}|${a}|${e.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(a === e.source && b === e.target ? e : { ...e, source: a, target: b });
    }
    const folded = new Map();
    if (!hidden.has('reference')) {
      for (const n of data.nodes) if (n.kind === 'reference' && n.parent && !ids.has(n.id) && ids.has(n.parent)) folded.set(n.parent, (folded.get(n.parent) || 0) + 1);
    }
    return { nodes: items.map((n) => (folded.has(n.id) ? { ...n, folded: folded.get(n.id) } : n)), edges, open, folding: !allRefs };
  }

  const holder = h('div', { class: 'graph-holder' });
  const side = h('aside', { class: 'panel graph-side', 'aria-live': 'polite' });
  wrap.append(h('div', { class: 'graph-filters' }, kindChips, edgeChips, toggles), h('div', { class: 'graph-body' }, holder, side));

  let drawing = null;
  function paint({ focus = false } = {}) {
    const hidden = listParam('hide');
    const off = offEdges();
    for (const b of kindChips.children) b.setAttribute('aria-pressed', String(!hidden.has(b.dataset.fk.slice(5))));
    for (const b of edgeChips.children) b.setAttribute('aria-pressed', String(!off.has(b.dataset.fk.slice(5))));
    drawing?.stop();
    drawing = drawGraph({
      ...visible(), all: data, holder, side, focus, familyOf, revealable,
      /** Select an item that needs a redraw: it is folded, or its skill opens or closes. */
      focusOn: (id) => { setNav({ set: { sel: id || '' }, push: false }); paint({ focus: !!id }); },
    });
    state.graph = drawing;
  }
  paint();
  return wrap;
}

/** Follow a map update, started here or by the daily maintenance, until it ends; then draw the new map. */
async function followMap() {
  if (state.mapPoll) return;
  state.mapPoll = true;
  const since = (state.mapAsked ||= Date.now());
  try {
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      if (state.nav.tab !== 'knowledge' || state.nav.sub !== 'graph') return;
      const { map } = await api('graph', { project: param('project') });
      // The process takes a moment to start: not running in the first seconds says nothing.
      if (map.running || (i < 3 && (map.last?.ts || 0) < since)) continue;
      const st = map.last?.ts >= since ? map.last : null;
      state.mapPoll = false; // before the redraw, which says whether an update is running
      if (!st || st.status === 'failed') toast('The map could not be updated. See System › Health.', true);
      else if (st.status === 'budget') toast('The monthly budget is spent: the rest waits for next month.', true);
      else toast(st.read ? `${fmt.plural(st.read, 'item')} placed on the map for ${fmt.usd(st.cost)}` : 'The map was already up to date');
      await reloadGraph();
      return;
    }
  } catch (err) { toast(err.message, true); } finally {
    state.mapPoll = false;
    state.mapAsked = null;
  }
}

async function updateMapNow(rebuild) {
  try {
    const asked = Date.now();
    const r = await act('map_update', rebuild ? 'rebuild' : null);
    toast(r.status === 'running' ? 'An update is already running. Try again when it ends.' : 'Claude is reading the items. This takes about a minute.');
    state.mapAsked ||= asked;
    followMap();
    await reloadGraph();
  } catch (err) { toast(err.message, true); }
}

async function compareNow(region) {
  try {
    const r = await act('set_review', region);
    toast(r.status === 'started' ? 'Claude is reading the files together. What it finds goes to the inbox in 5 to 10 minutes.' : r.status === 'running' ? 'A comparison is already running. Try again when it ends.' : sentence(r), !['started', 'running'].includes(r.status));
  } catch (err) { toast(err.message, true); }
}

function drawGraph({ nodes, edges, all, holder, side, focus, open, folding, familyOf, revealable, focusOn }) {
  // Kept while the page is open: where everything was, to move from there, and the view.
  const saved = (state.graphPos ||= new Map());
  const motion = !reducedMotion();
  const items = nodes.map((n) => ({ ...n, r: nodeRadius(n), labelText: shortLabel(n) }));
  const byId = new Map(items.map((n) => [n.id, n]));
  const allById = new Map(all.nodes.map((n) => [n.id, n]));
  const neighbors = new Map(items.map((n) => [n.id, new Set()]));
  for (const e of edges) { neighbors.get(e.source).add(e.target); neighbors.get(e.target).add(e.source); }
  const place = layoutMap(items, all.regions, folding ? open : true);
  const first = !items.some((n) => saved.has(n.id));
  for (const n of items) {
    Object.assign(n, { tx: place.items.get(n.id).x, ty: place.items.get(n.id).y });
    // An item new to the drawing starts from its skill, or in its place.
    const from = saved.get(n.id) || saved.get(n.parent) || { x: n.tx, y: n.ty };
    Object.assign(n, { x: from.x, y: from.y, fx: from.x, fy: from.y });
  }
  const groups = [...place.regions.map((g) => ({ ...g, level: 'region', key: `r:${g.id}` })), ...place.subjects.map((g) => ({ ...g, level: 'subject', key: `s:${g.id}` })), ...place.families.map((g) => ({ ...g, level: 'family', key: `f:${g.id}` }))];
  for (const g of groups) g.from = saved.get(g.key) || { x: g.x, y: g.y, r: g.level === 'family' ? 0 : g.r };

  const svg = s('svg', { class: 'graph', role: 'img', 'aria-label': `Map of ${fmt.plural(items.length, 'item')} in ${fmt.plural(place.regions.length, 'region')}, with ${fmt.plural(edges.length, 'connection')}. Use the panel to browse them.` });
  // A dot grid that pans and zooms with the drawing, so moving the view reads as moving.
  const pattern = s('pattern', { id: 'graph-grid', width: 26, height: 26, patternUnits: 'userSpaceOnUse' }, s('circle', { class: 'grid-dot', cx: 13, cy: 13, r: 0.9 }));
  const grid = s('rect', { class: 'graph-grid', fill: 'url(#graph-grid)' });
  const viewport = s('g', {});
  const areaLayer = s('g', { class: 'areas' });
  const edgeLayer = s('g', { class: 'edges' });
  const nodeLayer = s('g', { class: 'nodes' });
  const nameLayer = s('g', { class: 'area-names' });
  viewport.append(areaLayer, edgeLayer, nodeLayer, nameLayer);
  svg.append(s('defs', {}, pattern), grid, viewport);

  for (const g of groups) {
    g.circle = s('circle', { class: `area ${g.level}${g.id === GENERAL_REGION ? ' general' : ''}`, 'data-group': g.level === 'family' ? null : g.key });
    areaLayer.append(g.circle);
    if (g.level === 'family') continue;
    g.text = s('text', { class: `area-name ${g.level}`, 'data-group': g.key }, g.name);
    nameLayer.append(g.text);
  }

  const main = param('lines') === 'all' ? new Set(edges) : mainEdges(edges);
  const edgeEls = edges.map((e) => {
    const el = s('path', { class: `edge e-${e.type} k-${byId.get(e.source).kind}${main.has(e) ? '' : ' quiet'}` });
    edgeLayer.append(el);
    return { e, a: byId.get(e.source), b: byId.get(e.target), el };
  });
  const nodeEls = new Map();
  items.forEach((n, i) => {
    const g = s('g', { class: `node k-${n.kind}${n.learned ? ' learned' : ''}`, 'data-id': n.id });
    const body = s('g', { class: 'body' }, s('circle', { class: 'halo', r: n.r + 5 }), s('circle', { class: 'core', r: n.r }));
    // A folded skill wears a dashed ring and the number of files it holds.
    if (n.folded) body.append(s('circle', { class: 'stack', r: n.r + 3.5 }));
    g.append(body, s('text', { class: 'label', y: n.r + 4 }, n.labelText));
    if (n.folded) g.append(s('text', { class: 'count', x: n.r + 3, y: -n.r + 1 }, `+${n.folded}`));
    if (motion && !saved.has(n.id)) {
      g.classList.add('enter');
      body.style.animationDelay = `${Math.min(i * 5, 420)}ms`; // CSSOM: allowed under the CSP
    }
    nodeLayer.append(g);
    nodeEls.set(n.id, g);
  });

  const controls = h('div', { class: 'graph-controls' },
    h('button', { type: 'button', class: 'btn icon small', 'aria-label': 'Zoom in', title: 'Zoom in', onclick: () => zoomBy(1.5) }, '+'),
    h('button', { type: 'button', class: 'btn icon small', 'aria-label': 'Zoom out', title: 'Zoom out', onclick: () => zoomBy(1 / 1.5) }, '−'),
    h('button', { type: 'button', class: 'btn small', title: 'Fit everything in view', onclick: () => { state.graphCam = null; moveTo(frameAll()); } }, 'Fit'));
  const hint = h('p', { class: 'graph-hint' }, 'Drag to move · scroll to zoom · click an item, a subject or a project');
  holder.replaceChildren(svg, controls, hint);

  let size = { w: holder.clientWidth || 800, h: holder.clientHeight || 640 };
  const setBox = () => {
    svg.setAttribute('viewBox', `${-size.w / 2} ${-size.h / 2} ${size.w} ${size.h}`);
    for (const [k, v] of Object.entries({ x: -size.w / 2, y: -size.h / 2, width: size.w, height: size.h })) grid.setAttribute(k, v);
  };
  setBox();

  // Camera: d3-zoom owns pan, wheel, pinch and the animated moves. The whole map is in view
  // until the user moves it; a redraw keeps the view it had.
  let view = d3.zoomIdentity;
  const zoom = d3.zoom().scaleExtent([ZOOM_MIN, ZOOM_MAX]).on('zoom', (ev) => {
    if (ev.sourceEvent) { state.graphCam = ev.transform; state.graphGlided = false; hideTip(); }
    view = ev.transform;
    const t = view.toString();
    viewport.setAttribute('transform', t);
    pattern.setAttribute('patternTransform', t);
    svg.style.setProperty('--zoom', String(view.k));
    queueNames();
  });
  const svgSel = d3.select(svg).call(zoom).on('dblclick.zoom', null);

  /** The view that shows a set of circles ({x, y, r}). */
  function frameOf(list, maxK = 1.6, pad = 26) {
    if (!list.length) return view;
    const x0 = Math.min(...list.map((c) => c.x - c.r));
    const x1 = Math.max(...list.map((c) => c.x + c.r));
    const y0 = Math.min(...list.map((c) => c.y - c.r));
    const y1 = Math.max(...list.map((c) => c.y + c.r));
    const k = Math.min(Math.max(Math.min((size.w - pad * 2) / (x1 - x0), (size.h - pad * 2) / (y1 - y0)), ZOOM_MIN), maxK);
    return d3.zoomIdentity.translate(-((x0 + x1) / 2) * k, -((y0 + y1) / 2) * k).scale(k);
  }
  const frameAll = () => frameOf(place.regions);
  function moveTo(t, ms = 600) {
    if (motion && ms) svgSel.transition().duration(ms).ease(d3.easeCubicInOut).call(zoom.transform, t);
    else svgSel.interrupt().call(zoom.transform, t);
  }
  const zoomBy = (f) => {
    if (motion) svgSel.transition().duration(250).ease(d3.easeCubicOut).call(zoom.scaleBy, f).on('end', () => { state.graphCam = view; });
    else { svgSel.call(zoom.scaleBy, f); state.graphCam = view; }
  };
  const spot = (n, r = 46) => ({ x: n.tx, y: n.ty, r });
  /** Glide to an item: its open skill when that holds many files, else everything it is connected to. */
  function centerOn(id) {
    const n = byId.get(id);
    if (!n) return;
    const family = place.families.find((f) => f.id === familyOf(id));
    const t = frameOf(family?.files > 8 ? [family] : [spot(n), ...[...neighbors.get(id)].map((m) => spot(byId.get(m)))], 1.8, 40);
    glide(t);
  }
  /** A move the page makes on its own: closing what it moved to goes back to the whole map. */
  function glide(t) {
    state.graphCam = t;
    state.graphGlided = true;
    moveTo(t);
  }

  const ro = new ResizeObserver(() => {
    if (!svg.isConnected) { if (shown) ro.disconnect(); return; }
    shown = true;
    size = { w: holder.clientWidth || size.w, h: holder.clientHeight || size.h };
    setBox();
    if (!state.graphCam) moveTo(frameAll(), 0);
  });
  let shown = false;
  ro.observe(holder);

  /** A slight bend for relations, a straight line inside a skill. */
  function arc(a, b, type) {
    const bend = type === 'contains' ? 0 : 0.16;
    const mx = (a.x + b.x) / 2 - (b.y - a.y) * bend;
    const my = (a.y + b.y) / 2 + (b.x - a.x) * bend;
    return `M${a.x.toFixed(1)},${a.y.toFixed(1)}Q${mx.toFixed(1)},${my.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`;
  }
  function paintPositions(p) {
    const mix = (a, b) => a + (b - a) * p;
    for (const n of items) { n.x = mix(n.fx, n.tx); n.y = mix(n.fy, n.ty); nodeEls.get(n.id).setAttribute('transform', `translate(${n.x.toFixed(1)} ${n.y.toFixed(1)})`); }
    for (const { e, a, b, el } of edgeEls) el.setAttribute('d', arc(a, b, e.type));
    for (const g of groups) {
      const at = { x: mix(g.from.x, g.x), y: mix(g.from.y, g.y), r: mix(g.from.r, g.r) };
      g.circle.setAttribute('cx', at.x.toFixed(1));
      g.circle.setAttribute('cy', at.y.toFixed(1));
      g.circle.setAttribute('r', at.r.toFixed(1));
      g.text?.setAttribute('x', at.x.toFixed(1));
      g.text?.setAttribute('y', (at.y + at.r * (g.edge || -1)).toFixed(1));
    }
  }

  // Names. A project and a subject name their circle on its upper edge (a subject on the
  // lower one when the upper has no room); items take what room is left, the larger first. A name with no room waits for zoom, hover or selection.
  let namesQueued = false;
  let selected = null;
  let hovered = null;
  const cut = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
  function fitNames() {
    const k = view.k;
    const taken = [];
    const discs = items.map((n) => ({ id: n.id, x0: n.tx - n.r, x1: n.tx + n.r, y0: n.ty - n.r, y1: n.ty + n.r }));
    const claim = (box, own = null, over = false) => {
      if (taken.some((o) => cut(box, o)) || (!over && discs.some((d) => d.id !== own && cut(box, d)))) return false;
      taken.push(box);
      return true;
    };
    const nameItem = (n) => {
      const half = (n.labelText.length * 5.7 + 4) / 2 / k;
      const box = { x0: n.tx - half, x1: n.tx + half, y0: n.ty + n.r + 3, y1: n.ty + n.r + 3 + 12 / k };
      nodeEls.get(n.id).classList.toggle('crowded', !claim(box, n.id));
    };
    // With an item in focus, its name and those it is connected to come first.
    const lit = hovered || selected;
    const bySize = [...items].sort((a, b) => (b.id === lit) - (a.id === lit) || (b.kind === 'skill') - (a.kind === 'skill') || b.r - a.r || (b.degree || 0) - (a.degree || 0));
    const inFocus = (n) => !!lit && (n.id === lit || neighbors.get(lit).has(n.id));
    bySize.filter(inFocus).forEach(nameItem);
    for (const level of ['region', 'subject']) {
      const [w, up, down] = level === 'region' ? [8.2, 11, 11] : [6.6, 8, 8];
      for (const g of groups.filter((x) => x.level === level).sort((a, b) => b.r - a.r)) {
        const half = (g.name.length * w + 8) / 2 / k;
        const box = (edge) => ({ x0: g.x - half, x1: g.x + half, y0: g.y + g.r * edge - up / k, y1: g.y + g.r * edge + down / k });
        const edge = [-1, 1].find((e) => claim(box(e))) || [-1, 1].find((e) => claim(box(e), null, true));
        g.text.classList.toggle('crowded', !edge);
        if (edge && edge !== (g.edge || -1)) { g.edge = edge; g.text.setAttribute('y', (g.y + g.r * edge).toFixed(1)); }
      }
    }
    bySize.filter((n) => !inFocus(n)).forEach(nameItem);
  }
  function queueNames() {
    if (namesQueued) return;
    namesQueued = true;
    requestAnimationFrame(() => { namesQueued = false; fitNames(); });
  }

  const save = () => {
    for (const n of items) saved.set(n.id, { x: n.x, y: n.y });
    for (const g of groups) saved.set(g.key, { x: g.x, y: g.y, r: g.r });
  };
  // Everything moves from where it was to its new place; a first drawing is already there.
  if (motion && !first) {
    paintPositions(0);
    d3.select(viewport).transition().duration(550).ease(d3.easeCubicInOut).tween('place', () => (p) => paintPositions(p)).on('end', save);
  } else { paintPositions(1); save(); }
  moveTo(state.graphCam || frameAll(), 0);
  fitNames();

  // d3 swallows the click that ends a pan, so a click here is a real one.
  svg.addEventListener('click', (ev) => {
    const g = ev.target.closest?.('.node');
    const group = !g && ev.target.closest?.('[data-group]');
    if (group) { openGroup(groups.find((x) => x.key === group.dataset.group)); return; }
    select(g ? g.dataset.id : null, { center: false });
  });
  svg.addEventListener('pointerover', (ev) => {
    const g = ev.target.closest?.('.node');
    if (!g) return;
    const n = byId.get(g.dataset.id);
    hover(n.id);
    showTip(g, h('b', {}, n.label), h('div', { class: 'faint' }, [GRAPH_KIND_ONE[n.kind], n.place?.subject].filter(Boolean).join(' · ')),
      n.folded ? h('div', { class: 'faint' }, `${fmt.plural(n.folded, 'reference file')} · click to open`) : null);
  });
  svg.addEventListener('pointerout', (ev) => {
    if (ev.target.closest?.('.node') && !ev.relatedTarget?.closest?.('.node')) { hover(null); hideTip(); }
  });

  function hover(id) {
    hovered = id;
    queueNames();
    svg.classList.toggle('hovering', !!id);
    for (const g of nodeLayer.querySelectorAll('.hot')) g.classList.remove('hot', 'pointed');
    for (const { el } of edgeEls) el.classList.remove('hot');
    if (!id) return;
    nodeEls.get(id)?.classList.add('hot', 'pointed');
    for (const m of neighbors.get(id) || []) nodeEls.get(m)?.classList.add('hot');
    for (const { e, el } of edgeEls) if (e.source === id || e.target === id) el.classList.add('hot');
  }

  let matches = new Set();
  function select(id, { center = false } = {}) {
    // Folded items, and opening or closing a skill, need a redraw.
    if (id && !byId.has(id) && revealable(id)) { focusOn(id); return; }
    if (id && !byId.has(id)) id = null;
    if (folding && familyOf(id) !== open) { focusOn(id); return; }
    selected = id;
    queueNames();
    setNav({ set: { sel: selected || '' }, push: false });
    svg.classList.toggle('focusing', !!selected);
    for (const g of groups) g.circle.classList.remove('on');
    for (const g of nodeEls.values()) g.classList.remove('on', 'sel');
    for (const { e, el } of edgeEls) el.classList.toggle('on', !!selected && (e.source === selected || e.target === selected));
    if (selected) {
      nodeEls.get(selected).classList.add('on', 'sel');
      for (const m of neighbors.get(selected)) nodeEls.get(m)?.classList.add('on');
      if (center) centerOn(selected);
    } else if (state.graphGlided) { state.graphCam = null; state.graphGlided = false; moveTo(frameAll()); }
    side.replaceChildren(...(selected ? detailPanel(byId.get(selected)) : summaryPanel()).filter(Boolean));
  }

  /** Zoom to a project or a subject and list what it holds. */
  function openGroup(g) {
    if (selected) { selected = null; setNav({ set: { sel: '' }, push: false }); svg.classList.remove('focusing'); for (const el of nodeEls.values()) el.classList.remove('on', 'sel'); for (const { el } of edgeEls) el.classList.remove('on'); }
    for (const x of groups) x.circle.classList.toggle('on', x === g);
    glide(frameOf([g], 2.2, 40));
    side.replaceChildren(...groupPanel(g).filter(Boolean));
  }

  const matchesText = (n, text) => [n.label, n.name, n.description, n.path, n.project_name, n.place?.subject].some((x) => String(x || '').toLowerCase().includes(text));
  function search(q) {
    const text = String(q || '').toLowerCase();
    matches = new Set(text ? items.filter((n) => matchesText(n, text)).map((n) => n.id) : []);
    svg.classList.toggle('searching', !!text);
    for (const [id, g] of nodeEls) g.classList.toggle('match', matches.has(id));
    return matches;
  }

  /** A button to an item: drawn ones are selected in place; folded ones are brought in. */
  function itemButton(n, extra) {
    if (!byId.has(n.id) && !revealable(n.id)) {
      return h('span', { class: 'graph-item hidden-item' }, h('span', { class: `swatch k-${n.kind}` }), h('span', { class: 'graph-item-label' }, n.label), h('span', { class: 'faint' }, 'hidden by a filter'));
    }
    return h('button', { type: 'button', class: 'graph-item', 'data-fk': `item:${n.id}`, onclick: () => select(n.id, { center: true }) },
      h('span', { class: `swatch k-${n.kind}` }), h('span', { class: 'graph-item-label' }, n.label), extra ? h('span', { class: 'faint' }, extra) : null);
  }
  const closeButton = () => h('button', { type: 'button', class: 'btn icon quiet small', 'aria-label': 'Close details', title: 'Close', 'data-fk': 'graph-close', onclick: () => select(null) }, icon('x'));
  const regionName = (id) => all.regions.find((r) => r.id === id)?.name || GENERAL_NAME;

  /** Where an item is on the map, why, and the controls to move it. */
  function placeSection(n) {
    const p = n.place || {};
    if (p.withSkill) return h('section', { class: 'graph-place' }, h('h3', {}, 'Place'), h('p', {}, 'Goes with its skill.'));
    const why = {
      user: 'You chose this project.',
      lives: `It lives in ${n.project_name === regionName(p.region) ? 'this project' : `${n.project_name}, part of ${regionName(p.region)}`}.`,
      claude: p.why ? `Claude's reading: ${p.why.charAt(0).toLowerCase()}${p.why.slice(1).replace(/\.$/, '')}.` : 'Placed by Claude from what it says.',
      doubt: `${p.why}, so it stays with what works everywhere.`,
      plugin: 'A plugin skill is never part of a project.',
      waiting: 'Claude has not read it yet. New and changed items are read once a day.',
    }[p.basis];
    const move = async (set) => {
      try {
        await act('map_place', { item: n.id, ...set });
        toast('Place saved');
        state.graphFollow = n.id;
        await reloadGraph();
      } catch (err) { toast(err.message, true); }
    };
    const own = p.basis === 'user' ? p.region || GENERAL_REGION : '';
    const subjects = [...new Set(all.nodes.map((m) => m.place?.subject).filter(Boolean))].sort();
    const project = h('select', { 'data-fk': 'place-project', onchange: (e) => move({ project: e.target.value }) },
      h('option', { value: '', selected: own === '' }, 'Automatic'),
      h('option', { value: GENERAL_REGION, selected: own === GENERAL_REGION }, GENERAL_NAME),
      all.regions.map((r) => h('option', { value: r.id, selected: own === r.id }, r.name)));
    const subject = h('input', { type: 'text', list: 'graph-subjects', maxlength: 40, placeholder: p.subject || 'Automatic', value: p.subjectByUser ? p.subject : '', 'data-fk': 'place-subject', onchange: (e) => move({ subject: e.target.value.trim() }) });
    return h('section', { class: 'graph-place' },
      h('h3', {}, 'Place'),
      h('p', {}, h('b', {}, regionName(p.region)), p.subject ? ` › ${p.subject}` : null),
      why ? h('p', { class: 'muted small-text' }, why) : null,
      disclose('Move it', h('div', { class: 'graph-move' },
        h('label', {}, h('span', {}, 'Project'), project),
        h('label', {}, h('span', {}, 'Subject'), subject),
        h('datalist', { id: 'graph-subjects' }, subjects.map((x) => h('option', { value: x }))),
        h('p', { class: 'faint small-text' }, 'This only changes the map: no file is moved. Leave the subject empty to go back to automatic.'))));
  }

  function detailPanel(n) {
    const full = allById.get(n.id) || n;
    const lists = new Map();
    for (const e of all.edges) {
      if (e.source !== n.id && e.target !== n.id) continue;
      const other = allById.get(e.source === n.id ? e.target : e.source);
      if (!other) continue;
      const outgoing = e.type === 'contains' ? e.source === n.id : (e.from ? e.from === n.id : e.source === n.id);
      const label = EDGE_READS[e.type][outgoing ? 0 : 1];
      if (!lists.has(label)) lists.set(label, []);
      lists.get(label).push({ other, e });
    }
    const usage = n.uses ? `${n.kind === 'skill' ? 'Used' : 'Read'} ${fmt.plural(n.uses, 'time')}${n.lastUsed ? `, last ${fmt.when(n.lastUsed)}` : ''}`
      : n.kind === 'skill' || n.kind === 'memory' ? `Not ${n.kind === 'skill' ? 'used' : 'read'} since Ouroboros started measuring` : null;
    const link = knowledgeLink(n);
    return [
      h('div', { class: 'graph-side-head' }, h('h2', {}, n.label), closeButton()),
      h('div', { class: 'graph-tags' }, pill(GRAPH_KIND_ONE[n.kind]), n.memoryType ? pill(n.memoryType) : null, n.learned ? pill('changed by Ouroboros', 'accent') : null),
      n.path ? h('p', { class: 'mono graph-path' }, n.path) : null,
      full.description ? clampText(full.description) : null,
      usage ? h('p', { class: 'muted small-text' }, usage) : null,
      placeSection(full),
      full.dangling?.length ? h('div', { class: 'graph-warn' }, icon('alert'), h('div', {}, h('b', {}, 'Broken links: '), full.dangling.map((d) => `[[${d}]]`).join(', '), '. Nothing with that name exists.')) : null,
      lists.size ? h('div', { class: 'graph-conns' }, [...lists].map(([label, list]) => h('section', {},
        h('h3', {}, label, h('span', { class: 'n' }, fmt.int(list.length))),
        h('ul', { class: 'graph-list' }, list.sort((a, b) => (b.e.sessions || 0) - (a.e.sessions || 0) || a.other.label.localeCompare(b.other.label)).slice(0, 60).map(({ other, e }) => h('li', {},
          itemButton(other, e.type === 'used' ? `${e.sessions} sessions` : e.type === 'similar' ? `${Math.round(e.score * 100)}%` : null)))))))
        : h('p', { class: 'faint' }, 'No connections: nothing links to it, names it or was used with it.'),
      link ? h('p', {}, h('a', { href: link }, 'Show in the Knowledge list')) : null,
    ];
  }

  function groupPanel(g) {
    const sections = g.level === 'region' ? place.subjects.filter((x) => x.region === g.id).sort((a, b) => b.items.length - a.items.length) : [g];
    return [
      h('div', { class: 'graph-side-head' }, h('h2', {}, g.name), closeButton()),
      h('p', { class: 'muted' }, g.level === 'subject' ? `${fmt.plural(g.items.length, 'item')} in ${regionName(g.region)}`
        : [fmt.plural(g.items.length, 'item'), g.inside.length ? `includes ${g.inside.join(', ')}` : null].filter(Boolean).join(' · ')),
      g.level === 'region' && g.id !== GENERAL_REGION ? compareState(g) : null,
      ...sections.map((x) => h('section', { class: 'graph-browse' },
        g.level === 'region' ? h('h3', {}, x.name, h('span', { class: 'n' }, fmt.int(x.items.length))) : null,
        h('ul', { class: 'graph-list' }, x.items.map((n) => h('li', {}, itemButton(n)))))),
    ];
  }

  /** How current the map is, and the button to update it. */
  function mapState() {
    const m = all.map;
    if (m.running || state.mapPoll) return h('p', { class: 'graph-map muted small-text' }, 'Claude is reading the items…');
    const button = (label, rebuild, title) => h('button', { type: 'button', class: 'linklike', title, 'data-fk': `map:${rebuild ? 'rebuild' : 'update'}`, onclick: () => updateMapNow(rebuild) }, label);
    if (m.off) return m.waiting ? h('p', { class: 'graph-map muted small-text' }, `${fmt.plural(m.waiting, 'item')} not read: background reviews are off, so the map is not updated.`) : null;
    if (m.waiting) return h('p', { class: 'graph-map muted small-text' }, `${fmt.plural(m.waiting, 'item')} not read yet. The map is updated once a day. `, button('Update it now', false, 'Claude reads only what is new or changed'));
    return h('p', { class: 'graph-map muted small-text' }, m.last?.ts ? `Map checked ${fmt.when(m.last.ts)}. ` : '', button('Rebuild it', true, 'Claude reads every item again and chooses new subjects; your own choices stay'));
  }

  /** When a project's files were last compared with each other, and the button to do it now. */
  function compareState(g) {
    const m = all.map;
    const line = (...x) => h('p', { class: 'graph-map muted small-text' }, ...x);
    if (m.comparing) return line('Claude is reading a project\u2019s files together. It takes 5 to 10 minutes; what it finds goes to the inbox.');
    if (m.compareOff) return null;
    const c = all.regions.find((r) => r.id === g.id)?.compared;
    const said = c?.status === 'failed' ? 'The last comparison failed (System \u203a Health). '
      : c?.ts ? `Files compared ${fmt.when(c.ts)}: ${c.kept ? fmt.plural(c.kept, 'finding') : 'nothing found'}, ${fmt.usd(c.cost)}. ` : 'Its files were never compared with each other. ';
    return line(said, h('button', {
      type: 'button', class: 'linklike', 'data-fk': 'compare', title: 'Looks for contradictions, copies and missing pointers. Nothing is changed: findings go to the inbox.',
      onclick: () => compareNow(g.id),
    }, 'Compare them now'), ' (about US$ 6 with 65 files)', m.compareWeekly ? '. Also once a week when something changed.' : '.');
  }

  function summaryPanel() {
    const st = all.stats;
    const lonely = all.nodes.filter((n) => !n.degree);
    const dangling = all.nodes.filter((n) => n.dangling?.length);
    const doubts = all.nodes.filter((n) => n.place?.basis === 'doubt');
    const byKind = GRAPH_KINDS.map(([k, label]) => [k, label, all.nodes.filter((n) => n.kind === k).sort((a, b) => (b.degree || 0) - (a.degree || 0) || a.label.localeCompare(b.label))]).filter(([, , l]) => l.length);
    return [
      h('h2', {}, 'What Claude knows'),
      h('p', { class: 'muted' }, `${fmt.plural(st.items, 'item')}, grouped by the project they serve and by subject. Bigger circles are used more; a ring marks what Ouroboros wrote or changed; a dashed ring holds a skill's reference files. Point at an item to see all its connections.`),
      mapState(),
      h('ul', { class: 'graph-list' }, groups.filter((g) => g.level === 'region').sort((a, b) => b.items.length - a.items.length).map((g) => h('li', {},
        h('button', { type: 'button', class: 'graph-item', 'data-fk': g.key, onclick: () => openGroup(g) }, h('span', { class: 'graph-item-label' }, g.name), h('span', { class: 'faint' }, fmt.plural(g.items.length, 'item')))))),
      doubts.length ? disclose(`Unclear place (${fmt.int(doubts.length)})`,
        h('p', { class: 'faint small-text' }, 'What Claude read and what the links or the use say do not agree. You can choose the place.'),
        h('ul', { class: 'graph-list' }, doubts.map((n) => h('li', {}, itemButton(n))))) : null,
      lonely.length ? disclose(`Unconnected (${fmt.int(lonely.length)})`,
        h('p', { class: 'faint small-text' }, 'Nothing links to these, names them or used them with something else. Candidates to link, merge or retire.'),
        h('ul', { class: 'graph-list' }, lonely.map((n) => h('li', {}, itemButton(n))))) : null,
      dangling.length ? disclose(`Broken links (${fmt.int(st.dangling)})`,
        h('ul', { class: 'graph-list' }, dangling.map((n) => h('li', {}, itemButton(n, n.dangling.map((d) => `[[${d}]]`).join(', ')))))) : null,
      disclose('Browse every item', ...byKind.map(([, label, list]) => h('section', { class: 'graph-browse' },
        h('h3', {}, label, h('span', { class: 'n' }, fmt.int(list.length))),
        h('ul', { class: 'graph-list' }, list.map((n) => h('li', {}, itemButton(n, n.degree ? fmt.plural(n.degree, 'link') : null))))))),
    ];
  }

  const initial = param('sel');
  if (initial && byId.has(initial)) {
    select(initial);
    if (focus || state.graphFollow === initial) centerOn(initial);
    state.graphFollow = null;
  } else side.replaceChildren(...summaryPanel().filter(Boolean));
  if (param('q')) search(param('q'));

  return {
    stop() { svgSel.interrupt(); d3.select(viewport).interrupt(); ro.disconnect(); save(); },
    search(q) {
      // A search replaces the selection: one highlight at a time.
      if (selected && q) select(null);
      const found = search(q);
      if (found.size === 1) { select([...found][0], { center: true }); return; }
      // Nothing drawn matches: one folded match is brought in.
      const text = String(q || '').toLowerCase();
      if (!found.size && text) {
        const hidden = all.nodes.filter((n) => !byId.has(n.id) && revealable(n.id) && matchesText(n, text));
        if (hidden.length === 1) select(hidden[0].id, { center: true });
      }
    },
  };
}

/** The name under an item's circle: a CLAUDE.md by its folder, a file without its extension. */
function shortLabel(n) {
  const parts = n.label.split('/').filter((x) => x !== '.claude');
  const text = n.kind === 'instructions' ? `${parts.length > 2 ? parts.at(-2) : '~'} (${parts.at(-1)})`
    : n.kind === 'reference' || n.kind === 'rules' ? parts.at(-1).replace(/\.md$/, '')
      : n.kind === 'memory' ? n.label.replace(/[-_]+/g, ' ') : n.label;
  return text.length > 26 ? `${text.slice(0, 25).trimEnd()}…` : text;
}

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------- Activity ----------
const OUTCOME = {
  created: ['saved', 'good'], patched: ['saved into a file', 'good'], duplicate: ['already known', ''], approved_duplicate: ['approved, already saved', ''], dropped: ['dropped', ''],
  merged: ['merged', ''], suggested: ['fix suggested', 'info'], dismissed: ['fix dismissed', ''], fixed: ['fixed in the project', 'good'], queued: ['in the inbox', 'info'],
  conflict: ['conflict', 'warn'], rejected_by_user: ['rejected by you', 'bad'], undone: ['undone by you', 'bad'], pending: ['being checked', 'info'], rejected: ['rejected', 'bad'], over_budget: ['over budget', 'warn'], error: ['error', 'bad'],
  measured: ['measured only', ''],
};
function outcomePill(o) {
  const [label, tone] = OUTCOME[o || 'measured'] || [o.replace(/_/g, ' '), ''];
  return pill(label, '', tone || null);
}
function reviewState(st) {
  const map = { done: ['good', 'reviewed'], ok: ['good', 'done'], queued: ['warn', 'queued'], running: ['info', 'running'], skipped: ['', 'skipped'], failed: ['bad', 'failed'], waiting: ['warn', 'to finish later'] };
  const [tone, label] = map[st] || ['', 'not reviewed'];
  return pill(label, '', tone || null);
}

const ACTIVITY_SEGS = ['sessions', 'reviews', 'proposals', 'dropped', 'corrections'];
const PERIODS = [['', 'All time'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year']];

const ACTIVITY_LISTS = {
  sessions: {
    noun: ['session', 'sessions'], search: 'Filter by folder', empty: 'No sessions recorded yet. Start a Claude Code session with the plugin enabled.',
    columns: [
      { label: 'Started', sort: 'date', render: (r) => h('span', { class: 'nowrap' }, fmt.datetime(r.started_at)) },
      { label: 'Project', render: (r) => h('span', { title: r.cwd ? tilde(r.cwd) : null }, projectName(r)) },
      { label: 'Turns', num: true, render: (r) => fmt.int(r.turns) },
      { label: 'Tool calls', num: true, render: (r) => h('span', {}, fmt.int(r.tool_calls), r.tool_fails ? h('span', { class: 'faint' }, ` · ${r.tool_fails} failed`) : null) },
      { label: 'Corrections', num: true, render: (r) => fmt.int(r.corrections) },
      { label: 'Proposed', num: true, render: (r) => fmt.int(r.candidates) },
      { label: 'Cost', num: true, render: (r) => fmt.usd(r.cost) },
      { label: 'Review', render: (r) => reviewState(r.queue_state) },
    ],
  },
  reviews: {
    noun: ['review', 'reviews'], search: 'Filter by trigger or detail', empty: 'No reviews yet.',
    note: 'In-session reviews run inside your session and use your plan; the others are isolated Haiku calls billed per use.',
    columns: [
      { label: 'When', sort: 'date', render: (r) => fmt.datetime(r.ts) },
      { label: 'Kind', render: (r) => cellMain(r.mode === 'inloop' ? 'In-session' : r.mode === 'fork' ? 'Background copy' : r.mode === 'background' ? 'End of session' : r.mode === 'corrections' ? 'Correction count' : r.mode === 'repeats' ? 'Repeated rules' : r.mode === 'maintenance' ? 'Maintenance' : r.mode === 'set' ? 'Comparison of files' : r.mode, r.trigger) },
      { label: 'Project', render: (r) => projectName(r) },
      { label: 'Status', render: (r) => h('span', { title: r.detail || '' }, reviewState(r.status)) },
      { label: 'Turns', num: true, render: (r) => fmt.int(r.turns_reviewed) },
      { label: 'Corrections', num: true, render: (r) => fmt.int(r.corrections) },
      { label: 'Learned', num: true, render: (r) => fmt.int(r.learned + r.patched) },
      { label: 'Tokens', num: true, render: (r) => fmt.compact(r.input + r.output) },
      { label: 'Cost', num: true, render: (r) => (r.mode === 'inloop' ? h('span', { class: 'faint', title: 'Runs inside your session, on your plan' }, 'plan') : fmt.usd(r.cost_usd)) },
    ],
  },
  proposals: {
    noun: ['proposal', 'proposals'], search: 'Filter by title or text', empty: 'No proposals match.',
    note: 'Everything reviews proposed to learn, and what happened to each. Undo change reverts only the lines that change wrote.',
    columns: [
      { label: 'Proposal', render: (r) => cellMain(r.title, r.summary, { clamp: true }) },
      { label: 'Kind', render: (r) => (r.kind === 'memory' && r.memory_type ? `memory · ${r.memory_type}` : r.kind) },
      { label: 'Project', render: (r) => projectName(r) },
      { label: 'Session', sort: 'date', render: (r) => fmt.date(r.session_started_at) },
      { label: 'Outcome', render: (r) => outcomePill(r.outcome) },
      { label: '', cls: 'actions-cell', render: (r) => (r.outcome === 'patched' && r.cs_status === 'applied' && r.cs_batch
        ? actionButton('Undo change', 'undo_change', r.changeset_id, { small: true, variant: 'quiet', iconName: 'undo', confirmText: 'Undo this change?', title: 'Revert only the lines this change wrote; later edits to the file stay' })
        : null) },
    ],
  },
  dropped: {
    noun: ['dropped proposal', 'dropped proposals'], search: 'Filter by title or reason',
    list: true,
    row: (d) => h('li', { 'data-entry': `d:${d.id}` },
      h('div', { class: 'row-main' }, h('div', { class: 'row-title', tabindex: '-1', 'data-row-focus': '' }, d.title),
        h('div', { class: 'small muted' }, d.note || OUTCOME[d.outcome]?.[0] || d.outcome),
        h('div', { class: 'small faint' }, `${projectName(d)} · ${fmt.date(d.decided_at || d.session_started_at)}`)),
      actionButton('Restore', 'restore', d.id, { small: true, variant: 'quiet', title: 'Put it back in the inbox to be checked again' })),
    empty: () => emptyState('Nothing dropped', 'Proposals the knowledge check drops (already documented, one-off, stale, duplicate) appear here with the reason.', 'info'),
  },
  corrections: {
    noun: ['correction', 'corrections'], search: 'Filter by what you said',
    list: true,
    row: (x) => h('li', { 'data-entry': `x:${x.id}` },
      h('div', { class: 'row-main' }, h('div', {}, `“${x.quote}”`), h('div', { class: 'small faint' }, `${x.kind} · ${projectName(x)} · ${fmt.date(x.session_started_at)}`))),
    empty: () => emptyState('No corrections recorded', 'Reviews count the times you redirected Claude; they show up here.', 'info'),
  },
};

let activitySeq = 0;

async function renderActivity() {
  const seg = ACTIVITY_SEGS.includes(state.nav.sub) ? state.nav.sub : 'sessions';
  const project = param('project');
  const days = param('days');
  const [counts, facets] = await settle([api('activity_counts', { project, days }), seg === 'proposals' ? api('proposals', { limit: 1 }) : null]);
  const n = failed(counts) ? {} : counts;
  const results = h('div', { class: 'results' });
  const refill = () => fillActivity(results, seg);

  const filters = [
    projectFilter(),
    selectControl(days, PERIODS, 'Period', (v) => go({ set: { days: v } })),
  ];
  if (seg === 'proposals' && facets && !failed(facets)) {
    filters.push(
      selectControl(param('kind'), [['', 'Kind: all'], ...facets.kinds.map((k) => [k, k])], 'Kind', (v) => { setNav({ set: { kind: v }, push: true }); refill(); }),
      selectControl(param('outcome'), [['', 'Outcome: all'], ...facets.outcomes.map((o) => [o, OUTCOME[o]?.[0] || o])], 'Outcome', (v) => { setNav({ set: { outcome: v }, push: true }); refill(); }));
  }
  filters.push(searchBox(param('q'), ACTIVITY_LISTS[seg].search, (q) => { setNav({ set: { q }, push: false }); refill(); }, `search:activity:${seg}`));

  const toolbar = h('div', { class: 'toolbar' },
    segmented(ACTIVITY_SEGS.map((x) => [x, x[0].toUpperCase() + x.slice(1), n[x]]), seg,
      (next) => go({ sub: next, keep: false, set: { project, days } }), 'Activity lists'),
    h('div', { class: 'filters' }, ...filters));
  await fillActivity(results, seg);
  return [
    pageHead('Activity', 'What happened: sessions, the reviews that read them, what they proposed, and what the knowledge check dropped.'),
    toolbar,
    results,
  ];
}

async function fillActivity(results, seg) {
  const seq = ++activitySeq;
  const spec = ACTIVITY_LISTS[seg];
  const filters = { project: param('project'), days: param('days'), q: param('q'), kind: param('kind'), outcome: param('outcome'), dir: param('dir') };
  const key = `activity:${seg}:${JSON.stringify(filters)}`;
  let content;
  try {
    const first = await api(seg, { ...filters, limit: firstLimit(key) });
    const load = (offset, limit) => api(seg, { ...filters, offset, limit });
    if (!first.total) {
      content = h('div', { class: 'panel' }, typeof spec.empty === 'function' && !Object.values(filters).some(Boolean) ? spec.empty()
        : h('div', { class: 'empty' }, h('p', {}, Object.values(filters).some(Boolean) ? `No ${spec.noun[1]} match the filters.` : spec.empty)));
    } else if (spec.list) {
      const list = h('ul', { class: 'rows' });
      content = h('div', { class: 'panel' }, list, paged({ key, first, list, row: spec.row, noun: spec.noun, load }));
    } else {
      const dir = param('dir') || 'desc';
      const t = dataTable(spec.columns, {
        sort: 'date', dir, stack: true,
        onSort: (_, d) => { setNav({ set: { dir: d === 'desc' ? '' : d }, push: false }); fillActivity(results, seg); },
      });
      const row = (r) => t.row({ ...r, _key: r.id ? `r:${r.id}` : null });
      content = h('div', { class: 'panel' }, t.el, paged({ key, first, list: t.tbody, row, noun: spec.noun, load }),
        spec.note ? h('div', { class: 'table-note' }, spec.note) : null);
    }
  } catch (err) {
    content = sectionError(err, 'this list');
  }
  if (seq !== activitySeq) return;
  const focusKey = results.contains(document.activeElement) ? document.activeElement.dataset.fk : null;
  results.replaceChildren(content);
  if (focusKey) results.querySelector(`[data-fk="${CSS.escape(focusKey)}"]`)?.focus();
}

// ---------- System ----------
/** What the reviews made while a session runs yield: in session, or by a background copy. Each one reads the whole context again. */
function yieldPanel(i, title, note, billed = false) {
  if (!i || !i.reviews) return h('div', { class: 'panel pad' }, h('h3', { class: 'bars-title' }, title), h('p', { class: 'muted small flush' }, 'None in this period.'));
  const share = i.finished ? fmt.pct((i.saved / i.finished) * 100) : '—';
  return h('div', { class: 'panel pad' },
    h('h3', { class: 'bars-title' }, title),
    h('dl', { class: 'facts' },
      ...[['Reviews', fmt.int(i.reviews)], ['Finished', fmt.int(i.finished)], ['Saved something', `${fmt.int(i.saved)} (${share})`],
        ['Skipped', fmt.int(i.skipped.reduce((n, x) => n + x.n, 0))], ['Read per finished review', i.avgTokensRead === null ? '—' : `${fmt.int(i.avgTokensRead)} tok`],
        ...(billed ? [['Cost', `${fmt.usd(i.usd)}${i.finished ? ` (${fmt.usd(i.usd / i.finished)} each)` : ''}`]] : [])]
        .map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v)))),
    i.skipped.length ? h('ul', { class: 'small faint flush' }, i.skipped.map((x) => h('li', {}, `${fmt.int(x.n)} skipped: ${x.detail}`))) : null,
    h('p', { class: 'small faint panel-note' }, note));
}

/** The skill listing of one session against what Claude Code gives it, and who fills it. */
function listingBudget(l, budgetRow) {
  const small = l.chars > l.budget200k;
  const large = l.chars > l.budget1m;
  const top = l.groups.slice(0, 6);
  return [
    budgetRow(l.fixed ? 'Skill listing' : 'Skill listing, 200K context', l.chars, l.budget200k, 'characters'),
    l.fixed ? null : budgetRow('Skill listing, 1M context', l.chars, l.budget1m, 'characters'),
    small ? h('div', { class: 'callout' }, icon('alert'), h('div', {},
      h('b', {}, l.fixed || large ? 'The listing does not fit. ' : 'The listing does not fit a 200K context. '),
      'Claude Code keeps every skill\u2019s name and drops the descriptions of those used least, so Claude may not open them when it should. Disable plugins you do not use, or raise ', h('code', {}, l.fixed ? 'SLASH_COMMAND_TOOL_CHAR_BUDGET' : 'skillListingBudgetFraction'), ' in settings.json.')) : null,
    h('ul', { class: 'fills', 'aria-label': 'What fills the listing' }, top.map((g) => h('li', {},
      h('span', {}, g.plugin ? `Plugin ${g.name}` : g.name), h('span', {}, `${fmt.plural(g.skills, 'skill')} · ${fmt.int(g.chars)} characters`)))),
    h('p', { class: 'small faint panel-note' }, `${l.skills} skills Claude can invoke in one session: plugins\u2019, your own and ${l.project ? `those of ${l.project}, the largest project` : 'a project\u2019s'}. Built-in and claude.ai skills are not counted.`),
  ];
}

async function renderSystem() {
  const [hl, q, c, failedFirst, errorsFirst, v, o, rep] = await settle([
    api('health'), api('quality', { days: state.days }), api('cost', { days: state.days }),
    api('problems', { type: 'failed', limit: 10 }), api('problems', { type: 'errors', limit: 10 }),
    api('value', { days: state.days }), api('overview', { days: state.days }), api('repeated', { days: state.days }),
  ]);
  const opts = failed(hl) ? null : hl.options;

  let status;
  if (failed(hl) || failed(c)) status = sectionError(failed(hl) ? hl : c, 'the status');
  else {
    const queue = Object.fromEntries(hl.queue.map((x) => [x.state, x.n]));
    const alive = hl.capture.lastEventAt && Date.now() - hl.capture.lastEventAt < 7 * 86_400_000;
    status = h('div', { class: 'grid-3' },
      h('div', { class: 'panel status-card' },
        h('div', { class: 'head' }, h('span', { class: `dot ${alive ? 'good' : 'warn'}` }), alive ? 'Recording sessions' : 'No recent activity'),
        h('div', { class: 'big' }, fmt.int(hl.capture.eventsLast24h)),
        h('p', {}, `events in the last 24 h · last ${fmt.ago(hl.capture.lastEventAt)}`)),
      h('div', { class: 'panel status-card' },
        h('div', { class: 'head' }, h('span', { class: `dot ${queue.failed ? 'bad' : 'good'}` }), 'Reviewer'),
        h('div', { class: 'big' }, fmt.int(queue.done || 0)),
        h('p', {}, `sessions reviewed · ${fmt.int(queue.skipped || 0)} skipped · ${fmt.int((queue.queued || 0) + (queue.running || 0))} pending · ${fmt.int(queue.failed || 0)} failed`),
        h('p', { class: 'small faint' }, opts ? `${opts.reviewerModel} · end-of-session ${(opts.backgroundReview ?? opts.measureReview) ? 'on' : 'off'} · ${opts.forkReview ? `background copy every ${opts.forkReviewEverySteps ?? 15} steps or ${opts.reviewEveryTurns ?? 10} turns` : `in-session ${opts.inloopReview === false ? 'off' : `every ${opts.reviewEveryTurns ?? 10} turns`}`} · autonomy ${opts.autonomy || 'auto'}` : 'Options are reported at the next session start.')),
      h('div', { class: 'panel status-card' },
        h('div', { class: 'head' }, h('span', { class: `dot ${c.month.budget && c.month.usd >= c.month.budget ? 'bad' : 'good'}` }), 'Cost this month'),
        h('div', { class: 'big' }, fmt.usd(c.month.usd)),
        c.month.budget ? meter(c.month.usd, c.month.budget, { label: 'Monthly budget used' }) : null,
        h('p', {}, c.month.budget ? `of ${fmt.usd(c.month.budget)}; reviews pause for the month when it is reached` : 'budget not reported yet'),
        c.month.forkBudget ? h('p', { class: 'small faint' }, `Background copies, with a budget of their own: ${fmt.usd(c.month.forkUsd)} of ${fmt.usd(c.month.forkBudget)}`) : null,
        c.month.setBudget || c.month.setUsd ? h('p', { class: 'small faint' }, `Comparisons of a project's files, with a budget of their own: ${fmt.usd(c.month.setUsd)}${c.month.setBudget ? ` of ${fmt.usd(c.month.setBudget)}` : ''}`) : null));
  }

  // Learning quality: what the knowledge check did, and how you judged it.
  let quality;
  if (failed(q)) quality = sectionError(q, 'learning quality');
  else {
    const pct = (x) => (x === null || x === undefined ? '—' : fmt.pct(x * 100));
    const changes = Object.fromEntries((q.changes || []).map((x) => [x.status, x.n]));
    const reasons = Object.entries(q.dropReasons).sort((a, b) => b[1] - a[1]);
    const maxReason = Math.max(1, ...reasons.map((r) => r[1]));
    const signals = [];
    if (q.proposed >= 10 && q.dropped / q.proposed > 0.5) signals.push('Most proposals are dropped by the knowledge check: reviews keep proposing what is already documented or fails the rubric.');
    if (q.undoRate !== null && q.writes >= 5 && q.undoRate > 0.2) signals.push('More than 1 in 5 writes was undone: things are being saved that you do not want.');
    if (q.approvalRate !== null && q.approvalRate < 0.5) signals.push('You reject most of what reaches the inbox: consider a stricter autonomy, or look at why in Activity.');
    if ((changes.stale || 0) >= 3) signals.push(`${changes.stale} changes went stale because their files changed before approval: review the inbox more often.`);
    quality = h('div', { class: 'panel' },
      h('dl', { class: 'facts' },
        ...[['Proposed', q.proposed], ['Saved', q.saved], ['In the inbox now', q.inbox], ['Dropped', q.dropped],
          ['Merged or known', (q.merged || 0) + (q.duplicates || 0)], ['Fixes suggested', q.suggested || 0], ['Approval rate', pct(q.approvalRate)], ['Undo rate', pct(q.undoRate)]]
          .map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, typeof v === 'number' ? fmt.int(v) : v)))),
      reasons.length ? h('div', { class: 'bars' },
        h('h3', { class: 'bars-title' }, 'Why proposals were dropped'),
        reasons.map(([r, n]) => h('div', { class: 'bar-row' }, h('span', {}, r), h('div', { class: 'track' }, h('span', { style: `width:${(n / maxReason) * 100}%` })), h('span', { class: 'num' }, fmt.int(n))))) : null,
      h('div', { class: 'table-note' }, `Changes to files: ${fmt.int(changes.applied || 0)} applied · ${fmt.int(changes.pending || 0)} waiting · ${fmt.int(changes.rejected || 0)} rejected · ${fmt.int(changes.superseded || 0)} recomposed · ${fmt.int(q.rejectedByUser)} learnings rejected by you`),
      signals.length ? signals.map((t) => h('div', { class: 'signal' }, icon('alert'), t))
        : h('div', { class: 'signal ok' }, icon('check'), 'No quality warnings.'));
  }

  let costSection;
  if (failed(c)) costSection = [sectionError(c, 'the cost')];
  else {
    const mode = Object.fromEntries(c.byMode.map((m) => [m.mode, m]));
    const bgUsd = Object.values(mode).filter((m) => m.mode !== 'inloop').reduce((n, m) => n + m.usd, 0);
    const bgN = Object.values(mode).filter((m) => m.mode !== 'inloop').reduce((n, m) => n + m.n, 0);
    // Skipped reviews make no model call: the average divides by the calls that were billed.
    const bgBilled = Object.values(mode).filter((m) => m.mode !== 'inloop').reduce((n, m) => n + m.billed, 0);
    costSection = [
      h('div', { class: 'panel' }, h('dl', { class: 'facts' },
        ...[['Reviews', fmt.int(bgN + (mode.inloop?.n || 0))], ['Billed reviews', fmt.usd(bgUsd)], ['Average per billed review', bgBilled ? fmt.usd(bgUsd / bgBilled) : '—'],
          ['Context per session', `${fmt.int(c.overhead.tokensPerSession)} tok`]].map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v))))),
      yieldPanel(c.inloop, 'In-session reviews', 'Each in-session review reads the whole context again (input, cache read and cache write tokens), on your own plan. A low share saved against a high read per review means the cadence costs more than it yields.'),
      c.fork?.reviews ? yieldPanel(c.fork, 'Background copy reviews', 'Each one runs a read-only copy of the session on its own model, with a monthly budget of its own. If ten finished reviews save nothing, turn fork_review off.', true) : null,
      h('div', { class: 'charts spaced' },
        barChart({ title: 'Billed review cost', data: c.series, value: (d) => d.usd, format: fmt.usd, tip: (d) => [fmt.day(d.day), fmt.plural(d.reviews, 'review')] }),
        barChart({ title: 'Reviews', data: c.series, value: (d) => d.reviews, format: (x) => fmt.int(x), tip: (d) => [fmt.day(d.day)] })),
    ];
  }

  let budgets;
  if (failed(hl)) budgets = sectionError(hl, 'the context budgets');
  else {
    const budgetRow = (label, used, limit, unit) => h('div', { class: 'budget' },
      h('div', { class: 'line' }, h('span', {}, label), h('span', {}, `${fmt.int(used)} / ${fmt.int(limit)} ${unit}`)), meter(used, limit, { label }));
    budgets = h('div', { class: 'grid-2' },
      h('div', { class: 'panel pad' },
        h('h3', {}, 'Always in context'),
        listingBudget(hl.skillListing, budgetRow)),
      h('div', { class: 'panel pad' },
        h('h3', {}, 'MEMORY.md indexes'),
        hl.indexes.length ? hl.indexes.map((ix) => budgetRow(ix.project_name || ix.project, ix.lines, hl.budgets.memoryIndexLines, 'lines'))
          : h('p', { class: 'muted small' }, 'No memory indexes found.'),
        h('p', { class: 'small faint panel-note' }, `Claude Code loads only the first 200 lines (25 KB) of each index; Ouroboros stops adding at ${hl.budgets.memoryIndexLines}.`)));
  }

  const problemList = (title, first, type, row) => {
    if (failed(first)) return h('div', { class: 'panel pad' }, h('h3', { class: 'bars-title' }, title), sectionError(first, title.toLowerCase()));
    const list = h('ul', { class: 'rows problems' });
    const key = `problems:${type}`;
    const foot = first.total ? paged({ key, first, list, row, size: 20, noun: [title === 'Errors' ? 'error' : 'failed review', title === 'Errors' ? 'errors' : 'failed reviews'], load: (offset, limit) => api('problems', { type, offset, limit }) }) : null;
    return h('div', { class: 'panel pad' }, h('h3', { class: 'bars-title' }, title),
      first.total ? [list, foot] : h('p', { class: 'muted small flush' }, 'None.'));
  };
  const problems = h('div', { class: 'grid-2' },
    problemList('Failed reviews', failedFirst, 'failed', (r) => h('li', {}, h('div', { class: 'small' }, r.detail), h('div', { class: 'small faint' }, `${fmt.datetime(r.ts)} · ${r.session_id}`))),
    problemList('Errors', errorsFirst, 'errors', (e) => h('li', {}, h('div', { class: 'mono' }, String(e.message || '').split('\n')[0]), h('div', { class: 'small faint' }, `${fmt.datetime(e.ts)} · ${e.source}`))));

  return [
    pageHead('System', 'Is everything running, does learning change anything, and what does it cost?'),
    status,
    // Claude Code's auto memory is off where the last session started: say what that means.
    !failed(hl) && hl.autoMemory && !hl.autoMemory.on
      ? h('div', { class: 'panel spaced', role: 'status' }, h('div', { class: 'signal warn' }, icon('alert'), h('div', {}, h('b', {}, 'Warning: '), hl.autoMemory.text)))
      : null,
    h('section', { class: 'section', id: 'effect' }, sectionHead('Effect', 'Learning works when you do not have to repeat what is saved.'), ...effectSection(v, o, rep)),
    h('section', { class: 'section' }, sectionHead('Learning quality', `What the knowledge check did with proposals in the last ${failed(q) ? state.days : q.days} days, and how you judged what reached you.`), quality),
    h('section', { class: 'section', id: 'cost' }, sectionHead('Cost', 'Each review by Ouroboros is a model call with a budget; in-session reviews use your plan.'), ...costSection),
    h('section', { class: 'section' }, sectionHead('Context budgets', 'What Ouroboros keeps in every session’s context, against its limits.'), budgets),
    h('section', { class: 'section' }, sectionHead('Problems'), problems),
  ];
}

// ---------- shell ----------
const renderers = { inbox: renderInbox, overview: renderOverview, learned: renderLearned, knowledge: renderKnowledge, activity: renderActivity, system: renderSystem };
const USES_RANGE = new Set(['overview', 'system']);

function inboxTotal() {
  return state.counts?.total || 0;
}

async function refreshCounts() {
  const [counts, projects] = await settle([api('counts'), api('projects')]);
  if (!failed(projects)) state.projects = projects.rows;
  if (failed(counts)) return;
  state.counts = counts;
  state.home = counts.home;
  const n = inboxTotal();
  const badge = document.getElementById('inbox-count');
  badge.hidden = !n;
  badge.textContent = fmt.int(n);
  badge.setAttribute('aria-label', `${n} waiting`);
  const o = counts.options;
  const parts = [counts.version ? `v${counts.version}` : null, o ? (o.learning === false ? 'measuring only' : `learning · ${o.autonomy || 'auto'}`) : null].filter(Boolean);
  document.getElementById('status').textContent = parts.join(' · ');
}

/** Open <details> and scroll position, so a re-render does not reset what the user opened. */
function snapshot() {
  return {
    y: window.scrollY,
    details: Object.fromEntries([...view.querySelectorAll('details[data-dk]')].map((d) => [d.dataset.dk, d.open])),
  };
}
function restore(snap) {
  if (!snap) return;
  for (const d of view.querySelectorAll('details[data-dk]')) if (d.dataset.dk in snap.details) d.open = snap.details[d.dataset.dk];
  window.scrollTo(0, snap.y);
}

/** Move focus where the user expects it after a re-render. */
function placeFocus(focus, fk) {
  const byFk = (k) => (k ? view.querySelector(`[data-fk="${CSS.escape(k)}"]`) : null);
  if (focus?.fk && byFk(focus.fk) && !byFk(focus.fk).disabled) { byFk(focus.fk).focus({ preventScroll: true }); return true; }
  for (const key of focus?.entries || []) {
    const el = view.querySelector(`[data-entry="${CSS.escape(key)}"]`);
    if (el) { focusRow(el); return true; }
  }
  if (focus) { view.querySelector('h1')?.focus({ preventScroll: true }); return true; }
  const el = byFk(fk);
  if (el) { el.focus({ preventScroll: true }); return true; }
  return false;
}

let renderSeq = 0;

/**
 * Render the current page. `keepScroll` keeps the scroll position and open sections (after
 * an action or an automatic refresh); `focus` says where focus goes afterwards (the
 * control that was used, else the next entry). Otherwise focus returns to the control that
 * had it, if the new page has it, or to the page.
 */
async function render({ keepScroll = false, focus = null } = {}) {
  hideTip();
  const seq = ++renderSeq;
  const tab = state.tab;
  rangeWrap.hidden = !USES_RANGE.has(tab);
  rangeSelect.value = String(state.days);
  for (const a of document.querySelectorAll('.tabs a')) {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  paintNavLinks();
  const current = document.querySelector('.tabs a[aria-current]');
  if (current && tabsEl.scrollWidth > tabsEl.clientWidth) tabsEl.scrollLeft = current.offsetLeft - tabsEl.offsetLeft - (tabsEl.clientWidth - current.offsetWidth) / 2;
  paintTabFade();
  view.classList.toggle('narrow', tab === 'inbox');
  const activeFk = view.contains(document.activeElement) ? document.activeElement.dataset.fk : null;
  const snap = keepScroll ? snapshot() : null;
  await refreshCounts();
  let nodes;
  try {
    nodes = await renderers[tab]();
  } catch (err) {
    const gone = err instanceof TypeError; // fetch failed: the local server is not running
    nodes = [h('div', { class: 'panel' }, emptyState(gone ? 'The dashboard server stopped' : 'Could not load this page',
      gone ? 'It stops after 4 idle hours or when Ouroboros is updated. Run /ouroboros:dashboard in Claude Code to start it again.' : String(err.message), 'alert'))];
  }
  if (seq !== renderSeq) return false;
  view.replaceChildren(...nodes.filter(Boolean));
  restore(snap);
  return placeFocus(focus, activeFk);
}

/** Apply the URL to the page: a new tab or filter renders; an anchor in the same page scrolls. */
function route() {
  const next = parseHash();
  const prev = state.nav;
  // Until v0.29 the lessons were a list of Knowledge.
  if (next.tab === 'knowledge' && next.sub === 'learned') {
    Object.assign(next, { tab: 'learned', sub: '' });
    history.replaceState(null, '', hashOf('learned', '', next.params));
  }
  if (!renderers[next.tab]) {
    // No page asked for: start where there is something to do.
    const tab = inboxTotal() ? 'inbox' : 'overview';
    state.nav = { tab, sub: '', params: new URLSearchParams() };
    history.replaceState(null, '', `#${tab}`);
  } else {
    // Inbox anchors (#inbox/p-<project>) move within the page.
    const sameQuery = next.params.toString() === prev.params.toString();
    if (next.tab === 'inbox' && prev.tab === 'inbox' && sameQuery && state.tab === 'inbox') {
      state.nav = next;
      if (next.sub) jumpTo(next.sub);
      return;
    }
    state.nav = next;
  }
  state.tab = state.nav.tab;
  if (USES_RANGE.has(state.tab)) state.days = Number(param('days')) || 30;
  const changedTab = prev.tab !== state.tab;
  render().then((focused) => {
    if (state.nav.tab === 'inbox' && state.nav.sub) jumpTo(state.nav.sub);
    else {
      if (!focused || changedTab) view.focus({ preventScroll: true });
      if (changedTab) window.scrollTo(0, 0);
      if (state.tab === 'system' && state.nav.sub) document.getElementById(state.nav.sub)?.scrollIntoView();
    }
  });
}

rangeSelect.addEventListener('change', () => {
  state.days = Number(rangeSelect.value);
  setNav({ set: { days: state.days === 30 ? '' : state.days }, push: false });
  render();
});
window.addEventListener('popstate', route);
window.addEventListener('hashchange', () => { if (location.hash !== hashOf(state.nav.tab, state.nav.sub, state.nav.params)) route(); });

// Narrow screens: the tabs scroll sideways; fade the edge that has more tabs behind it.
function paintTabFade() {
  const more = tabsEl.scrollWidth - tabsEl.clientWidth;
  tabsEl.classList.toggle('fade-start', more > 1 && tabsEl.scrollLeft > 1);
  tabsEl.classList.toggle('fade-end', more > 1 && tabsEl.scrollLeft < more - 1);
}
tabsEl.addEventListener('scroll', paintTabFade, { passive: true });
window.addEventListener('resize', paintTabFade);

// Theme: follows the system unless chosen; the button shows what it switches to.
const themeBtn = document.getElementById('theme');
const isDark = () => (document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
function paintTheme() {
  const dark = isDark();
  themeBtn.replaceChildren(icon(dark ? 'sun' : 'moon'));
  themeBtn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
}
try {
  const saved = localStorage.getItem('ouroboros-theme');
  if (saved) document.documentElement.dataset.theme = saved;
} catch { /* storage unavailable */ }
themeBtn.addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('ouroboros-theme', next); } catch { /* ignore */ }
  paintTheme();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paintTheme);
paintTheme();

state.days = Number(parseHash().params.get('days')) || 30;
refreshCounts().then(route);

// Every minute: the inbox badge; the Overview only when its data changed, keeping the
// scroll position, open tables and focus.
setInterval(async () => {
  if (document.hidden) return;
  if (state.tab !== 'overview') { refreshCounts(); return; }
  const sig = JSON.stringify((await overviewData()).map((x) => (failed(x) ? String(x) : x)));
  if (sig !== state.overviewSig && state.tab === 'overview') render({ keepScroll: true });
  else refreshCounts();
}, 60_000);
