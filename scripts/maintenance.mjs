// Daily upkeep, run by the worker (`--maintain`), started from SessionStart at most
// once a day: archive learnings nobody uses, and trim a memory index past
// `consolidateAt` of its budget. Everything goes through the curator, so it is undoable. Last, when the
// option is on, it compares the files of one project (set-review.mjs), which writes nothing.
import path from 'node:path';
import { options } from './config.mjs';
import { forget, indexEntriesIn, reconcile } from './curator.mjs';
import { getMeta, logError, monthSpend, setMeta } from './db.mjs';
import { loadSettings } from './settings.mjs';

const DAY = 86_400_000;
// A little under the hook's own threshold (hook.MAINTENANCE_EVERY_MS, 20 h): a session that
// starts right at it must not find the previous run a few seconds too recent.
const MIN_INTERVAL = 19 * 60 * 60 * 1000;
/** A map update that has not finished after this long is taken as dead. */
export const MAP_RUNNING_MS = 11 * 60 * 1000;
/** The same for a whole-set review: two calls of up to 25 minutes. */
export const SET_RUNNING_MS = 60 * 60 * 1000;
const KEEP_CONFIDENCE = 0.7; // unused learnings at or above this are kept
const TARGET_RATIO = 0.7; // consolidate down to 70% of a budget

/**
 * Whether a learning does its work without ever being read: a `feedback` or `user`
 * memory states a rule, and its line in MEMORY.md (loaded in every session of the
 * project) already says it. Claude follows it without opening the file, so "never read"
 * says nothing about whether it is used. A `project` or `reference` memory is a fact or a
 * pointer looked up on demand; for those, and for skills, a read or a use is the signal.
 */
export function actsThroughIndex(l) {
  return l.kind === 'memory' && ['feedback', 'user'].includes(l.memory_type);
}

/** Score for "keep this": confidence weighted by how often it was used. */
function score(l) {
  // A rule that acts through the index counts as used: its reads are not a measure.
  const uses = actsThroughIndex(l) ? Math.max(1, l.uses || 0) : l.uses || 0;
  return (l.confidence ?? 0.5) * (1 + Math.log2(1 + uses));
}

export function decay(db, settings, now = Date.now()) {
  const cutoff = now - (settings.archiveAfterDaysUnused || 60) * DAY;
  const stale = db.prepare(`
    SELECT * FROM learnings
    WHERE status = 'active' AND origin_session IS NOT 'native' AND kind IN ('memory', 'skill') AND pinned = 0
      AND COALESCE(confidence, 0.5) < ? AND created_at < ? AND COALESCE(last_used_at, 0) < ?
    ORDER BY confidence, uses`).all(KEEP_CONFIDENCE, cutoff, cutoff).filter((l) => !actsThroughIndex(l));
  const archived = [];
  for (const l of stale) {
    const r = forget(db, { match: l.id });
    if (r.status === 'archived') archived.push(l.title);
  }
  return archived;
}

/** Archive the weakest learnings of a set until it fits `target` items. */
function trimToTarget(db, rows, target) {
  const archived = [];
  const sorted = [...rows].sort((a, b) => score(a) - score(b));
  let count = rows.length;
  for (const l of sorted) {
    if (count <= target) break;
    const r = forget(db, { match: l.id });
    if (r.status === 'archived') { archived.push(l.title); count--; }
  }
  return archived;
}

/** Capture events are kept this long (longer than any range the dashboard shows). */
const EVENT_RETENTION_DAYS = 400;
/** Never pruned: the all-time use counts of skills and memories are read from them. */
const KEPT_EVENT_KINDS = ['skill_used', 'memory_read'];

/** Delete old capture events (turns, failures, recoveries, writes observed), which otherwise grow forever. */
export function pruneEvents(db, now = Date.now(), days = EVENT_RETENTION_DAYS) {
  return db.prepare(`DELETE FROM events WHERE ts < ? AND kind NOT IN (${KEPT_EVENT_KINDS.map(() => '?').join(',')})`)
    .run(now - days * DAY, ...KEPT_EVENT_KINDS).changes;
}

export async function consolidate(db, settings, opts) {
  const report = { archived: [], cost: 0 };
  const limits = settings.limits;

  // Project memories: per directory, archive the weakest Ouroboros memories.
  const memories = db.prepare("SELECT * FROM learnings WHERE status = 'active' AND kind = 'memory' AND origin_session IS NOT 'native' AND pinned = 0").all();
  const byDir = new Map();
  for (const m of memories) {
    const dir = path.dirname(m.path);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(m);
  }
  for (const [dir, rows] of byDir) {
    const entries = indexEntriesIn(dir);
    if (entries < limits.memoryIndexLines * limits.consolidateAt) continue;
    const excess = entries - Math.floor(limits.memoryIndexLines * TARGET_RATIO);
    report.archived.push(...trimToTarget(db, rows, Math.max(0, rows.length - excess)));
  }

  // Skills have no such limit: one leaves only when nobody uses it (`decay`).
  return report;
}

/** Whether a map update is running now. */
export const mapRunning = (db, now = Date.now()) => now - (Number(getMeta(db, 'map_running')) || 0) < MAP_RUNNING_MS;
/** Whether a whole-set review is running now. */
export const setRunning = (db, now = Date.now()) => now - (Number(getMeta(db, 'set_running')) || 0) < SET_RUNNING_MS;

