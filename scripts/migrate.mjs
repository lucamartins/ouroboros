// One-time migrations of user-level state, run from SessionStart (cheap when there is
// nothing to do).
//
// v0.12 retired ~/.ouroboros/user.md, the "global profile" Ouroboros injected into every
// session: a second global file next to ~/.claude/CLAUDE.md that repeated what it said.
// Facts valid on every project now go to the global CLAUDE.md, through the editor and
// the user's approval like any change to a CLAUDE.md. The profile's bullets become
// proposals for that file (the evaluation drops the ones it already covers) and the
// file moves to ~/.ouroboros/archive/.
import fs from 'node:fs';
import path from 'node:path';
import { claudeDir, normalize, ouroborosDir, projectIdFor } from './paths.mjs';
import { plainName } from './router.mjs';
import { settingsFile } from './settings.mjs';

const ID_RE = /\s*<!--\s*lrn_[A-Za-z0-9]+\s*-->\s*$/;

/** The facts of a profile file: its bullets (a bullet continues on indented lines). */
export function profileBullets(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^[-*]\s+(.*)$/.exec(lines[i]);
    if (!m) continue;
    const parts = [m[1].replace(ID_RE, '')];
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^#/.test(lines[i + 1])) parts.push(lines[++i].trim());
    const fact = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (fact) out.push(fact);
  }
  return out;
}

/**
 * Move ~/.ouroboros/user.md out of the way: its facts are queued as proposals for the
 * global CLAUDE.md and its profile learnings are archived. Returns how many facts were
 * queued, or null when there was no profile.
 */
export function retireProfile(db, now = Date.now()) {
  const file = path.join(ouroborosDir(), 'user.md');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const facts = profileBullets(text);
  const insert = db.prepare(`
    INSERT INTO candidates (review_id, session_id, project, kind, scope, title, summary, evidence, confidence, outcome, payload, ts)
    VALUES (0, 'migration', NULL, 'global', 'global', ?, ?, ?, 0.7, 'pending', ?, ?)`);
  const archiveDir = path.join(ouroborosDir(), 'archive');
  const date = new Date(now).toISOString().slice(0, 10);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const fact of facts) {
      const item = { op: 'create', kind: 'global', scope: 'global', title: fact.length > 90 ? `${fact.slice(0, 87)}…` : fact, text: fact, confidence: 0.7 };
      insert.run(item.title, fact.slice(0, 1500), 'moved from ~/.ouroboros/user.md (the global profile was retired in v0.12)',
        JSON.stringify({ item, trigger: 'migration', actor: 'background' }), now);
    }
    db.prepare("UPDATE learnings SET status = 'archived', updated_at = ? WHERE kind = 'profile' AND status = 'active'").run(now);
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.renameSync(file, path.join(archiveDir, `${date}-user.md`));
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    throw err;
  }
  return facts.length;
}

/**
 * v0.18: projects are keyed by repository, not by folder. Rows written before are
 * re-keyed once from the folder they recorded (a folder that is gone keeps its key).
 */
