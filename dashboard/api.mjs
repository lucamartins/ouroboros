// Read-only JSON API for the dashboard.
//
// Every list route returns `{ rows, total }` and takes `limit` (default 50), `offset`,
// `q` (a case-insensitive substring of the row's text), `project` (a project id from the
// `projects` route) and, where it applies, `kind`, `outcome`, `days`, `sort` and `dir`.
// Nothing is cut silently: `total` always counts every row that matches.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changesetView, fileDisplayName, getChangeset } from '../scripts/changesets.mjs';
import { getMeta, monthForkSpend, monthSetSpend, monthSpend, monthStart } from '../scripts/db.mjs';
import { actsThroughIndex, mapRunning, setRunning } from '../scripts/maintenance.mjs';
import { loadSettings } from '../scripts/settings.mjs';
import { storedOptions } from '../scripts/config.mjs';
import { listInstructionFiles, listMemories, listPluginSkills, listSkills } from '../scripts/inventory.mjs';
import { claudeDir, dataDir, home, memoryDirFor, normalize, ouroborosDir, projectDirName, projectKey, repoRoot } from '../scripts/paths.mjs';
import { inboxCounts, sessionContext } from '../scripts/hook.mjs';
import { inboxEntries } from '../scripts/inbox.mjs';
import { buildGraph, focusGraph } from '../scripts/graph.mjs';
import { mapRows, placeItems, regionsOf } from '../scripts/map.mjs';
import { findingView, getFinding } from '../scripts/findings.mjs';
import { setState } from '../scripts/set-review.mjs';
import { knowledgeFiles, knowledgeKind, skillDirOf } from '../scripts/knowledge.mjs';
import { lineDiff } from '../scripts/textdiff.mjs';

const DAY = 86_400_000;
const MEMORY_INDEX_LINE_LIMIT = 200; // Claude Code loads the first 200 lines / 25KB of MEMORY.md
const MEMORY_INDEX_BYTE_LIMIT = 25_000;

/** Unused learnings below this confidence are archived after `archiveAfterDaysUnused` (maintenance.mjs). */
const KEEP_CONFIDENCE = 0.7;
/** Home: a skill or memory nothing used for this long is listed as not used; rows per list. */
const IDLE_DAYS = 30;
const HOME_ROWS = 8;
const HOME_SKILLS = 12;
const MAX_HUNKS = 6;
const MAX_HUNK_LINES = 12;

/** Page size of list routes when the caller does not ask for one, and the most it may ask. */
export const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
/** Inbox entries shown per group before "Load more"; inventory rows per group likewise. */
export const INBOX_GROUP_SIZE = 20;
const INVENTORY_GROUP_SIZE = 20;
/** The filesystem inventory is scanned at most this often (pagination and sorting reuse it). */
const INVENTORY_TTL_MS = 5000;

