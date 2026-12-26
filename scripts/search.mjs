// Search over past conversations (§6.7): what the user and Claude said, the commands that
// ran and the errors they gave, in every session whose transcript Claude Code kept. Full
// text (SQLite FTS5), no model call. The index is a file of its own, next to events.db:
// it can be deleted at any time, and it keeps what it read after Claude Code removes an
// old transcript (30 days by default). Lines that look like a secret are left out.
//
//   node search.mjs search "<words>" [--limit 5] [--project] [--role user|assistant|tool] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
//   node search.mjs show <session> [--around <line>] [--window 8]
//   node search.mjs recent [--limit 10] [--project]
//   node search.mjs index
//   (all accept --data <dir>, --cwd <dir>, --session <the current session>)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { containsSecret } from './curator.mjs';
import { claudeDir, dataDir, projectIdFor } from './paths.mjs';
import { globMatch, loadSettings } from './settings.mjs';
import { isHumanPrompt } from './transcript.mjs';

const SCHEMA_VERSION = 1;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 6000;
const MAX_TOOL = 400;
/** A search waits at most this long for new transcripts to be read; the rest is left to the next run. */
const SEARCH_INDEX_MS = 25_000;

export function openSearch(explicitDir) {
  const dir = dataDir(explicitDir);
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'search.db'));
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  // Turning WAL on does not wait for the timeout when another process is creating the same
  // file (5% of the openings failed with four at once), and it is needed only once.
  for (let tries = 0; ; tries++) {
    try { db.exec('PRAGMA journal_mode = WAL'); break; } catch (err) {
      if (tries >= 100) { db.close(); throw err; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  if (db.prepare('PRAGMA user_version').get().user_version === SCHEMA_VERSION) return db;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) {
      db.exec(`
        DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS fts;
        CREATE TABLE files (
          path TEXT PRIMARY KEY, session_id TEXT NOT NULL, cwd TEXT, project TEXT,
          title TEXT,                 -- the first thing the user typed
          offset INTEGER NOT NULL DEFAULT 0, line INTEGER NOT NULL DEFAULT 0,   -- read up to here
          compacted_line INTEGER,     -- last compaction: what came before is no longer in the session's context
          first_ts INTEGER, last_ts INTEGER
        );
        CREATE INDEX files_session ON files(session_id);
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, line INTEGER NOT NULL, ts INTEGER, role TEXT NOT NULL, text TEXT NOT NULL,
          key TEXT UNIQUE             -- a session forked from another starts with a copy of its messages
        );
        CREATE INDEX messages_session ON messages(session_id, line);
        CREATE VIRTUAL TABLE fts USING fts5(text, content='messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return db;
}

/** Main transcripts (subagents have files of their own, one folder deeper), newest first. */
function transcripts() {
  const root = path.join(claudeDir(), 'projects');
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      try {
        const st = fs.statSync(path.join(dir, f));
        out.push({ file: path.join(dir, f), size: st.size, mtime: st.mtimeMs });
      } catch { /* removed meanwhile */ }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** The text without the lines that look like a secret, clipped. */
function clean(text, max) {
  const t = String(text || '').trim().slice(0, max);
  return containsSecret(t) ? t.split('\n').map((l) => (containsSecret(l) ? '[left out: looks like a secret]' : l)).join('\n') : t;
}

function toolText(c) {
  const i = c.input || {};
  const arg = i.command || i.file_path || i.pattern || i.skill || i.url || i.query || i.description || i.prompt || '';
  return arg ? `${c.name}: ${clean(arg, MAX_TOOL)}` : '';
}

/** What one transcript entry says that is worth finding again: [{ role, text }]. */
export function messagesOf(e) {
  const c = e?.message?.content;
  if (!e || e.isSidechain || e.isMeta) return [];
  if (e.type === 'user') {
    if (isHumanPrompt(e)) return [{ role: 'user', text: clean(typeof c === 'string' ? c : c.filter((x) => x?.type === 'text').map((x) => x.text).join('\n'), MAX_TEXT) }];
    if (!Array.isArray(c)) return [];
    return c.filter((x) => x?.type === 'tool_result' && x.is_error).map((x) => ({
      role: 'tool', text: `error: ${clean(typeof x.content === 'string' ? x.content : (x.content || []).map((y) => y.text || '').join('\n'), MAX_TOOL)}`,
    }));
  }
  if (e.type !== 'assistant' || !Array.isArray(c)) return [];
  const said = c.filter((x) => x?.type === 'text').map((x) => x.text).join('\n').trim();
  return [
    ...(said ? [{ role: 'assistant', text: clean(said, MAX_TEXT) }] : []),
    ...c.filter((x) => x?.type === 'tool_use').map((x) => ({ role: 'tool', text: toolText(x) })),
  ].filter((m) => m.text);
}

/** Whole lines of a file from a byte offset: yields { line, end } (end: offset after it). */
function* linesFrom(file, offset) {
  const fd = fs.openSync(file, 'r');
  try {
    let carry = Buffer.alloc(0);
    let at = offset; // offset of the first byte of `carry`
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, at + carry.length);
      if (!n) return; // an unfinished last line is read when it is complete
      const data = Buffer.concat([carry, buf.subarray(0, n)]);
      let start = 0;
      for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, start)) {
        yield { line: data.toString('utf8', start, nl), end: at + nl + 1 };
        start = nl + 1;
      }
      carry = Buffer.from(data.subarray(start));
      at += start;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Tool results are most of a transcript and only their errors are kept: skip the others unparsed. */
const mayMatter = (l) => l.includes('"type":"assistant"') || (l.includes('"type":"user"') && (!l.includes('"tool_result"') || l.includes('"is_error":true')));

function indexFile(db, t, excluded) {
  const session = path.basename(t.file, '.jsonl');
  const known = db.prepare('SELECT * FROM files WHERE path = ?');
  if (known.get(t.file)?.offset === t.size) return 0;
  const blank = { path: t.file, session_id: session, cwd: null, project: null, title: null, offset: 0, line: 0, compacted_line: null, first_ts: null, last_ts: null };
  const insert = db.prepare('INSERT OR IGNORE INTO messages (session_id, line, ts, role, text, key) VALUES (?, ?, ?, ?, ?, ?)');
  const insertFts = db.prepare('INSERT INTO fts (rowid, text) VALUES (?, ?)');
  let added = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Read again under the lock: the index of a session start and a search may run at once,
    // and the one that waited would go on from where the other had started.
    let f = known.get(t.file) || blank;
    // A file shorter than what was read is another one under the same name.
    if (fs.statSync(t.file).size < f.offset) f = { ...f, offset: 0, line: 0 };
    for (const { line, end } of linesFrom(t.file, f.offset)) {
      f.offset = end;
      const n = f.line++;
      if (!mayMatter(line)) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!f.cwd && e.cwd) {
        f.cwd = e.cwd;
        f.project = projectIdFor(e.cwd);
      }
      if (f.cwd && excluded(f.cwd)) { f.offset = t.size; break; }
      if (e.isCompactSummary) f.compacted_line = n;
      const ts = Date.parse(e.timestamp) || null;
      messagesOf(e).forEach((m, i) => {
        if (m.role === 'user') f.title ||= m.text.replace(/\s+/g, ' ').slice(0, 160);
        const r = insert.run(session, n, ts, m.role, m.text, `${ts || `${session}:${n}`}|${i}|${m.role}|${m.text.slice(0, 80)}`);
        if (!r.changes) return;
        insertFts.run(r.lastInsertRowid, m.text);
        added++;
      });
      if (ts) { f.first_ts ||= ts; f.last_ts = ts; }
    }
    db.prepare(`
      INSERT INTO files (path, session_id, cwd, project, title, offset, line, compacted_line, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET cwd = excluded.cwd, project = excluded.project, title = excluded.title, offset = excluded.offset,
        line = excluded.line, compacted_line = excluded.compacted_line, first_ts = excluded.first_ts, last_ts = excluded.last_ts`)
      .run(f.path, session, f.cwd, f.project, f.title, f.offset, f.line, f.compacted_line, f.first_ts, f.last_ts);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return added;
}

/** Read what the transcripts gained since the last run, newest file first. Returns { files, added, left }. */
export function updateIndex(db, { budgetMs = Infinity } = {}) {
  const { excludeProjects = [] } = loadSettings();
  const excluded = (cwd) => excludeProjects.some((p) => typeof p === 'string' && globMatch(p, cwd));
  const until = Date.now() + budgetMs;
  const out = { files: 0, added: 0, left: 0 };
  for (const t of transcripts()) {
    if (Date.now() > until) { out.left++; continue; }
    const added = indexFile(db, t, excluded);
    out.files++;
    out.added += added;
  }
  return out;
}

/** The words of a query as FTS5 terms; "quoted text" stays together, a final * matches the start of a word. */
export function ftsTerms(query) {
  const out = [];
  for (const m of String(query || '').matchAll(/"([^"]+)"|(\S+)/g)) {
    const words = (m[1] ?? m[2]).split(/[^\p{L}\p{N}_*]+/u).filter((w) => /[\p{L}\p{N}]/u.test(w));
    if (!words.length) continue;
    const prefix = words.at(-1).endsWith('*') ? '*' : '';
    out.push(`"${words.map((w) => w.replace(/\*/g, '')).join(' ')}"${prefix}`);
  }
  return out;
}

const DAY = 86_400_000;

/** Sessions that speak of `query`, best first, with the passages that matched. */
export function search(db, query, { limit = 5, cwd = null, project = false, role = null, since = null, until = null, session = null } = {}) {
  const terms = ftsTerms(query);
  if (!terms.length) return [];
  const here = cwd ? projectIdFor(cwd) : null;
  const where = ['fts MATCH ?'];
  const args = [];
  if (role) { where.push('m.role = ?'); args.push(role); }
  if (since) { where.push('m.ts >= ?'); args.push(since); }
  if (until) { where.push('m.ts < ?'); args.push(until); }
  if (project && here) { where.push('f.project = ?'); args.push(here); }
  // Of the current session, only what a compaction took out of its context.
  if (session) { where.push('(m.session_id <> ? OR m.line < COALESCE(f.compacted_line, 0))'); args.push(session); }
  const run = (match) => db.prepare(`
    SELECT m.id, m.session_id, m.line, m.ts, m.role, snippet(fts, 0, '**', '**', ' … ', 40) snip, bm25(fts) score,
      f.project, f.cwd, f.title, f.first_ts, f.last_ts
    FROM fts JOIN messages m ON m.id = fts.rowid JOIN files f ON f.session_id = m.session_id
    WHERE ${where.join(' AND ')} ORDER BY score LIMIT 400`).all(match, ...args);
  const sessions = new Map();
  // Every word first; then any of them, for what is still missing.
  for (const [match, weight] of terms.length > 1 ? [[terms.join(' AND '), 1], [terms.join(' OR '), 0.35]] : [[terms[0], 1]]) {
    for (const r of run(match)) {
      let s = sessions.get(r.session_id);
      if (!s) {
        s = { session: r.session_id, project: r.project, cwd: r.cwd, title: r.title, from: r.first_ts, to: r.last_ts, score: 0, hits: [] };
        sessions.set(r.session_id, s);
      }
      if (s.hits.some((h) => h.line === r.line)) continue;
      // What people said weighs more than a command line; a second hit adds less than the first.
      s.score += (-r.score * weight * (r.role === 'tool' ? 0.5 : 1)) / (1 + s.hits.length);
      s.hits.push({ line: r.line, ts: r.ts, role: r.role, text: r.snip.replace(/\s+/g, ' ') });
    }
    if (sessions.size >= limit) break;
  }
  const age = (s) => Math.max(0, Date.now() - (s.to || 0)) / DAY;
  for (const s of sessions.values()) s.score *= (here && s.project === here ? 1.5 : 1) * (1 + 0.5 / (1 + age(s) / 14));
  return [...sessions.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((s) => ({ ...s, more: Math.max(0, s.hits.length - 4), hits: s.hits.slice(0, 4) }));
}

/** Messages of a session around a line (or from its start). `id` may be the start of a session id. */
export function show(db, id, { around = null, window = 8 } = {}) {
  const f = db.prepare('SELECT * FROM files WHERE session_id = ? OR session_id LIKE ? ORDER BY last_ts DESC').get(id, `${String(id).replace(/[%_]/g, '')}%`);
  if (!f) return null;
  const get = (op, order) => db.prepare(`SELECT line, ts, role, text FROM messages WHERE session_id = ? AND line ${op} ? ORDER BY line ${order}, id ${order} LIMIT ?`);
  const rows = around === null ? get('>=', 'ASC').all(f.session_id, 0, window * 2)
    : [...get('<', 'DESC').all(f.session_id, around, window).reverse(), ...get('>=', 'ASC').all(f.session_id, around, window + 1)];
  return { session: f.session_id, cwd: f.cwd, title: f.title, from: f.first_ts, to: f.last_ts, messages: rows };
}

export function recent(db, { limit = 10, cwd = null, project = false, session = null } = {}) {
  const here = project && cwd ? projectIdFor(cwd) : null;
  return db.prepare(`SELECT session_id session, cwd, title, first_ts "from", last_ts "to" FROM files
    WHERE title IS NOT NULL AND (? IS NULL OR project = ?) AND session_id IS NOT ? ORDER BY last_ts DESC LIMIT ?`).all(here, here, session, limit);
}

// ---------- command line ----------

const day = (ts) => (ts ? new Date(ts).toLocaleDateString('sv-SE') : '?');
const heading = (s) => `${s.session.slice(0, 8)} · ${day(s.from)}${day(s.to) === day(s.from) ? '' : ` to ${day(s.to)}`} · ${s.cwd || '?'}\n  started with: ${s.title || '(nothing typed)'}`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { args._.push(argv[i]); continue; }
    const key = argv[i].slice(2);
    if (key === 'project' || argv[i + 1] === undefined || argv[i + 1].startsWith('--')) args[key] = true;
    else args[key] = argv[++i];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = args._;
  const db = openSearch(args.data);
  const count = (v, fallback) => Math.min(50, Math.max(1, Math.trunc(Number(v)) || fallback));
  const at = (v, add = 0) => (typeof v === 'string' && !Number.isNaN(Date.parse(`${v}T00:00:00`)) ? Date.parse(`${v}T00:00:00`) + add : null);
  const base = { cwd: typeof args.cwd === 'string' ? args.cwd : process.cwd(), project: !!args.project, session: typeof args.session === 'string' ? args.session : null };
  try {
    const state = updateIndex(db, { budgetMs: cmd === 'index' ? Infinity : SEARCH_INDEX_MS });
    if (cmd === 'index') console.log(`${state.files} transcripts read, ${state.added} messages added`);
    else if (cmd === 'show') {
      const s = show(db, rest[0] || '', { around: args.around === undefined ? null : Number(args.around) || 0, window: count(args.window, 8) });
      if (!s) console.log(`no session ${rest[0] || ''}`);
      else console.log(`${heading(s)}\n\n${s.messages.map((m) => `[${m.line}] ${m.role}: ${m.text.length > 1500 ? `${m.text.slice(0, 1500)}…` : m.text}`).join('\n\n')}`);
    } else if (cmd === 'recent') {
      console.log(recent(db, { ...base, limit: count(args.limit, 10) }).map(heading).join('\n') || 'no past session');
    } else if (cmd === 'search' && rest.length) {
      const found = search(db, rest.join(' '), { ...base, limit: count(args.limit, 5), role: ['user', 'assistant', 'tool'].includes(args.role) ? args.role : null, since: at(args.since), until: at(args.until, DAY) });
      console.log(found.map((s) => `${heading(s)}\n${s.hits.map((h) => `  [${h.line}] ${day(h.ts)} ${h.role}: ${h.text}`).join('\n')}${s.more ? `\n  (+${s.more} more)` : ''}`).join('\n\n') || 'nothing found: try fewer or other words, the other language, or a word* prefix');
    } else {
      console.log('usage: search.mjs search "<words>" | show <session> [--around <line>] | recent | index');
      process.exitCode = 1;
    }
    if (state.left) console.log(`\n(${state.left} older transcripts not read yet: run the same command again to go on)`);
  } finally {
    db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