/** Take the lock `key` (a time in `meta`) unless another process took it less than `ttl` ago. */
function takeRun(db, key, ttl, now) {
  return db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) < ?`).run(key, String(now), now - ttl).changes > 0;
}

/** Read what is new or changed for the knowledge map (map.mjs), one process at a time. */
export async function refreshMap(db, { rebuild = false } = {}) {
  const now = Date.now();
  if (!takeRun(db, 'map_running', MAP_RUNNING_MS, now)) return { status: 'running' };
  try {
    // The dashboard's own view of the knowledge: the map places what the graph draws.
    const { createApi } = await import('../dashboard/api.mjs');
    const { updateMap } = await import('./map.mjs');
    const r = await updateMap(db, createApi(db).knowledge(), { rebuild });
    setMeta(db, 'map_result', JSON.stringify({ ts: Date.now(), ...r }));
    return r;
  } finally {
    setMeta(db, 'map_running', 0);
  }
}

/**
 * Compare the files of the project that is due, or of `region` now (set-review.mjs, §6.8),
 * one process at a time. It reads the map, so it runs after the map was updated.
 */
export async function refreshSet(db, { region = null, dryRun = false, now = Date.now() } = {}) {
  const { createApi } = await import('../dashboard/api.mjs');
  const { reviewSet } = await import('./set-review.mjs');
  if (dryRun) return reviewSet(db, createApi(db).knowledge(), { region, dryRun, now });
  if (!takeRun(db, 'set_running', SET_RUNNING_MS, Date.now())) return { status: 'running' };
  try {
    return await reviewSet(db, createApi(db).knowledge(), { region, now });
  } finally {
    setMeta(db, 'set_running', 0);
  }
}

/** Look at one skill whose SKILL.md is too long (split.mjs, §6.9). */
export async function refreshSplit(db, { dryRun = false, now = Date.now() } = {}) {
  const { createApi } = await import('../dashboard/api.mjs');
  const { reviewLargeSkill } = await import('./split.mjs');
  return reviewLargeSkill(db, createApi(db).knowledge(), { dryRun, now });
}

/** Take the run if none started in the last MIN_INTERVAL (atomic: a single statement). */
function claimRun(db, now) {
  return db.prepare(`
    INSERT INTO meta (key, value) VALUES ('maintenance_at', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) <= ?`).run(String(now), now - MIN_INTERVAL).changes > 0;
}

export async function maintain(db, { force = false, now = Date.now() } = {}) {
  // One claim, made here and nowhere else: of the workers started by sessions that
  // begin together, the one whose write lands takes the day's run.
  if (force) setMeta(db, 'maintenance_at', now);
  else if (!claimRun(db, now)) return { status: 'skipped', reason: 'ran recently' };
  const settings = loadSettings();
  const opts = options();
  // Before anything is archived or counted: records whose file is gone.
  let reconciled = { removed: [], restored: [] };
  try { reconciled = reconcile(db, now); } catch (err) { logError(db, 'maintenance:reconcile', err); }
  const decayed = decay(db, settings, now);
  let tidied = null;
  const waiting = db.prepare("SELECT COUNT(*) n FROM candidates WHERE outcome IN ('pending', 'queued') AND triaged_at IS NULL AND changeset_id IS NULL").get().n
    + db.prepare("SELECT COUNT(*) n FROM changesets WHERE status = 'stale'").get().n;
  if (waiting && opts.monthlyBudgetUsd > monthSpend(db)) {
    try {
      const { drainQueue } = await import('./evaluate.mjs');
      tidied = await drainQueue(db);
    } catch (err) {
      logError(db, 'maintenance:triage', err);
    }
  }
  // Past conversations are read before Claude Code removes their transcripts.
  try {
    const { openSearch, updateIndex } = await import('./search.mjs');
    const index = openSearch();
    try { updateIndex(index); } finally { index.close(); }
  } catch (err) {
    logError(db, 'maintenance:search', err);
  }
  const cons = await consolidate(db, settings, opts);
  // After the archiving: what left is not read.
  let map = null;
  try { map = await refreshMap(db); } catch (err) { logError(db, 'maintenance:map', err); }
  const pruned = pruneEvents(db, now);
  let split = null;
  try { split = await refreshSplit(db, { now }); } catch (err) { logError(db, 'maintenance:split', err); }
  // Last, since it can take minutes: with the map as it is now.
  let set = null;
  try { set = opts.setReview ? await refreshSet(db, { now }) : null; } catch (err) { logError(db, 'maintenance:set', err); }
  const archived = [...decayed, ...cons.archived];
  db.prepare('INSERT INTO maintenance (ts, kind, detail, archived, merged, cost_usd) VALUES (?, ?, ?, ?, ?, ?)')
    .run(now, 'daily', JSON.stringify({ decayed, trimmed: cons.archived }), archived.length, 0, cons.cost);
  const lines = [
    ...(decayed.length ? [`🧹 archived ${decayed.length} unused: ${decayed.slice(0, 5).join('; ')}${decayed.length > 5 ? '…' : ''}`] : []),
    ...(cons.archived.length ? [`🧹 archived ${cons.archived.length} to stay within budget: ${cons.archived.slice(0, 5).join('; ')}`] : []),
  ];
  if (lines.length) db.prepare('INSERT INTO notices (ts, session_id, text) VALUES (?, ?, ?)').run(now, 'maintenance', lines.join('\n'));
  return { status: 'ok', decayed, trimmed: cons.archived, removed: reconciled.removed.map((l) => l.title), restored: reconciled.restored.map((l) => l.title), pruned, tidied, map, split, set, cost: cons.cost + (tidied?.cost || 0) + (map?.cost || 0) + (split?.cost || 0) + (set?.cost || 0) };
}