function bodyOf(text) {
  return String(text || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

/** What one write changed in one file, for display: hunks, or the new file's text. */
function writeView(w) {
  const name = path.basename(w.file);
  const isLink = [w.before, w.after].some((x) => x && String(x).startsWith('@link:'));
  if (isLink) return null;
  if (name === 'MEMORY.md' && w.op !== 'consolidate') return null; // index lines mirror the memory itself
  if (normalize(w.file).includes('/.ouroboros/archive/')) return null;
  if (w.before === null) return { file: w.file, created: true, text: bodyOf(w.after).slice(0, 1500) };
  if (w.after === null) return { file: w.file, removed: true };
  const hunks = lineDiff(w.before, w.after).slice(0, MAX_HUNKS).map((h) => ({
    before: h.before.slice(0, MAX_HUNK_LINES), after: h.after.slice(0, MAX_HUNK_LINES),
    more: Math.max(0, h.before.length - MAX_HUNK_LINES) + Math.max(0, h.after.length - MAX_HUNK_LINES),
  }));
  return { file: w.file, hunks };
}

/** A readable title for a write recorded before writes carried one: its first added line. */
function fallbackTitle(files, learning) {
  for (const f of files) {
    const line = (f.hunks || []).flatMap((h) => h.after).find((l) => l.replace(/[-*#|>\s]/g, '').length > 8)
      || (f.text || '').split(/\r?\n/).find((l) => l.replace(/[-*#|>\s]/g, '').length > 8);
    if (line) {
      const text = line.replace(/^[\s>*#|-]+/, '').replace(/\s*<!--.*?-->\s*$/, '').replace(/`/g, '').replace(/\*\*/g, '');
      // The first sentence, or a cut at a word boundary.
      // A sentence ends before a capital letter (so "e.g. in" does not end it).
      const sentence = /^(.{20,170}?[.!?])(?=\s+[A-Z]|\s*$)/.exec(text)?.[1];
      if (sentence) return sentence;
      return text.length > 160 ? `${text.slice(0, 160).replace(/\s+\S*$/, '')}…` : text;
    }
  }
  return learning?.title || (files[0] ? path.basename(files[0].file) : 'change');
}

/**
 * The plugin options (`config.storedOptions`: the settings when edited since the last
 * session start, else the snapshot) plus what the SessionStart hook recorded beside them
 * (`autoMemory`). Until v0.25.2 only the snapshot was read: a budget raised in `/plugin`
 * showed the old value until the next session started.
 */
function readOptions() {
  let snap = null;
  try { snap = JSON.parse(fs.readFileSync(path.join(dataDir(), 'options.json'), 'utf8')); } catch { /* none yet */ }
  const current = storedOptions();
  return snap || current ? { ...snap, ...current } : null;
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * What the SessionStart hook recorded about Claude Code's auto memory (`options.json`), as the
 * warning System shows when it is off: `{ on, reason, project, project_name, text }`, `text`
 * only when off. Null while no session has reported it.
 */
function autoMemoryNotice(am, idx) {
  if (!am || typeof am.on !== 'boolean') return null;
  const project_name = am.project ? idx.byId.get(idx.idOf(am.project))?.name || null : null;
  const reason = String(am.reason || 'no reason reported').replace(/[.\s]+$/, '');
  return {
    on: am.on, reason: am.reason || null, project: am.project || null, project_name,
    text: am.on ? null : `Claude Code's auto memory is off${project_name ? ` for ${project_name}` : ''} (${reason}). The project memories Ouroboros saves there are not loaded by Claude Code; Ouroboros adds its own index of them to the session context instead.`,
  };
}

/** Characters Ouroboros adds to every session's context (the learning protocol). */
function overheadChars() {
  try { return sessionContext().length; } catch { return null; }
}

function knownCwds(db) {
  return db.prepare('SELECT cwd, MAX(started_at) last FROM sessions WHERE cwd IS NOT NULL GROUP BY cwd ORDER BY last DESC').all().map((r) => r.cwd);
}

/** Local midnight `back` calendar days ago. Calendar arithmetic, not 24-hour steps: a day is 23 or 25 hours long twice a year. */
function dayStart(back) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);
  return d.getTime();
}

function rangeStart(params, fallback = 30) {
  const days = Math.min(Math.max(Number(params.get('days')) || fallback, 1), 365);
  return { days, since: dayStart(days - 1) };
}

/**
 * One bucket per local calendar day from `since` to today. Each day is built from calendar
 * fields (noon of the day, which every zone has) and compared by day key, never by time of
 * day: where the clock skips local midnight (Santiago, Havana) a 00:00 step lands on 01:00
 * and would drop today's bucket for the first hour.
 */
function emptySeries(since, make) {
  const m = new Map();
  const s = new Date(since);
  const today = dayKey(Date.now());
  for (let n = 0; n < 800; n++) {
    const key = dayKey(new Date(s.getFullYear(), s.getMonth(), s.getDate() + n, 12).getTime());
    if (key > today) break;
    m.set(key, { day: key, ...make() });
  }
  return m;
}

/** Corrections-per-100-turns comparisons need this many reviewed turns on each side (§9.2). */
export const MIN_SAMPLE_TURNS = 200;

/** A signed figure with one decimal; what rounds to zero has no sign (never "−0.0"). */
const per100 = (x) => {
  const t = Math.abs(x).toFixed(1);
  return `${Number(t) === 0 ? '' : x > 0 ? '+' : '−'}${t}`;
};

/** The 95% Wilson score interval of a proportion `k / n`: it does not collapse at 0 or n successes. */
function wilson(k, n) {
  const z = 1.96;
  const p = k / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return { p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/**
 * Compare two arms (`{ turns, corrections }`): the difference b − a in corrections per 100
 * turns with its 95% interval, and a verdict that is "lower" or "higher" only when the whole
 * interval lies on one side of zero. The interval is Newcombe's: each arm's Wilson score
 * interval, combined (so 0 corrections on both sides still gives a width, not "0.0 to 0.0").
 * It treats every turn as independent; corrections cluster by session, so the real one is
 * wider: it is approximate.
 */
export function compareArms(a, b) {
  const short = [];
  if (a.turns < MIN_SAMPLE_TURNS) short.push('a');
  if (b.turns < MIN_SAMPLE_TURNS) short.push('b');
  if (short.length) return { state: 'short', short, min: MIN_SAMPLE_TURNS };
  const w1 = wilson(a.corrections, a.turns);
  const w2 = wilson(b.corrections, b.turns);
  const d = w2.p - w1.p;
  const diff = d * 100;
  const low = (d - Math.sqrt((w2.p - w2.low) ** 2 + (w1.high - w1.p) ** 2)) * 100;
  const high = (d + Math.sqrt((w2.high - w2.p) ** 2 + (w1.p - w1.low) ** 2)) * 100;
  return { state: high < 0 ? 'lower' : low > 0 ? 'higher' : 'unclear', diff, low, high, min: MIN_SAMPLE_TURNS };
}

/** The sentence the Overview shows for the before/after comparison; the page only draws it. */
function beforeAfterVerdict(enabledAt, before, after) {
  const n = (x) => x.toLocaleString('en-US');
  const none = (state, text) => ({ state, text });
  if (!enabledAt) return none('baseline', 'Nothing has been learned yet, so this is the baseline: how often you corrected Claude before learning.');
  if (!after.turns) return none('waiting', 'Learning is on, but no session after it has been reviewed yet.');
  if (!before.turns) {
    return none('no-baseline', 'There is no baseline: no session was reviewed before learning turned on, so there is nothing to compare with. Measure past sessions with /ouroboros:backfill measure, or list a project in controlProjects to get a control group.');
  }
  const c = compareArms(before, after);
  const range = (r) => `${per100(r.low)} to ${per100(r.high)}`;
  if (c.state === 'short') {
    const parts = [];
    if (c.short.includes('a')) parts.push(`the baseline has ${n(before.turns)} reviewed turns`);
    if (c.short.includes('b')) parts.push(`${n(after.turns)} turns were reviewed since learning turned on`);
    return { ...c, text: `Too early to tell: ${parts.join(' and ')}; each side needs at least ${n(MIN_SAMPLE_TURNS)}.` };
  }
  const text = c.state === 'lower' ? `You correct Claude ${Math.abs(c.diff).toFixed(1)} fewer times per 100 turns than before learning turned on (95% interval ${range(c)}).`
    : c.state === 'higher' ? `You correct Claude ${c.diff.toFixed(1)} more times per 100 turns than before learning turned on (95% interval ${range(c)}). Check the saved rules you had to repeat: those are the corrections learning should have prevented.`
      : `No difference can be told yet: ${per100(c.diff)} per 100 turns, 95% interval ${range(c)}, which includes zero. More sessions narrow it.`;
  return { ...c, text };
}

/**
 * The sentence for the main figure: how often the user had to repeat a saved rule, in this
 * period against the one before it. There is no "before learning" to compare with: then
 * nothing was saved.
 */
/** Two periods are compared when the smaller average of saved rules is at least this share of the larger. */
const MIN_RULES_RATIO = 0.67;

function repeatedVerdict(now, previous, unchecked) {
  const n = (x) => x.toLocaleString('en-US');
  const rest = unchecked ? ` ${n(unchecked)} measured ${unchecked === 1 ? 'session was' : 'sessions were'} not checked yet: /ouroboros:backfill repeats.` : '';
  if (!now.turns) return { state: 'waiting', text: `No session of this period has been checked yet.${rest}` };
  // More rules, more to repeat: the two periods say something about learning only when
  // about as many rules were saved in both (v0.28 compared a month with 38 rules to one with none).
  if (previous.turns && (previous.rules < MIN_RULES_RATIO * now.rules || now.rules < MIN_RULES_RATIO * previous.rules)) {
    return { state: 'waiting', text: `Not compared with the period before: a session began with ${n(Math.round(previous.rules))} saved rules on average then and ${n(Math.round(now.rules))} now, and more rules leave more to repeat.${rest}` };
  }
  const c = compareArms({ turns: previous.turns, corrections: previous.count }, { turns: now.turns, corrections: now.count });
  if (c.state === 'short') return { ...c, text: `Too few checked turns to compare with the period before: ${n(now.turns)} now, ${n(previous.turns)} then; each side needs at least ${n(MIN_SAMPLE_TURNS)}.${rest}` };
  const range = `95% interval ${per100(c.low)} to ${per100(c.high)}`;
  const text = c.state === 'lower' ? `You repeat saved rules ${Math.abs(c.diff).toFixed(1)} fewer times per 100 turns than in the period before (${range}).`
    : c.state === 'higher' ? `You repeat saved rules ${c.diff.toFixed(1)} more times per 100 turns than in the period before (${range}): what is saved is not being used.`
      : `No difference from the period before can be told yet: ${per100(c.diff)} per 100 turns, ${range}, which includes zero.`;
  return { ...c, text: text + rest };
}

/** The same, learning projects against control projects over the same days. */
function controlVerdict(concurrent) {
  if (!concurrent) return null;
  const { learning, control } = concurrent;
  const n = (x) => x.toLocaleString('en-US');
  const c = compareArms(control, learning);
  if (c.state === 'short') {
    const parts = [];
    if (c.short.includes('a')) parts.push(`control projects have ${n(control.turns)} reviewed turns`);
    if (c.short.includes('b')) parts.push(`learning projects have ${n(learning.turns)}`);
    return { ...c, text: `Too few turns to compare with the control group: ${parts.join(' and ')}; each side needs at least ${n(MIN_SAMPLE_TURNS)}.` };
  }
  const range = `${per100(c.low)} to ${per100(c.high)}`;
  const text = c.state === 'lower' ? `Learning projects have ${Math.abs(c.diff).toFixed(1)} fewer corrections per 100 turns than control projects over the same days (95% interval ${range}).`
    : c.state === 'higher' ? `Learning projects have ${c.diff.toFixed(1)} more corrections per 100 turns than control projects over the same days (95% interval ${range}).`
      : `No difference from the control group can be told yet: ${per100(c.diff)} per 100 turns, 95% interval ${range}, which includes zero.`;
  return { ...c, text };
}

/** A path as the user reads it: the home directory as `~`, forward slashes. */
export function tilde(file) {
  if (!file) return '';
  const f = String(file).replace(/\\/g, '/');
  const h = home.replace(/\\/g, '/');
  return f.toLowerCase() === h.toLowerCase() ? '~' : f.toLowerCase().startsWith(`${h.toLowerCase()}/`) ? `~${f.slice(h.length)}` : f;
}

// ---------- list parameters ----------

function toParams(params) {
  return params instanceof URLSearchParams ? params : new URLSearchParams(params || {});
}

function paging(params) {
  return {
    limit: Math.min(Math.max(Math.trunc(Number(params.get('limit'))) || DEFAULT_LIMIT, 1), MAX_LIMIT),
    offset: Math.max(Math.trunc(Number(params.get('offset'))) || 0, 0),
    q: String(params.get('q') || '').trim().slice(0, 200),
    project: params.get('project') || null,
  };
}

/** Sort direction: `dir=asc|desc`, else the route's default. */
function dirOf(params, fallback = 'desc') {
  const d = params.get('dir');
  return (d === 'asc' || d === 'desc' ? d : fallback).toUpperCase();
}

/** `days=N` keeps the last N days (1–3650); absent or `all`, no limit. */
function sinceOf(params) {
  const days = Number(params.get('days'));
  if (!days || days < 1) return null;
  const start = new Date(Date.now() - (Math.min(days, 3650) - 1) * DAY);
  start.setHours(0, 0, 0, 0);
  return start.getTime();
}

const likeArg = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const LIKE = "LIKE ? ESCAPE '\\'";
const contains = (q, ...xs) => !q || xs.some((x) => String(x ?? '').toLowerCase().includes(q.toLowerCase()));

/** COUNT and one page of a query built from WHERE fragments. */
function listOf(db, { select, from, where = [], args = [], order, limit, offset }) {
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) n ${from} ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT ${select} ${from} ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset);
  return { rows, total };
}

const GROUP_LABEL = { 'new:memory': 'New memories', 'new:skill': 'New skills', 'new:preference': 'New preferences', findings: 'Found comparing the files', fixes: 'Suggested fixes' };

export function createApi(db) {
  // ---------- projects ----------
  // A project is a repository (its main checkout, so worktrees and subfolders count as one)
  // or, outside git, the session's folder. Claude Code keys sessions by folder, so one
  // project gathers every key that resolves to it.
  const repoOf = new Map();
  const repoOfDir = (dir) => {
    if (!repoOf.has(dir)) repoOf.set(dir, repoRoot(dir));
    return repoOf.get(dir);
  };
  let projectCache = null;

  function projects() {
    const sig = db.prepare(`SELECT (SELECT COUNT(*) FROM sessions) || ':' || (SELECT COALESCE(MAX(id), 0) FROM candidates) || ':'
      || (SELECT COALESCE(MAX(id), 0) FROM changesets) || ':' || (SELECT COALESCE(MAX(id), 0) FROM writes) s`).get().s;
    if (projectCache?.sig === sig) return projectCache;
    const list = new Map();
    const byKey = new Map();
    const register = (dir, { key = null, repo = false, sessions = 0, last = 0 } = {}) => {
      const id = dir ? projectKey(dir) : key;
      let p = list.get(id);
      if (!p) { p = { id, dir: dir || null, repo, sessions: 0, last: 0 }; list.set(id, p); }
      if (key) byKey.set(key, id);
      byKey.set(id, id);
      // A long path's memory folder is named differently from its key (`projectDirName`).
      if (dir) byKey.set(projectDirName(dir), id);
      p.sessions += sessions;
      p.last = Math.max(p.last, last || 0);
      return id;
    };
    const fromCwd = (cwd, opts) => {
      const root = cwd ? repoOfDir(cwd) : null;
      return register(root || cwd, { ...opts, repo: !!root });
    };
    for (const r of db.prepare('SELECT project, cwd, COUNT(*) n, MAX(started_at) last FROM sessions WHERE project IS NOT NULL GROUP BY project, cwd').all()) {
      fromCwd(r.cwd, { key: r.project, sessions: r.n, last: r.last });
    }
    for (const r of db.prepare('SELECT DISTINCT project, cwd FROM candidates WHERE project IS NOT NULL UNION SELECT DISTINCT project, cwd FROM changesets WHERE project IS NOT NULL').all()) {
      if (!byKey.has(r.project)) fromCwd(r.cwd, { key: r.project });
    }
    // Memory directories each session folder resolves to (`autoMemoryDirectory` can put one
    // anywhere); a directory shared by several projects belongs to the most recent one.
    const memoryDirs = new Map();
    for (const r of db.prepare('SELECT cwd, MAX(started_at) last FROM sessions WHERE cwd IS NOT NULL GROUP BY cwd ORDER BY last DESC').all()) {
      const dir = normalize(memoryDirFor({ cwd: r.cwd }));
      if (!memoryDirs.has(dir)) memoryDirs.set(dir, r.cwd);
    }
    const personal = [normalize(claudeDir()), normalize(ouroborosDir())];
    const fileProject = (file) => {
      if (!file) return null;
      const f = String(file).replace(/\\/g, '/');
      const ownerCwd = memoryDirs.get(normalize(path.dirname(String(file))));
      if (ownerCwd) return fromCwd(ownerCwd);
      const mem = /\/projects\/([^/]+)\/memory\/[^/]+$/.exec(f);
      if (mem && normalize(f).startsWith(`${personal[0]}/`)) return byKey.get(mem[1]) || register(null, { key: mem[1] });
      if (personal.some((p) => normalize(f).startsWith(`${p}/`))) return null;
      const root = repoOfDir(path.dirname(file));
      return root ? register(root, { repo: true }) : null;
    };
    for (const r of db.prepare('SELECT DISTINCT file FROM writes').all()) fileProject(r.file);

    // Display names: the repository's folder, `~` for the home folder, else the folder
    // name; names that collide fall back to the path. A copy that is gone or lives in the
    // temporary folder does not take the short name away from the real one.
    const name = (p) => {
      if (!p.dir) return String(p.id).split('-').filter(Boolean).pop() || p.id;
      if (normalize(p.dir) === normalize(home)) return '~';
      return path.basename(p.dir) || p.dir;
    };
    const named = [...list.values()].map((p) => ({ ...p, name: name(p), path: p.dir ? tilde(p.dir) : null }));
    const same = new Map();
    for (const p of named) same.set(p.name, [...(same.get(p.name) || []), p]);
    const temp = normalize(os.tmpdir());
    const passing = (p) => !p.dir || normalize(p.dir).startsWith(`${temp}/`) || !fs.existsSync(p.dir);
    for (const list of same.values()) {
      if (list.length < 2) continue;
      const lasting = list.filter((p) => !passing(p));
      for (const p of list) if (!(lasting.length === 1 && lasting[0] === p)) p.name = p.path || p.id;
    }
    const byId = new Map(named.map((p) => [p.id, p]));
    projectCache = {
      sig, byId, byKey, fileProject,
      idOf: (key) => (key ? byKey.get(key) || key : null),
      nameOf: (key, cwd) => byId.get(byKey.get(key) || key)?.name || (cwd ? path.basename(cwd) : key ? String(key).split('-').filter(Boolean).pop() : null),
      /** Project keys of one project id, for `project IN (...)`. */
      keysOf: (id) => [id, ...[...byKey].filter(([, v]) => v === id).map(([k]) => k)].filter((v, i, a) => a.indexOf(v) === i),
    };
    return projectCache;
  }

  /** Adds `project_id` and `project_name` to rows that carry a session project key. */
  function annotate(rows, keyField = 'project') {
    const idx = projects();
    return rows.map((r) => ({ ...r, project_id: idx.idOf(r[keyField]), project_name: idx.nameOf(r[keyField], r.cwd) }));
  }

  function whereProject(column, id, where, args) {
    if (!id) return;
    const keys = projects().keysOf(id);
    where.push(`${column} IN (${keys.map(() => '?').join(',')})`);
    args.push(...keys);
  }

  function whereSince(column, params, where, args) {
    const since = sinceOf(params);
    if (since === null) return;
    where.push(`${column} >= ?`);
    args.push(since);
  }

  function whereText(columns, q, where, args) {
    if (!q) return;
    where.push(`(${columns.map((c) => `${c} ${LIKE}`).join(' OR ')})`);
    args.push(...columns.map(() => likeArg(q)));
  }

  // ---------- learned items in use ----------

  /**
   * Sessions that used a learned item: sessions that started on or after `since` (the same set
   * the page divides by), not control sessions, with at least one event that is that learned
   * item. A skill use is the item when the name matches and the session is in the item's
   * scope: a personal skill reaches every session, a project skill only sessions of its
   * project (so another project's own `deploy` is not the learned `deploy`). A memory read is
   * the item when the path is its path. Returns `[{ id, t }]`, `t` being the session's start.
   */
  function hitSessions(since, { improved = false } = {}) {
    const idx = projects();
    // `improved`: also the skills and memories Ouroboros did not create but wrote to, and
    // only what was used after it wrote (a session cannot use a lesson not saved yet).
    const learned = db.prepare(`
      SELECT l.kind, l.scope, l.project, l.name, l.path, COALESCE((SELECT MIN(w.ts) FROM writes w WHERE w.learning_id = l.id AND w.reverted_at IS NULL AND w.op IN ('create', 'patch')), l.created_at, 0) written
      FROM learnings l WHERE l.status = 'active' AND l.kind IN ('skill', 'memory') ${improved ? '' : "AND l.origin_session IS NOT 'native'"}`).all()
      .map((l) => {
        // A lesson in a skill's support file is used when the skill is.
        const dir = improved && l.kind === 'skill' ? skillDirOf(l.path) : null;
        return dir ? { ...l, name: path.basename(dir), path: path.join(dir, 'SKILL.md') } : l;
      });
    if (!learned.length) return [];
    const lower = (x) => normalize(x).toLowerCase();
    const skills = new Map();
    const memories = new Map();
    for (const l of learned) {
      if (l.kind === 'memory') { memories.set(lower(l.path), l.written); continue; }
      const personal = l.scope === 'global' || lower(l.path).startsWith(`${lower(claudeDir())}/skills/`);
      const root = /^(.*)\/\.claude\/skills\/[^/]+\/skill\.md$/.exec(lower(l.path))?.[1] || null;
      const where = personal ? { any: true } : { pid: idx.fileProject(l.path) || (l.project ? idx.idOf(l.project) : null), root };
      const key = String(l.name).toLowerCase();
      if (!skills.has(key)) skills.set(key, []);
      skills.get(key).push({ ...where, written: l.written });
    }
    const inScope = (w, ses) => w.any
      || (w.pid ? idx.idOf(ses.project) === w.pid : !!w.root && (lower(ses.cwd) === w.root || lower(ses.cwd).startsWith(`${w.root}/`)));
    const hit = new Map();
    const rows = db.prepare(`
      SELECT e.session_id id, e.kind, e.target, s.project, s.cwd, s.started_at t, MAX(e.ts) at FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE e.kind IN ('skill_used', 'memory_read') AND e.target IS NOT NULL AND s.started_at >= ? AND s.control IS NOT 1
      GROUP BY e.session_id, e.kind, e.target`).all(since);
    const inTime = (written, at) => written !== undefined && (!improved || at > written);
    for (const r of rows) {
      if (hit.has(r.id)) continue;
      const used = r.kind === 'memory_read'
        ? inTime(memories.get(lower(r.target)), r.at)
        : (skills.get(String(r.target).toLowerCase()) || []).some((w) => inTime(w.written, r.at) && inScope(w, r));
      if (used) hit.set(r.id, r.t);
    }
    return [...hit].map(([id, t]) => ({ id, t }));
  }

  // ---------- learned (ledger batches) ----------

  /** Every batch, light (no file contents), with its project and the text the filter searches. */
  /** Where a lesson was written, as the user calls it: the skill, "memory", the file. */
  function homeOf(file) {
    const kind = knowledgeKind(file);
    if (kind === 'memory') return 'memory';
    const dir = kind === 'skill' ? skillDirOf(file) : null;
    return dir ? path.basename(dir) : kind === 'skill' ? fileDisplayName(file).split('/')[0] : path.basename(file);
  }

  /**
   * What was learned since `since`, newest first: one entry per lesson. A lesson written to
   * three files is three ledger batches and one lesson: same session, same title.
   */
  function lessonsSince(since) {
    const byKey = new Map();
    for (const b of learnedIndex()) {
      if (b.ts < since || b.reverted_at || b.op === 'consolidate') continue;
      const key = `${b.session_id || b.batch}|${b.title || b.batch}`;
      const places = [...new Set(b.files.filter((f) => path.basename(f) !== 'MEMORY.md').map(homeOf))];
      const known = byKey.get(key);
      if (known) {
        known.places = [...new Set([...known.places, ...places])];
        known.ts = Math.min(known.ts, b.ts);
      } else byKey.set(key, { batch: b.batch, ts: b.ts, op: b.op, actor: b.actor, session_id: b.session_id, title: b.title || b.text[1] || '(untitled)', why: b.why, places, project_name: b.project ? projects().nameOf(b.project) : null });
    }
    return [...byKey.values()].sort((a, b) => b.ts - a.ts);
  }

  function learnedIndex() {
    const idx = projects();
    const sessions = new Map(db.prepare('SELECT id, project, cwd, started_at FROM sessions').all().map((s) => [s.id, s]));
    const titles = new Map(db.prepare('SELECT id, title FROM learnings').all().map((l) => [l.id, l.title]));
    return db.prepare(`
      SELECT w.batch, MIN(w.id) first_id, MIN(w.ts) ts, MAX(w.op) op, MAX(w.actor) actor, MAX(w.session_id) session_id,
             MAX(w.reverted_at) reverted_at, MAX(w.title) title, MAX(w.why) why, MAX(w.learning_id) learning_id,
             GROUP_CONCAT(w.file, char(10)) files
      FROM writes w WHERE w.op IN ('create', 'patch', 'consolidate')
      GROUP BY w.batch ORDER BY first_id DESC`).all().map((b) => {
      const files = String(b.files || '').split('\n').filter(Boolean);
      const s = b.session_id ? sessions.get(b.session_id) : null;
      const project = files.map(idx.fileProject).find(Boolean) || (s ? idx.idOf(s.project) : null);
      return { ...b, files, session: s, project, text: [b.title, titles.get(b.learning_id), b.why, ...files.map(tilde)] };
    });
  }

  /**
   * What each kind of review cost and taught. The ledger says "background" for the copy of
   * a running session and for the review after it, so a lesson goes to the latest of those
   * reviews that had started when it was written.
   */
  function reviewYield(since, lessons) {
    const ran = db.prepare("SELECT session_id, mode, ts FROM reviews WHERE mode IN ('fork', 'background') AND status = 'ok' ORDER BY ts").all();
    const pathOf = (l) => {
      if (l.actor === 'inloop') return 'inloop';
      if (l.actor === 'requested') return 'requested';
      if (l.actor === 'manual') return 'approved';
      return ran.filter((r) => r.session_id === l.session_id && r.ts <= l.ts + 1000).pop()?.mode || 'background';
    };
    const count = {};
    for (const l of lessons) count[pathOf(l)] = (count[pathOf(l)] || 0) + 1;
    const spent = new Map(db.prepare(`SELECT mode, SUM(status = 'ok') n, SUM(status = 'ok' AND learned + patched > 0) saved, COALESCE(SUM(cost_usd), 0) usd
      FROM reviews WHERE ts >= ? AND trigger IS NOT 'triage-summary' GROUP BY mode`).all(since).map((r) => [r.mode, r]));
    const rows = [['fork', true], ['inloop', true], ['background', true], ['requested', false], ['approved', false]].map(([id, isReview]) => ({
      id, reviews: isReview ? spent.get(id)?.n || 0 : null, lessons: count[id] || 0, usd: isReview ? spent.get(id)?.usd || 0 : null,
    })).filter((r) => r.reviews || r.lessons);
    const usd = [...spent.values()].reduce((n, r) => n + r.usd, 0);
    return { rows, reviews: rows.reduce((n, r) => n + (r.reviews || 0), 0), usd, otherUsd: usd - rows.reduce((n, r) => n + (r.usd || 0), 0), perLesson: lessons.length ? usd / lessons.length : null };
  }

  function learnedRow(b) {
    const idx = projects();
    const settings = loadSettings();
    const days = settings.archiveAfterDaysUnused || 60;
    const l = b.learning_id ? db.prepare('SELECT * FROM learnings WHERE id = ?').get(b.learning_id) : null;
    const files = db.prepare('SELECT * FROM writes WHERE batch = ? ORDER BY id').all(b.batch).map(writeView).filter(Boolean);
    const s = b.session;
    const own = l && l.origin_session !== 'native';
    // Only what Ouroboros created can be archived automatically: say when, or that it is kept.
    let lifecycle = null;
    if (l && own && l.status === 'active' && ['memory', 'skill'].includes(l.kind) && b.op === 'create') {
      if (l.pinned) lifecycle = { state: 'kept' };
      else if (actsThroughIndex(l)) lifecycle = { state: 'index' };
      else if ((l.confidence ?? 0.5) >= KEEP_CONFIDENCE) lifecycle = { state: 'confident' };
      else lifecycle = { state: 'decays', at: Math.max(l.created_at || 0, l.last_used_at || 0) + days * DAY };
    }
    return {
      batch: b.batch, ts: b.ts, op: b.op, actor: b.actor, undone: !!b.reverted_at,
      // Batches recorded as "SKILL.md: 2 updates" are named by their skill (or "<skill>/<file>").
      title: (b.title && files[0] && b.title.startsWith(`${path.basename(files[0].file)}:`)
        ? `${fileDisplayName(files[0].file)}${b.title.slice(path.basename(files[0].file).length)}` : b.title)
        || (b.op === 'create' && l ? l.title : fallbackTitle(files, l)),
      why: b.why, files,
      project_id: b.project, project_name: b.project ? idx.byId.get(b.project)?.name || null : null,
      session: s ? { id: s.id, started_at: s.started_at, project: s.project, cwd: s.cwd } : null,
      changeset: db.prepare('SELECT id FROM changesets WHERE batch = ?').get(b.batch)?.id || null,
      learning: l ? {
        id: l.id, kind: l.kind, memory_type: l.memory_type, block: l.block, name: l.name, path: l.path, status: l.status,
        own, pinned: !!l.pinned, uses: l.uses, last_used_at: l.last_used_at,
      } : null,
      canArchive: !!(l && own && l.status === 'active' && b.op === 'create' && !b.reverted_at),
      lifecycle,
      misses: l?.misses || 0,
    };
  }

  // ---------- inventory (files on disk) ----------
  let inventoryCache = null;

  function inventoryData() {
    if (inventoryCache && Date.now() - inventoryCache.at < INVENTORY_TTL_MS) return inventoryCache.data;
    const idx = projects();
    const cwds = knownCwds(db);
    const reads = new Map();
    for (const r of db.prepare("SELECT target, COUNT(*) n, MAX(ts) last FROM events WHERE kind = 'memory_read' GROUP BY target").all()) {
      reads.set(normalize(r.target), r);
    }
    // Skill uses per (name, project of the session that used it): a use belongs to the skill it
    // is, not to every skill of that name: a personal skill takes the uses by name from any
    // project, a project skill only those of sessions of its own project.
    const useRows = db.prepare(`SELECT e.target, s.project, COUNT(*) n, MAX(e.ts) last FROM events e LEFT JOIN sessions s ON s.id = e.session_id
      WHERE e.kind = 'skill_used' AND e.target IS NOT NULL GROUP BY e.target, s.project`).all()
      .map((r) => ({ ...r, name: String(r.target).toLowerCase(), pid: idx.idOf(r.project) }));
    const usesOf = (s, group) => {
      const name = s.name.toLowerCase();
      const names = group === 'plugin' ? new Set([name, name.split(':').pop()]) : new Set([name]);
      const mine = useRows.filter((r) => names.has(r.name) && (group !== 'project' || (r.pid && r.pid === (idx.fileProject(s.file) || idx.idOf(s.project)))));
      return { n: mine.reduce((n, r) => n + r.n, 0), last: Math.max(0, ...mine.map((r) => r.last)) || null };
    };
    const project = (key) => ({ project_id: idx.idOf(key), project_name: key ? idx.nameOf(key) : null });
    const skills = [...listSkills(cwds), ...listPluginSkills()].map((s) => {
      const group = s.scope === 'personal' ? 'personal' : s.scope === 'plugin' ? 'plugin' : 'project';
      const u = usesOf(s, group);
      return { ...s, ...project(s.project), path: tilde(s.file), group, uses: u.n, lastUsed: u.last };
    });
    const memories = listMemories(null, cwds).filter((m) => !m.index).map((m) => {
      const r = reads.get(normalize(m.file));
      const p = project(m.project);
      return { ...m, ...p, path: tilde(m.file), group: `project:${p.project_id}`, groupLabel: p.project_name, reads: r?.n || 0, lastRead: r?.last || null };
    });
    const instructions = listInstructionFiles(cwds).map((f) => ({
      ...f, ...project(f.project), name: tilde(f.file), path: tilde(f.file), group: f.scope === 'global' ? 'personal' : 'project',
    }));
    // The same file can be reached from two folders of one project.
    const unique = (rows) => [...new Map(rows.map((r) => [normalize(r.file), r])).values()];
    const data = { skills: unique(skills), memories: unique(memories), instructions: unique(instructions) };
    inventoryCache = { at: Date.now(), data };
    return data;
  }

  const INVENTORY_GROUPS = {
    skills: [['personal', 'Personal'], ['project', 'Project'], ['plugin', 'Plugins']],
    instructions: [['personal', 'Personal'], ['project', 'Project']],
  };
  const INVENTORY_SORT = {
    name: (r) => String(r.name).toLowerCase(),
    uses: (r) => r.uses ?? 0,
    last: (r) => r.lastUsed ?? r.lastRead ?? 0,
    reads: (r) => r.reads ?? 0,
    updated: (r) => r.mtime ?? 0,
    lines: (r) => r.lines ?? 0,
  };

  function inventoryRows(kind, params) {
    const p = paging(params);
    const rows = (inventoryData()[kind] || []).filter((r) =>
      (!p.project || r.project_id === p.project) && contains(p.q, r.name, r.description, r.path, r.project_name, r.type));
    const sort = INVENTORY_SORT[params.get('sort')] ? params.get('sort') : 'name';
    const dir = dirOf(params, sort === 'name' ? 'asc' : 'desc') === 'ASC' ? 1 : -1;
    const key = INVENTORY_SORT[sort];
    return [...rows].sort((a, b) => {
      const x = key(a);
      const y = key(b);
      return (x < y ? -1 : x > y ? 1 : 0) * dir || String(a.name).localeCompare(String(b.name));
    });
  }

  // ---------- graph ----------
  const graphCache = new Map();

  /**
   * Every knowledge file of the known projects (no sources of truth), every memory and the
   * plugin skills, with the inventory's project and usage, as one graph (scripts/graph.mjs),
   * and the projects as regions of the map (scripts/map.mjs). Nodes still carry their file.
   */
  function knowledge(plugins = 'used') {
    const cached = graphCache.get(plugins);
    if (cached && Date.now() - cached.at < INVENTORY_TTL_MS) return cached.data;
    const idx = projects();
    const inv = inventoryData();
    const meta = new Map();
    for (const s of inv.skills) meta.set(normalize(s.file), { name: s.name, scope: s.scope, project_id: s.project_id, project_name: s.project_name, uses: s.uses, lastUsed: s.lastUsed, description: s.description });
    for (const m of inv.memories) meta.set(normalize(m.file), { name: m.name, scope: 'project', project_id: m.project_id, project_name: m.project_name, uses: m.reads, lastUsed: m.lastRead, memoryType: m.type });
    for (const f of inv.instructions) meta.set(normalize(f.file), { label: f.path, scope: f.scope, project_id: f.project_id, project_name: f.project_name });

    const files = new Map();
    const roots = [...new Set(knownCwds(db).map((c) => repoRoot(c) || c))];
    for (const root of roots) for (const f of knowledgeFiles(root)) files.set(normalize(f), f);
    for (const m of inv.memories) files.set(normalize(m.file), m.file);
    for (const s of inv.skills) if (s.scope === 'plugin') files.set(normalize(s.file), s.file);

    const learned = new Set(db.prepare('SELECT DISTINCT file FROM writes WHERE reverted_at IS NULL').all().map((r) => normalize(r.file)));
    const items = [];
    for (const [id, file] of files) {
      let kind = knowledgeKind(file);
      if (kind === 'source') continue;
      if (kind === 'skill' && !/^skill\.md$/i.test(path.basename(file))) kind = 'reference';
      const m = meta.get(id) || {};
      const project_id = 'project_id' in m ? m.project_id : idx.fileProject(file);
      // A repository first seen here (a child repo's rule file) has no display name yet: its folder.
      const project_name = 'project_name' in m ? m.project_name
        : project_id ? idx.byId.get(project_id)?.name || path.basename(repoRoot(path.dirname(file)) || '') || project_id : null;
      const label = m.label || (kind === 'instructions' ? tilde(file) : kind === 'rules' ? `rules/${path.basename(file)}` : undefined);
      items.push({ ...m, file, kind, label, project_id, project_name, learned: learned.has(id) });
    }

    const slash = (p) => (p ? normalize(p).replace(/\/+$/, '') : null);
    const known = new Map([...idx.byId.values()].map((p) => [p.id, { id: p.id, dir: slash(p.dir), name: p.name }]));
    // A CLAUDE.md in a folder that is no repository, and where no session ran, still makes
    // that folder a project; the home folder and those above it are not one.
    for (const it of items) {
      if (it.kind !== 'instructions' || it.scope === 'global' || it.project_id) continue;
      const own = path.dirname(it.file);
      const dir = path.basename(own) === '.claude' ? path.dirname(own) : own;
      if (`${slash(home)}/`.startsWith(`${slash(dir)}/`)) continue;
      it.project_id = projectKey(dir);
      it.project_name = known.get(it.project_id)?.name || path.basename(dir);
      if (!known.has(it.project_id)) known.set(it.project_id, { id: it.project_id, dir: slash(dir), name: it.project_name });
    }
    for (const it of items) if (it.project_id && !known.has(it.project_id)) known.set(it.project_id, { id: it.project_id, dir: null, name: it.project_name });
    const instructed = new Set(items.filter((it) => it.kind === 'instructions' && it.scope !== 'global' && it.project_id).map((it) => it.project_id));
    const regionMap = regionsOf([...known.values()], instructed, slash(home));
    const regionOf = (pid) => (regionMap.has(pid) ? regionMap.get(pid) : pid || null);

    // Usage per session: skills by name (with or without the plugin prefix), memories by file.
    const skillIds = new Map();
    for (const it of items) if (it.kind === 'skill' && it.name) skillIds.set(String(it.name).toLowerCase(), normalize(it.file));
    for (const it of items) if (it.kind === 'skill' && it.name && !skillIds.has(String(it.name).split(':').pop().toLowerCase())) skillIds.set(String(it.name).split(':').pop().toLowerCase(), normalize(it.file));
    const usage = [];
    const usesBy = new Map();
    const sessionRegion = new Map(db.prepare('SELECT id, project FROM sessions').all().map((r) => [r.id, regionOf(idx.idOf(r.project)) || 'home']));
    const counted = new Set();
    for (const e of db.prepare("SELECT DISTINCT session_id, kind, target FROM events WHERE kind IN ('skill_used','memory_read') AND target IS NOT NULL").all()) {
      const t = String(e.target);
      const id = e.kind === 'memory_read' ? normalize(t) : skillIds.get(t.toLowerCase()) || skillIds.get(t.split(':').pop().toLowerCase());
      if (!id || counted.has(`${e.session_id}|${id}`)) continue;
      counted.add(`${e.session_id}|${id}`);
      usage.push({ session: e.session_id, id });
      const region = sessionRegion.get(e.session_id);
      if (region) usesBy.set(id, { ...usesBy.get(id), [region]: (usesBy.get(id)?.[region] || 0) + 1 });
    }
    for (const it of items) it.usesBy = usesBy.get(normalize(it.file));
    const graph = buildGraph(items, { usage, plugins });
    // Regions of the map: every project something here belongs to, with the projects inside it.
    const regions = new Map();
    for (const n of graph.nodes) {
      const region = n.project_id && n.scope !== 'global' ? regionOf(n.project_id) : null;
      if (!region) continue;
      if (!regions.has(region)) regions.set(region, { id: region, dir: idx.byId.get(region)?.dir || known.get(region)?.dir || null, name: known.get(region)?.name || region, inside: new Set() });
      if (n.project_id !== region) regions.get(region).inside.add(n.project_name || n.project_id);
    }
    const sessions = {};
    for (const r of sessionRegion.values()) sessions[r] = (sessions[r] || 0) + 1;
    const data = { ...graph, regions: [...regions.values()].map((r) => ({ ...r, inside: [...r.inside].sort() })), regionOf, sessions };
    graphCache.set(plugins, { at: Date.now(), data });
    return data;
  }

  /** When the files of a region were last compared (set-review.mjs), and what came of it. */
  function setView(region) {
    const { ts, status, found, kept, cost } = setState(db, region);
    return ts || status ? { ts: ts || null, status, found, kept, cost } : null;
  }

  /** The graph with every item in its place on the map, as the page draws it. */
  function graphData(plugins) {
    const { nodes, edges, stats, regions, regionOf } = knowledge(plugins);
    const rows = mapRows(db);
    const nameOf = new Map(regions.map((r) => [r.id, r.name]));
    const places = placeItems({ nodes, edges }, rows, { regionOf, regionName: (r) => nameOf.get(r) || r, regions: new Set(nameOf.keys()) });
    let last = null;
    try { last = JSON.parse(getMeta(db, 'map_result') || 'null'); } catch { /* ignore */ }
    const opts = storedOptions();
    return {
      nodes: nodes.map(({ file, usesBy, ...n }) => ({ ...n, path: tilde(file), place: places.get(n.id) })),
      edges, stats,
      regions: regions.map(({ dir, ...r }) => ({ ...r, compared: setView(r.id) })),
      map: {
        // Of what an update reads: the plugin skills shown only on request are not.
        waiting: knowledge().nodes.filter((n) => !(n.kind === 'reference' && n.parent) && !rows.get(n.id)?.hash).length,
        running: mapRunning(db), last,
        comparing: setRunning(db), compareWeekly: !!opts?.setReview, compareOff: !!opts && !opts.learning,
        off: !!opts && (!opts.learning || !opts.backgroundReview),
      },
    };
  }

  // ---------- inbox ----------

  /** The inbox entries (inbox.mjs decides which and in what order), with project and group. */
  function inboxList({ project = null, group = null } = {}) {
    const idx = projects();
    return inboxEntries(db).map((e) => {
      const pid = idx.idOf(e.project) || '';
      const gkey = e.type === 'suggestion' ? 'fixes' : e.type === 'finding' ? 'findings' : e.file ? `file:${normalize(e.file)}` : `new:${e.kind}`;
      return { ...e, pid, gkey, gid: `${pid}|${gkey}` };
    }).filter((e) => (!project || e.pid === project) && (!group || e.gid === group));
  }

  const approvable = (e) => e.type === 'item' || (e.type === 'change' && !e.stale);
  const rejectable = (e) => e.type === 'item' || e.type === 'change';

  /** Full card data for a page of entries, in their order. */
  function hydrate(entries) {
    const ids = (type) => entries.filter((e) => e.type === type).map((e) => Number(e.key.split(':')[1]));
    const byId = (type, sql) => {
      const list = ids(type);
      if (!list.length) return new Map();
      return new Map(db.prepare(sql.replace('$IDS', list.map(() => '?').join(','))).all(...list).map((r) => [r.id, r]));
    };
    const conflicts = byId('conflict', `
      SELECT c.id, c.title, c.claim, c.summary, c.note, c.evidence, c.target, c.cwd, c.project, s.started_at session_started_at
      FROM candidates c LEFT JOIN sessions s ON s.id = c.session_id WHERE c.id IN ($IDS)`);
    const items = byId('item', `
      SELECT c.id, c.kind, c.scope, c.memory_type, c.title, c.summary, c.evidence, c.confidence, c.ts, c.cwd, c.project, c.payload, c.note, c.triaged_at,
             s.started_at session_started_at
      FROM candidates c LEFT JOIN sessions s ON s.id = c.session_id WHERE c.id IN ($IDS)`);
    const fixes = byId('suggestion', `
      SELECT c.id, c.title, c.summary, c.note, c.cwd, c.project, s.started_at session_started_at
      FROM candidates c LEFT JOIN sessions s ON s.id = c.session_id WHERE c.id IN ($IDS)`);
    const idx = projects();
    return entries.map((e) => {
      const id = Number(e.key.split(':')[1]);
      let row = null;
      if (e.type === 'conflict') row = conflicts.get(id);
      else if (e.type === 'suggestion') row = fixes.get(id);
      else if (e.type === 'change') {
        const cs = getChangeset(db, id);
        row = cs ? { ...changesetView(db, cs), project: cs.project, cwd: cs.cwd } : null;
      } else if (e.type === 'finding') {
        const f = getFinding(db, id);
        row = f ? { ...findingView(f), project: f.project, cwd: f.cwd } : null;
      } else {
        const r = items.get(id);
        if (r) {
          let item = {};
          try { item = JSON.parse(r.payload || '{}').item || {}; } catch { /* ignore */ }
          const { payload, ...rest } = r;
          row = { ...rest, op: item.op || 'create', target: item.target || null, block: item.block || null, description: item.description || null };
        }
      }
      if (!row) return null;
      return { ...row, key: e.key, type: e.type, group: e.gid, project_id: e.pid || null, project_name: e.pid ? idx.byId.get(e.pid)?.name || idx.nameOf(e.project, e.cwd) : null };
    }).filter(Boolean);
  }

  const routes = {
    ping: () => ({ app: 'ouroboros' }),

    /** What waits for the user, for the navigation badge; plus the plugin version. */
    counts() {
      let version = null;
      try { version = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json'), 'utf8')).version; } catch { /* unknown */ }
      const inbox = inboxCounts(db);
      return {
        version,
        home: home.replace(/\\/g, '/'),
        options: readOptions(),
        conflicts: inbox.conflicts,
        items: inbox.items,
        changes: inbox.changes,
        fixes: inbox.fixes,
        findings: inbox.findings,
        total: inbox.total,
      };
    },

    /** Projects seen in sessions and learnings: id, display name, folder, sessions. */
    projects() {
      const idx = projects();
      return { rows: [...idx.byId.values()].map((p) => ({ id: p.id, name: p.name, path: p.path, repo: p.repo, sessions: p.sessions, last: p.last }))
        .sort((a, b) => b.last - a.last || a.name.localeCompare(b.name)) };
    },

    /**
     * Saved rules the user had to repeat (§9.2). The rate counts one instrument, the check
     * of each measured session's corrections (`reviews.repeats`); the list also has what the
     * end-of-session reviewer and the background copy noticed.
     */
    repeated(params) {
      const { days, since } = rangeStart(params, 30);
      const enabledAt = Number(getMeta(db, 'learning_enabled_at')) || 0;
      const measured = `FROM reviews WHERE status = 'ok' AND instrument = 'corrections' AND COALESCE(session_started_at, ts) >= ? AND COALESCE(session_started_at, ts) < ?
        AND session_id NOT IN (SELECT id FROM sessions WHERE control = 1)`;
      const period = (from, to) => {
        const r = db.prepare(`SELECT COUNT(DISTINCT session_id) sessions, COALESCE(SUM(turns_reviewed), 0) turns, COALESCE(SUM(repeats), 0) count ${measured} AND repeats IS NOT NULL`).get(Math.max(from, enabledAt), to);
        // Rules saved when each session began, weighted by its turns.
        const w = db.prepare(`SELECT COALESCE(session_started_at, ts) t, turns_reviewed n ${measured} AND repeats IS NOT NULL`).all(Math.max(from, enabledAt), to);
        const at = (t) => created.filter((c) => c < t).length;
        return { ...r, rate: r.turns ? (r.count / r.turns) * 100 : null, rules: r.turns ? w.reduce((sum, x) => sum + at(x.t) * x.n, 0) / r.turns : 0 };
      };
      const created = db.prepare(`SELECT MIN(w.ts) t FROM writes w JOIN learnings l ON l.id = w.learning_id
        WHERE l.status = 'active' AND w.op IN ('create', 'patch') AND w.reverted_at IS NULL AND w.title IS NOT NULL AND w.file NOT LIKE '%MEMORY.md' GROUP BY w.learning_id, w.title`).all().map((x) => x.t);
      const end = Date.now() + 1;
      const now = period(since, end);
      const previous = period(dayStart(2 * days - 1), since);
      const unchecked = db.prepare(`SELECT COUNT(DISTINCT session_id) n ${measured} AND repeats IS NULL`).get(Math.max(since, enabledAt), end).n;
      const all = db.prepare(`
        SELECT r.rule, r.file, r.learning_id, COUNT(DISTINCT r.session_id) sessions, MAX(s.started_at) last, r.quote FROM repeats r JOIN sessions s ON s.id = r.session_id
        WHERE s.started_at >= ? AND s.control IS NOT 1 GROUP BY COALESCE(r.learning_id, lower(r.file)), r.rule ORDER BY sessions DESC, last DESC`).all(since);
      return { days, now, previous, unchecked, verdict: repeatedVerdict(now, previous, unchecked), total: all.length, rows: all.slice(0, 8).map((r) => ({ ...r, file: tilde(r.file) })) };
    },

    value(params) {
      const { days, since } = rangeStart(params, 90);
      const enabledAt = Number(getMeta(db, 'learning_enabled_at')) || null;
      const split = db.prepare(`
        SELECT CASE WHEN ? IS NOT NULL AND COALESCE(session_started_at, ts) >= ? THEN 'after' ELSE 'before' END phase,
               COUNT(DISTINCT session_id) sessions, COALESCE(SUM(turns_reviewed), 0) turns, COALESCE(SUM(corrections), 0) corrections
        FROM reviews WHERE status = 'ok' AND instrument = 'corrections'
          AND session_id NOT IN (SELECT id FROM sessions WHERE control = 1) GROUP BY phase`).all(enabledAt, enabledAt ?? 0);
      // The control group (`controlProjects`): projects measured and never learned from,
      // set against the learning projects over the same days.
      const arm = (control, from) => {
        const r = db.prepare(`
          SELECT COUNT(DISTINCT session_id) sessions, COALESCE(SUM(turns_reviewed), 0) turns, COALESCE(SUM(corrections), 0) corrections
          FROM reviews WHERE status = 'ok' AND instrument = 'corrections' AND COALESCE(session_started_at, ts) >= ?
            AND session_id ${control ? '' : 'NOT '}IN (SELECT id FROM sessions WHERE control = 1)`).get(from);
        return { ...r, rate: r.turns ? (r.corrections / r.turns) * 100 : null };
      };
      const controlSince = db.prepare(`
        SELECT MIN(COALESCE(r.session_started_at, r.ts)) t FROM reviews r JOIN sessions s ON s.id = r.session_id
        WHERE r.status = 'ok' AND r.instrument = 'corrections' AND s.control = 1`).get().t;
      const concurrent = controlSince ? { since: controlSince, control: arm(true, controlSince), learning: arm(false, controlSince) } : null;
      // What the learning reviews counted on their own (in session: Claude about itself;
      // end of session: tails only). Shown apart, never mixed into the rate.
      const other = db.prepare(`
        SELECT COALESCE(SUM(turns_reviewed), 0) turns, COALESCE(SUM(corrections), 0) corrections
        FROM reviews WHERE status = 'ok' AND instrument IS NULL AND mode IN ('inloop', 'fork', 'background') AND turns_reviewed > 0`).get();
      const phase = (p) => {
        const r = split.find((x) => x.phase === p) || { sessions: 0, turns: 0, corrections: 0 };
        return { ...r, rate: r.turns ? (r.corrections / r.turns) * 100 : null };
      };
      const series = emptySeries(since, () => ({ reviewedTurns: 0, corrections: 0, misses: 0, sessions: 0, hits: 0 }));
      for (const r of db.prepare("SELECT COALESCE(session_started_at, ts) t, turns_reviewed, corrections FROM reviews WHERE status = 'ok' AND instrument = 'corrections' AND COALESCE(session_started_at, ts) >= ? AND session_id NOT IN (SELECT id FROM sessions WHERE control = 1)").all(since)) {
        const d = series.get(dayKey(r.t));
        if (d) { d.reviewedTurns += r.turns_reviewed; d.corrections += r.corrections; }
      }
      for (const r of db.prepare('SELECT s.started_at t FROM repeats r JOIN sessions s ON s.id = r.session_id WHERE s.started_at >= ?').all(since)) {
        const d = series.get(dayKey(r.t));
        if (d) d.misses++;
      }
      for (const r of db.prepare('SELECT started_at t FROM sessions WHERE started_at >= ? AND control IS NOT 1').all(since)) {
        const d = series.get(dayKey(r.t));
        if (d) d.sessions++;
      }
      const hits = hitSessions(since);
      for (const r of hits) {
        const d = series.get(dayKey(r.t));
        if (d) d.hits++;
      }
      const sessions = db.prepare('SELECT COUNT(*) n FROM sessions WHERE started_at >= ? AND control IS NOT 1').get(since).n;
      const top = db.prepare(`
        SELECT id, kind, title, uses, last_used_at, confidence FROM learnings
        WHERE status = 'active' AND origin_session IS NOT 'native' ORDER BY uses DESC, updated_at DESC LIMIT 10`).all();
      const before = phase('before');
      const afterPhase = phase('after');
      return { days, enabledAt, before, after: afterPhase, minTurns: MIN_SAMPLE_TURNS, verdict: beforeAfterVerdict(enabledAt, before, afterPhase), concurrent: concurrent && { ...concurrent, verdict: controlVerdict(concurrent) }, selfReported: { ...other, rate: other.turns ? (other.corrections / other.turns) * 100 : null }, series: [...series.values()], hits: hits.length, sessions, top };
    },

    cost(params) {
      const { days, since } = rangeStart(params, 30);
      const opts = readOptions();
      const series = emptySeries(since, () => ({ usd: 0, inloopTokens: 0, reviews: 0 }));
      // `triage-summary` rows are bookkeeping, not reviews (the Activity list hides them too).
      for (const r of db.prepare("SELECT ts, mode, cost_usd, input_tokens, output_tokens, cache_write_tokens FROM reviews WHERE ts >= ? AND trigger IS NOT 'triage-summary'").all(since)) {
        const d = series.get(dayKey(r.ts));
        if (!d) continue;
        d.usd += r.cost_usd;
        d.reviews++;
        if (r.mode === 'inloop') d.inloopTokens += r.input_tokens + r.output_tokens + r.cache_write_tokens;
      }
      const byMode = db.prepare(`
        SELECT mode, COUNT(*) n, SUM(cost_usd > 0) billed, COALESCE(SUM(cost_usd), 0) usd, COALESCE(SUM(output_tokens), 0) output,
               COALESCE(SUM(input_tokens + cache_write_tokens), 0) input, COALESCE(SUM(cache_read_tokens), 0) cache_read
        FROM reviews WHERE ts >= ? AND trigger IS NOT 'triage-summary' GROUP BY mode`).all(since).map((m) => ({ ...m, billed: m.billed || 0 }));
      // Control sessions get no injection: they do not carry the fixed overhead.
      const sessions = db.prepare('SELECT COUNT(*) n FROM sessions WHERE started_at >= ? AND control IS NOT 1').get(since).n;
      const hits = hitSessions(since).length;
      // What the reviews made while a session runs yield: each one reads the whole context again.
      const yieldOf = (reviewMode) => {
        const rows = db.prepare("SELECT status, detail, learned, patched, cost_usd, input_tokens + cache_read_tokens + cache_write_tokens read FROM reviews WHERE mode = ? AND ts >= ?").all(reviewMode, since);
        const finished = rows.filter((r) => r.status === 'ok');
        const skippedWhy = {};
        for (const r of rows.filter((x) => x.status === 'skipped')) {
          // The numbers differ per review; the reason does not.
          const why = String(r.detail || 'no reason recorded').replace(/\d[\d,]*/g, 'N');
          skippedWhy[why] = (skippedWhy[why] || 0) + 1;
        }
        return {
          reviews: rows.length,
          usd: rows.reduce((n, r) => n + r.cost_usd, 0),
          finished: finished.length,
          failed: rows.filter((r) => r.status === 'failed').length,
          saved: finished.filter((r) => r.learned + r.patched > 0).length,
          skipped: Object.entries(skippedWhy).map(([detail, n]) => ({ detail, n })).sort((a, b) => b.n - a.n),
          avgTokensRead: finished.length ? Math.round(finished.reduce((n, r) => n + r.read, 0) / finished.length) : null,
        };
      };
      const contextChars = opts?.learning === false ? 0 : (overheadChars() || 0);
      return {
        days,
        month: { usd: monthSpend(db), budget: opts?.monthlyBudgetUsd ?? null, forkUsd: monthForkSpend(db), forkBudget: opts?.forkReview ? opts.forkReviewBudgetUsd ?? null : null, setUsd: monthSetSpend(db), setBudget: opts?.setReview ? opts.setReviewBudgetUsd ?? null : null },
        byMode,
        series: [...series.values()],
        inloop: yieldOf('inloop'),
        fork: yieldOf('fork'),
        overhead: { charsPerSession: contextChars, tokensPerSession: Math.round(contextChars / 4), sessions, tokens: Math.round((contextChars / 4) * sessions) },
        hits,
      };
    },

    overview(params) {
      const days = Math.min(Math.max(Number(params.get('days')) || 30, 1), 365);
      const since = dayStart(days - 1);
      // The control group is measured apart (`value`): none of its sessions is in a figure
      // or a chart of the learning arm.
      const learningSessions = 'session_id NOT IN (SELECT id FROM sessions WHERE control = 1)';

      const totals = db.prepare(`
        SELECT COUNT(*) sessions, COALESCE(SUM(turns),0) turns, COALESCE(SUM(tool_calls),0) tool_calls,
               COALESCE(SUM(tool_fails),0) tool_fails
        FROM sessions WHERE started_at >= ? AND control = 0`).get(since);
      const reviewed = db.prepare(`
        SELECT COUNT(*) n, COALESCE(SUM(turns_reviewed),0) turns, COALESCE(SUM(corrections),0) corrections
        FROM reviews WHERE status = 'ok' AND instrument = 'corrections' AND COALESCE(session_started_at, ts) >= ? AND ${learningSessions}`).get(since);
      const candidates = db.prepare(`
        SELECT kind, COUNT(*) n FROM candidates c JOIN sessions s ON s.id = c.session_id
        WHERE s.started_at >= ? GROUP BY kind`).all(since);
      // Misses in the period: saved rules the user had to repeat, whoever noticed.
      const misses = db.prepare(`
        SELECT COUNT(*) n FROM repeats r JOIN sessions s ON s.id = r.session_id
        WHERE s.started_at >= ?`).get(since).n;
      const recoveries = db.prepare("SELECT COUNT(*) n FROM events WHERE kind = 'recovery' AND ts >= ?").get(since).n;
      const opts = readOptions();
      const learned = Object.fromEntries(db.prepare("SELECT kind, COUNT(*) n FROM learnings WHERE status = 'active' AND origin_session IS NOT 'native' GROUP BY kind").all().map((r) => [r.kind, r.n]));
      const patchedNative = db.prepare("SELECT COUNT(*) n FROM learnings WHERE origin_session = 'native' AND status = 'active'").get().n;
      const enabledAt = Number(getMeta(db, 'learning_enabled_at')) || null;

      // Daily series, attributed to the day the session started. It starts WINDOW - 1 days
      // early so the first day of the period already has a full 7-day window.
      const WINDOW = 7;
      const first = dayStart(days - 1 + WINDOW - 1);
      const series = emptySeries(first, () => ({ sessions: 0, turns: 0, reviewedTurns: 0, corrections: 0, cost: 0 }));
      for (const r of db.prepare('SELECT started_at, turns FROM sessions WHERE started_at >= ? AND control = 0').all(first)) {
        const d = series.get(dayKey(r.started_at));
        if (d) { d.sessions++; d.turns += r.turns; }
      }
      for (const r of db.prepare(`SELECT COALESCE(session_started_at, ts) t, turns_reviewed, corrections FROM reviews WHERE status = 'ok' AND instrument = 'corrections' AND COALESCE(session_started_at, ts) >= ? AND ${learningSessions}`).all(first)) {
        const d = series.get(dayKey(r.t));
        if (d) { d.reviewedTurns += r.turns_reviewed; d.corrections += r.corrections; }
      }
      for (const r of db.prepare('SELECT ts, cost_usd FROM reviews WHERE ts >= ?').all(first)) {
        const d = series.get(dayKey(r.ts));
        if (d) d.cost += r.cost_usd;
      }
      // The correction rate is a 7-day moving average (§9.2): the pooled rate of the day and
      // the six before it (sum of corrections over sum of turns), not each day's own ratio,
      // so a 2-turn day cannot stand as a bar at 50 among days at 2.
      const all = [...series.values()];
      const daily = all.slice(WINDOW - 1).map((d, i) => {
        const win = all.slice(i, i + WINDOW);
        const turns7 = win.reduce((n, x) => n + x.reviewedTurns, 0);
        const corrections7 = win.reduce((n, x) => n + x.corrections, 0);
        return { ...d, turns7, corrections7, rate7: turns7 ? (corrections7 / turns7) * 100 : null };
      });

      return {
        days,
        totals: { ...totals, recoveries },
        reviewed,
        correctionRate: reviewed.turns ? (reviewed.corrections / reviewed.turns) * 100 : null,
        candidates: Object.fromEntries(candidates.map((c) => [c.kind, c.n])),
        misses,
        learned: { ...learned, patchedNative, enabledAt },
        maintenance: db.prepare('SELECT ts, archived, merged, cost_usd FROM maintenance ORDER BY id DESC LIMIT 1').get() || null,
        cost: { month: monthSpend(db), forks: monthForkSpend(db), forkBudget: opts?.forkReview ? opts.forkReviewBudgetUsd ?? null : null, sets: monthSetSpend(db), setBudget: opts?.setReview ? opts.setReviewBudgetUsd ?? null : null, budget: opts?.monthlyBudgetUsd ?? null, monthStart: monthStart() },
        options: opts,
        series: daily,
      };
    },

    /**
     * The Home page in one request: lessons saved and sessions that used one, by day; the
     * newest lessons; the skills sessions lean on; what nothing uses; what the reviews yield.
     */
    home(params) {
      const { days, since } = rangeStart(params, 30);
      const lessons = lessonsSince(since);
      const used = hitSessions(since, { improved: true });
      const series = emptySeries(since, () => ({ saved: 0, used: 0, sessions: 0 }));
      const bump = (ts, field) => { const d = series.get(dayKey(ts)); if (d) d[field]++; };
      for (const l of lessons) bump(l.ts, 'saved');
      for (const u of used) bump(u.t, 'used');
      const started = db.prepare('SELECT started_at t FROM sessions WHERE started_at >= ? AND control IS NOT 1').all(since);
      for (const s of started) bump(s.t, 'sessions');

      const inv = inventoryData();
      const gained = new Map();
      for (const l of lessons) for (const p of l.places) gained.set(p.toLowerCase(), (gained.get(p.toLowerCase()) || 0) + 1);
      const loads = new Map(db.prepare(`SELECT lower(e.target) name, COUNT(DISTINCT e.session_id) n FROM events e JOIN sessions s ON s.id = e.session_id
        WHERE e.kind = 'skill_used' AND e.target IS NOT NULL AND s.started_at >= ? AND s.control IS NOT 1 GROUP BY 1`).all(since).map((r) => [r.name, r.n]));
      const mine = [...new Map(inv.skills.filter((s) => s.group !== 'plugin').map((s) => [s.name.toLowerCase(), s])).values()];
      const skills = mine.map((s) => ({ name: s.name, path: s.path, sessions: loads.get(s.name.toLowerCase()) || 0, lessons: gained.get(s.name.toLowerCase()) || 0 }))
        .filter((s) => s.sessions || s.lessons).sort((a, b) => b.sessions - a.sessions || b.lessons - a.lessons || a.name.localeCompare(b.name));

      // Not used: a skill no session loaded, or a memory no session opened, for IDLE_DAYS. A
      // feedback or user memory works from its line in the index and leaves no trace, a file
      // changed lately has not had its chance yet, and before the hooks ran nothing was seen.
      const cutoff = Date.now() - IDLE_DAYS * DAY;
      const watching = db.prepare('SELECT MIN(started_at) t FROM sessions').get().t || Date.now();
      const own = new Map(db.prepare("SELECT id, path FROM learnings WHERE status = 'active' AND origin_session IS NOT 'native'").all().map((l) => [normalize(l.path), l.id]));
      const idleRow = (r, kind, last) => ({ kind, name: r.name, path: r.path, project_name: r.project_name, last, archive: own.get(normalize(r.file)) || null });
      const idle = watching > cutoff ? null : [
        ...inv.skills.filter((s) => s.group !== 'plugin' && !s.userOnly && Math.max(s.lastUsed || 0, s.mtime || 0) < cutoff).map((s) => idleRow(s, 'skill', s.lastUsed)),
        ...inv.memories.filter((m) => !actsThroughIndex({ kind: 'memory', memory_type: m.type }) && Math.max(m.lastRead || 0, m.mtime || 0) < cutoff).map((m) => idleRow(m, 'memory', m.lastRead)),
      ].sort((a, b) => (a.last || 0) - (b.last || 0) || a.name.localeCompare(b.name));

      return {
        days, saved: lessons.length, used: used.length, sessions: started.length,
        undone: db.prepare('SELECT COUNT(DISTINCT batch) n FROM writes WHERE ts >= ? AND reverted_at IS NOT NULL').get(since).n,
        series: [...series.values()], lessons: lessons.slice(0, HOME_ROWS), skills: skills.slice(0, HOME_SKILLS), skillsTotal: skills.length,
        idleDays: IDLE_DAYS, idle: idle && { total: idle.length, rows: idle.slice(0, HOME_ROWS) },
        yield: reviewYield(since, lessons),
      };
    },

    /** The last writes, light: what a feed needs. */
    recent(params) {
      const limit = Math.min(Math.max(Number(params.get('limit')) || 8, 1), 50);
      const rows = db.prepare(`
        SELECT w.batch, MIN(w.ts) ts, MAX(w.op) op, MAX(w.reverted_at) reverted_at, COALESCE(MAX(w.title), MAX(l.title)) title, MIN(w.file) file
        FROM writes w LEFT JOIN learnings l ON l.id = w.learning_id
        GROUP BY w.batch ORDER BY MIN(w.id) DESC LIMIT ?`).all(limit);
      return { rows: rows.map((r) => ({ ...r, path: tilde(r.file) })) };
    },

    /**
     * The inbox, grouped by project and then by target file (new items without one by
     * kind; suggested fixes together), in inbox.mjs's order. Each group carries its first
     * entries; `group` with `offset`/`limit` pages through one group.
     */
    inbox(params) {
      const project = params.get('project') || null;
      const group = params.get('group');
      if (group) {
        const p = paging(params);
        const list = inboxList({ project, group });
        return { rows: hydrate(list.slice(p.offset, p.offset + p.limit)), total: list.length };
      }
      const per = Math.min(Math.max(Number(params.get('per')) || INBOX_GROUP_SIZE, 1), MAX_LIMIT);
      const list = inboxList({ project });
      const idx = projects();
      const out = new Map();
      for (const e of list) {
        if (!out.has(e.pid)) {
          const p = idx.byId.get(e.pid);
          out.set(e.pid, { id: e.pid || null, name: p?.name || idx.nameOf(e.project, e.cwd) || 'No project', path: p?.path || null, total: 0, groups: new Map() });
        }
        const pr = out.get(e.pid);
        pr.total++;
        if (!pr.groups.has(e.gid)) {
          pr.groups.set(e.gid, {
            id: e.gid, label: GROUP_LABEL[e.gkey] || null, file: e.gkey.startsWith('file:') ? e.file : null, path: e.gkey.startsWith('file:') ? tilde(e.file) : null,
            total: 0, approvable: 0, rejectable: 0, types: {}, list: [],
          });
        }
        const g = pr.groups.get(e.gid);
        g.total++;
        g.types[e.type] = (g.types[e.type] || 0) + 1;
        if (approvable(e)) g.approvable++;
        if (rejectable(e)) g.rejectable++;
        g.list.push(e);
      }
      const count = (t) => list.filter((e) => e.type === t).length;
      return {
        total: list.length,
        counts: { conflicts: count('conflict'), changes: count('change'), items: count('item'), fixes: count('suggestion'), findings: count('finding') },
        approvable: list.filter(approvable).length,
        rejectable: list.filter(rejectable).length,
        unchecked: list.filter((e) => (e.type === 'item' && !e.evaluated) || (e.type === 'change' && e.stale)).length,
        per,
        projects: [...out.values()].map((pr) => ({
          ...pr,
          groups: [...pr.groups.values()].map(({ list: entries, ...g }) => ({ ...g, entries: hydrate(entries.slice(0, per)) })),
        })),
      };
    },

    sessions(params) {
      const p = paging(params);
      const where = [];
      const args = [];
      whereProject('s.project', p.project, where, args);
      whereSince('s.started_at', params, where, args);
      whereText(['s.cwd'], p.q, where, args);
      const r = listOf(db, {
        select: `s.id, s.project, s.cwd, s.started_at, s.turns, s.tool_calls, s.tool_fails, s.queue_state,
          (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND e.kind = 'recovery') recoveries,
          (SELECT COALESCE(SUM(corrections),0) FROM reviews r WHERE r.session_id = s.id AND r.status = 'ok' AND r.instrument = 'corrections') corrections,
          (SELECT COUNT(*) FROM candidates c WHERE c.session_id = s.id) candidates,
          (SELECT COALESCE(SUM(cost_usd),0) FROM reviews r WHERE r.session_id = s.id) cost`,
        from: 'FROM sessions s', where, args, order: `s.started_at ${dirOf(params)}, s.id`, ...p,
      });
      return { rows: annotate(r.rows), total: r.total };
    },

    reviews(params) {
      const p = paging(params);
      const where = ["r.trigger IS NOT 'triage-summary'"];
      const args = [];
      whereProject('s.project', p.project, where, args);
      whereSince('r.ts', params, where, args);
      whereText(['r.detail', 'r.trigger', 'r.mode'], p.q, where, args);
      const r = listOf(db, {
        select: `r.ts, r.mode, r.trigger, r.status, r.detail, r.turns_reviewed, r.corrections, r.learned, r.patched,
          r.input_tokens + r.cache_write_tokens input, r.cache_read_tokens cache_read, r.output_tokens output, r.cost_usd, s.cwd, s.project`,
        from: 'FROM reviews r LEFT JOIN sessions s ON s.id = r.session_id', where, args, order: `r.ts ${dirOf(params)}, r.id`, ...p,
      });
      return { rows: annotate(r.rows), total: r.total };
    },

    /** Everything reviews proposed to learn, and what happened to each. */
    proposals(params) {
      const p = paging(params);
      const where = [];
      const args = [];
      const kind = params.get('kind');
      const outcome = params.get('outcome');
      if (kind && kind !== 'all') { where.push('c.kind = ?'); args.push(kind); }
      if (outcome === 'measured') where.push('c.outcome IS NULL');
      else if (outcome && outcome !== 'all') { where.push('c.outcome = ?'); args.push(outcome); }
      whereProject('COALESCE(c.project, s.project)', p.project, where, args);
      // A proposal can have no session row (a curator call with no session id): it is listed,
      // dated by its own time.
      whereSince('COALESCE(s.started_at, c.ts)', params, where, args);
      whereText(['c.title', 'c.summary', 'c.claim'], p.q, where, args);
      const from = 'FROM candidates c LEFT JOIN sessions s ON s.id = c.session_id LEFT JOIN changesets cs ON cs.id = c.changeset_id';
      const r = listOf(db, {
        select: `c.id, c.kind, c.memory_type, c.title, c.summary, c.outcome, c.changeset_id, COALESCE(c.project, s.project) project,
          COALESCE(c.cwd, s.cwd) cwd, COALESCE(s.started_at, c.ts) session_started_at, cs.status cs_status, cs.batch cs_batch`,
        from, where, args, order: `COALESCE(s.started_at, c.ts) ${dirOf(params)}, c.id`, ...p,
      });
      return {
        rows: annotate(r.rows), total: r.total,
        kinds: db.prepare(`SELECT DISTINCT c.kind k ${from} WHERE c.kind IS NOT NULL ORDER BY k`).all().map((x) => x.k),
        outcomes: db.prepare(`SELECT DISTINCT COALESCE(c.outcome, 'measured') o ${from} ORDER BY o`).all().map((x) => x.o),
      };
    },

    dropped(params) {
      const p = paging(params);
      const where = ["c.outcome IN ('dropped', 'merged')"];
      const args = [];
      whereProject('c.project', p.project, where, args);
      whereSince('COALESCE(c.decided_at, c.ts)', params, where, args);
      whereText(['c.title', 'c.summary', 'c.note'], p.q, where, args);
      const r = listOf(db, {
        select: 'c.id, c.kind, c.title, c.summary, c.outcome, c.note, c.decided_at, s.started_at session_started_at, c.cwd, c.project',
        from: 'FROM candidates c LEFT JOIN sessions s ON s.id = c.session_id', where, args, order: `c.decided_at ${dirOf(params)}, c.id DESC`, ...p,
      });
      return { rows: annotate(r.rows), total: r.total };
    },

    corrections(params) {
      const p = paging(params);
      const where = [];
      const args = [];
      whereProject('s.project', p.project, where, args);
      whereSince('s.started_at', params, where, args);
      whereText(['c.quote'], p.q, where, args);
      const r = listOf(db, {
        select: 'c.id, c.quote, c.kind, c.session_id, s.started_at session_started_at, s.project, s.cwd',
        from: 'FROM corrections c JOIN sessions s ON s.id = c.session_id', where, args, order: `s.started_at ${dirOf(params)}, c.id`, ...p,
      });
      return { rows: annotate(r.rows), total: r.total };
    },

    /** Totals of every Activity list for the same project and period (the segment counts). */
    activity_counts(params) {
      const base = new URLSearchParams();
      for (const k of ['project', 'days']) if (params.get(k)) base.set(k, params.get(k));
      base.set('limit', '1');
      const total = (name) => routes[name](base).total;
      return { sessions: total('sessions'), reviews: total('reviews'), proposals: total('proposals'), dropped: total('dropped'), corrections: total('corrections') };
    },

    /**
     * Everything Ouroboros learned, one entry per write (ledger batch): what it says, why,
     * where, from which session, what it changed, and what can be done with it. Undone
     * batches only with `undone=1`; the diffs are built for the requested page only.
     */
    changes(params) {
      const p = paging(params);
      const withUndone = params.get('undone') === '1';
      const matching = learnedIndex().filter((b) => (!p.project || b.project === p.project) && contains(p.q, ...b.text));
      const shown = withUndone ? matching : matching.filter((b) => !b.reverted_at);
      return {
        rows: shown.slice(p.offset, p.offset + p.limit).map(learnedRow),
        total: shown.length,
        undone: matching.filter((b) => b.reverted_at).length,
      };
    },

    /**
     * Skills, memories or instruction files (`kind`), in groups: by scope (personal,
     * project, plugin), memories by project. Each group carries its total and first rows;
     * `group` with `offset`/`limit` pages through one group. `sort`: name, uses, last,
     * reads, updated, lines.
     */
    inventory(params) {
      const kind = ['skills', 'memories', 'instructions'].includes(params.get('kind')) ? params.get('kind') : 'skills';
      const rows = inventoryRows(kind, params);
      const group = params.get('group');
      if (group) {
        const p = paging(params);
        const list = rows.filter((r) => r.group === group);
        return { rows: list.slice(p.offset, p.offset + p.limit), total: list.length };
      }
      const per = Math.min(Math.max(Number(params.get('per')) || INVENTORY_GROUP_SIZE, 1), MAX_LIMIT);
      const order = INVENTORY_GROUPS[kind] || [];
      const groups = new Map(order.map(([id, label]) => [id, { id, label, list: [] }]));
      for (const r of rows) {
        if (!groups.has(r.group)) groups.set(r.group, { id: r.group, label: r.groupLabel || r.group, list: [] });
        groups.get(r.group).list.push(r);
      }
      const list = [...groups.values()].filter((g) => g.list.length);
      if (!order.length) list.sort((a, b) => b.list.length - a.list.length || a.label.localeCompare(b.label));
      return {
        kind, total: rows.length,
        groups: list.map(({ list: l, ...g }) => ({ ...g, total: l.length, rows: l.slice(0, per) })),
      };
    },

    /**
     * The knowledge graph: { nodes, edges, stats }. `project` keeps that project's items and
     * what they relate to; `plugins=all` adds plugin skills nothing here uses or names.
     */
    graph(params) {
      const plugins = params.get('plugins') === 'all' ? 'all' : 'used';
      return focusGraph(graphData(plugins), params.get('project') || null);
    },

    /** How many learned entries, skills, memories and instruction files (for the Knowledge tabs). */
    knowledge_counts(params) {
      const project = params.get('project') || null;
      const inv = inventoryData();
      const mine = (r) => !project || r.project_id === project;
      const learned = learnedIndex().filter((b) => !project || b.project === project);
      return {
        learned: learned.filter((b) => !b.reverted_at).length,
        undone: learned.filter((b) => b.reverted_at).length,
        skills: inv.skills.filter(mine).length,
        memories: inv.memories.filter(mine).length,
        instructions: inv.instructions.filter(mine).length,
      };
    },

    quality(params) {
      const days = Math.min(Math.max(Number(params.get('days')) || 30, 1), 365);
      const since = Date.now() - days * DAY;
      const outcomes = db.prepare('SELECT outcome, note FROM candidates WHERE ts >= ? AND outcome IS NOT NULL').all(since);
      const count = (o) => outcomes.filter((x) => x.outcome === o).length;
      const dropReasons = {};
      for (const x of outcomes.filter((o) => o.outcome === 'dropped')) {
        const reason = String(x.note || 'dropped').split(/[:[]/)[0].trim() || 'dropped';
        dropReasons[reason] = (dropReasons[reason] || 0) + 1;
      }
      const writes = db.prepare('SELECT COUNT(DISTINCT batch) n, COUNT(DISTINCT CASE WHEN reverted_at IS NOT NULL THEN batch END) undone FROM writes WHERE ts >= ?').get(since);
      // Approval rate: only decisions the user made. A rejection is `rejected_by_user`; an approval
      // is a write whose ledger actor is `manual` (the inbox and dashboard buttons) within seconds of
      // the decision, or an approval that wrote nothing (`approved_*`). Saves the evaluation made by
      // itself (actor `background` / `inloop`) are not approvals.
      const decided = db.prepare(`
        SELECT c.outcome FROM candidates c WHERE c.decided_at >= ? AND (
          c.outcome = 'rejected_by_user' OR c.outcome LIKE 'approved_%' OR (c.outcome IN ('created', 'patched') AND EXISTS (
            SELECT 1 FROM writes w WHERE w.learning_id = c.learning_id AND w.actor = 'manual' AND w.op IN ('create', 'patch', 'consolidate')
              AND ABS(w.ts - c.decided_at) <= 10000)))`).all(since);
      const approved = decided.filter((d) => d.outcome !== 'rejected_by_user').length;
      return {
        days,
        proposed: outcomes.length,
        saved: count('created') + count('patched'),
        dropped: count('dropped'),
        merged: count('merged'),
        rejectedByUser: count('rejected_by_user'),
        suggested: count('suggested') + count('dismissed') + count('fixed'),
        duplicates: count('duplicate'),
        // What waits now, with the inbox's own rule (the same number as its badge).
        inbox: inboxCounts(db).total,
        changes: db.prepare("SELECT status, COUNT(*) n FROM changesets WHERE created_at >= ? GROUP BY status").all(since),
        dropReasons,
        approvalRate: decided.length ? approved / decided.length : null,
        undoRate: writes.n ? writes.undone / writes.n : null,
        writes: writes.n,
      };
    },

    health() {
      const options = readOptions();
      const cwds = knownCwds(db);
      const indexes = listMemories(null, cwds).filter((m) => m.index).map((m) => ({
        project: m.project, project_name: projects().nameOf(m.project), lines: m.lines, chars: m.chars,
        lineLimit: MEMORY_INDEX_LINE_LIMIT, byteLimit: MEMORY_INDEX_BYTE_LIMIT,
      }));
      // What one session loads: the personal skills plus its own project's (a worktree is its
      // repository, and two checkouts of one repository list a skill once). The meter shows the
      // largest such listing, not the sum over every project, which no session ever loads.
      const idx = projects();
      const listed = listSkills(cwds).filter((s) => !s.userOnly);
      const cost = (s) => Math.min(s.descriptionChars, 1536) + s.name.length + 4;
      const personal = listed.filter((s) => s.scope === 'personal');
      const byProject = new Map();
      for (const s of listed.filter((x) => x.scope !== 'personal')) {
        const pid = idx.fileProject(s.file) || idx.idOf(s.project) || s.project;
        if (!byProject.has(pid)) byProject.set(pid, new Map());
        if (!byProject.get(pid).has(s.name)) byProject.get(pid).set(s.name, s);
      }
      let skills = personal;
      let listingProject = null;
      for (const [pid, own] of byProject) {
        const all = [...personal, ...[...own.values()].filter((s) => !personal.some((x) => x.name === s.name))];
        if (all.reduce((n, s) => n + cost(s), 0) > skills.reduce((n, s) => n + cost(s), 0)) { skills = all; listingProject = idx.byId.get(pid)?.name || null; }
      }
      const listingChars = skills.reduce((n, s) => n + cost(s), 0);
      const queue = db.prepare('SELECT COALESCE(queue_state, \'none\') state, COUNT(*) n FROM sessions GROUP BY queue_state').all();
      const capture = db.prepare("SELECT MAX(ts) last, SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) day FROM events").get(Date.now() - DAY);
      const settings = loadSettings();
      const learnedSkills = db.prepare("SELECT COUNT(*) n FROM learnings WHERE kind = 'skill' AND status = 'active' AND origin_session IS NOT 'native'").get().n;
      return {
        budgets: {
          learnedSkills: { used: learnedSkills, limit: settings.limits.learnedSkills },
          memoryIndexLines: settings.limits.memoryIndexLines,
        },
        indexes,
        skillListing: { skills: skills.length, chars: listingChars, tokens: Math.round(listingChars / 4), project: listingProject },
        queue,
        capture: { lastEventAt: capture.last, eventsLast24h: capture.day || 0 },
        options,
        autoMemory: autoMemoryNotice(options?.autoMemory, projects()),
      };
    },

    /** Failed reviews (`type=failed`) or recorded errors (`type=errors`), newest first. */
    problems(params) {
      const p = paging(params);
      if (params.get('type') === 'errors') {
        return listOf(db, { select: 'ts, source, substr(message, 1, 400) message', from: 'FROM errors', order: 'ts DESC, id DESC', ...p });
      }
      return listOf(db, { select: 'session_id, detail, ts', from: "FROM reviews WHERE status = 'failed'", order: 'ts DESC, id DESC', ...p });
    },
  };

  const api = (name, params) => (Object.hasOwn(routes, name) ? routes[name](toParams(params)) : undefined);
  /**
   * Inbox keys a bulk decision applies to, by filter (never a list from the client):
   * `project` and/or `group` as the inbox route returns them. `approve` keeps what can be
   * approved as it is (new items, changes that are not stale); `reject`, items and changes.
   */
  api.inboxKeys = ({ project = null, group = null } = {}, mode = 'approve') =>
    inboxList({ project, group }).filter(mode === 'approve' ? approvable : rejectable).map((e) => e.key);
  api.knowledge = knowledge;
  return api;
}