export function rekeyProjects(db) {
  const done = db.prepare("SELECT 1 FROM meta WHERE key = 'project_keys'").get();
  if (done) return 0;
  let changed = 0;
  const keyOf = new Map();
  const key = (cwd) => {
    if (!keyOf.has(cwd)) keyOf.set(cwd, fs.existsSync(cwd) ? projectIdFor(cwd) : null);
    return keyOf.get(cwd);
  };
  for (const table of ['sessions', 'candidates', 'changesets']) {
    for (const r of db.prepare(`SELECT DISTINCT cwd, project FROM ${table} WHERE cwd IS NOT NULL AND project IS NOT NULL`).all()) {
      const next = key(r.cwd);
      if (next && next !== r.project) changed += db.prepare(`UPDATE ${table} SET project = ? WHERE cwd = ? AND project = ?`).run(next, r.cwd, r.project).changes;
    }
  }
  changed += db.prepare(`UPDATE notices SET project = (SELECT s.project FROM sessions s WHERE s.id = notices.session_id)
    WHERE project IS NOT NULL AND delivered_at IS NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = notices.session_id)`).run().changes;
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('project_keys', ?)").run(String(Date.now()));
  return changed;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * v0.34: learned skills and rules are named after their topic. Those from before carry
 * "learned-" ("learned-prefs-" for preferences), which says nothing about them, and the name
 * is all Claude sees of a skill when the skill listing is over its budget. Each one
 * Ouroboros created in the user's folder is renamed once: its folder, its name, and every
 * mention in what Ouroboros wrote and in its records (the ledger's texts too, so undo still
 * works). One whose plain name is taken keeps the old one. Returns [{ from, to }].
 */
export function dropLearnedPrefix(db, now = Date.now()) {
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'plain_names'").get()) return [];
  const renamed = [];
  const back = []; // how to put the files back if the records cannot follow
  let failed = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Another session starting now may have done it while this one waited for the lock.
    if (db.prepare("SELECT 1 FROM meta WHERE key = 'plain_names'").get()) { db.exec('ROLLBACK'); return []; }
    const own = db.prepare("SELECT * FROM learnings WHERE status = 'active' AND scope = 'global' AND kind IN ('skill', 'rules') AND origin_session IS NOT 'native' AND name LIKE 'learned-%'").all();
    for (const l of own) {
      const skill = l.kind === 'skill';
      const at = skill ? path.dirname(l.path) : l.path;
      const from = skill ? path.basename(at) : path.basename(at, '.md');
      const to = plainName(from);
      const next = path.join(path.dirname(at), skill ? to : `${to}.md`);
      if (from !== l.name || to === from || !fs.existsSync(l.path) || normalize(path.dirname(at)) !== normalize(path.join(claudeDir(), skill ? 'skills' : 'rules'))) continue;
      if (fs.existsSync(next) || renamed.some((r) => r.to === to)) continue;
      try { fs.renameSync(at, next); } catch { failed = true; continue; } // open in another program: the next session tries again
      back.push(() => fs.renameSync(next, at));
      renamed.push({ from, to, id: l.id, file: skill ? path.join(next, 'SKILL.md') : next });
    }
    if (renamed.length) {
      const names = new Map(renamed.map((r) => [r.from.toLowerCase(), r.to]));
      const re = new RegExp(`(?<![\\w-])(?:${renamed.map((r) => escapeRe(r.from)).sort((a, b) => b.length - a.length).join('|')})(?![\\w-])`, 'gi');
      const plain = (t) => (t === null || t === undefined ? t : String(t).replace(re, (m) => names.get(m.toLowerCase())));
      for (const r of renamed) db.prepare('UPDATE learnings SET name = ?, path = ? WHERE id = ?').run(r.to, r.file, r.id);
      // What Ouroboros wrote may point to a renamed skill, also a line it added to a file of the user's.
      const files = new Set(db.prepare("SELECT path FROM learnings WHERE status = 'active' AND kind IN ('skill', 'rules', 'memory') AND origin_session IS NOT 'native'").all().map((l) => l.path));
      for (const w of db.prepare("SELECT DISTINCT file, after FROM writes WHERE reverted_at IS NULL AND after LIKE '%learned-%'").all()) if (plain(w.after) !== w.after) files.add(plain(w.file));
      const others = [];
      for (const file of files) {
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        if (plain(text) === text) continue;
        fs.writeFileSync(file, plain(text));
        back.push(() => fs.writeFileSync(file, text));
        if (!renamed.some((r) => normalize(r.file) === normalize(file))) others.push(file);
      }
      const columns = {
        writes: ['file', 'before', 'after', 'title', 'why'], events: ['target'], candidates: ['target', 'payload', 'claim', 'repeats'],
        changesets: ['file', 'edits'], findings: ['evidence', 'changes'], repeats: ['file'], map: ['item'],
      };
      for (const [table, list] of Object.entries(columns)) {
        for (const c of list) {
          const rows = db.prepare(`SELECT rowid AS rid, ${c} AS v FROM ${table} WHERE ${c} LIKE '%learned-%'`).all();
          const update = db.prepare(`UPDATE OR REPLACE ${table} SET ${c} = ? WHERE rowid = ?`);
          for (const r of rows) if (plain(r.v) !== r.v) update.run(plain(r.v), r.rid);
        }
      }
      // A change composed against the old text of a renamed file is composed again.
      const base = db.prepare("UPDATE changesets SET status = 'stale', note = 'its file was renamed; composing again' WHERE status = 'pending' AND lower(file) = lower(?)");
      for (const r of renamed) base.run(r.file);
      db.prepare('INSERT INTO notices (ts, session_id, text) VALUES (?, ?, ?)').run(now, 'maintenance',
        `✎ learned skills are now named after their topic: ${renamed.map((r) => `${r.from} → ${r.to}`).join(', ')}${others.length ? `; pointers updated in ${others.join(', ')}` : ''}`);
    }
    if (!failed) db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('plain_names', ?)").run(String(now));
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    for (const f of back.reverse()) try { f(); } catch { /* left as it is */ }
    throw err;
  }
  if (renamed.length) renameInConfig(renamed);
  return renamed.map(({ from, to }) => ({ from, to }));
}

/** `skillPaths` of ~/.ouroboros/config.json names skills too. */
function renameInConfig(renamed) {
  try {
    const conf = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    let changed = false;
    for (const p of Array.isArray(conf.skillPaths) ? conf.skillPaths : []) {
      const r = renamed.find((x) => x.from === p?.skill);
      if (r) { p.skill = r.to; changed = true; }
    }
    if (changed) fs.writeFileSync(settingsFile(), `${JSON.stringify(conf, null, 2)}\n`);
  } catch { /* none, or not readable */ }
}
