// v0.30: the Home page's data (lessons by day, sessions that used one, what nothing uses,
// what the reviews yield) and the self-hosted font.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86_400_000;
let base;
let db;
let api;
let createApi;

const skillFile = (name) => path.join(base, 'claude', 'skills', name, 'SKILL.md');

function skill(name, { age = 0, front = '' } = {}) {
  fs.mkdirSync(path.dirname(skillFile(name)), { recursive: true });
  fs.writeFileSync(skillFile(name), `---\nname: ${name}\ndescription: Steps for ${name}. Use when doing ${name}.\n${front}---\n\nSteps.\n`);
  const t = new Date(Date.now() - age * DAY);
  fs.utimesSync(skillFile(name), t, t);
}

function session(id, daysAgo, { uses = [], control = 0 } = {}) {
  const at = Date.now() - daysAgo * DAY;
  db.prepare('INSERT INTO sessions (id, project, cwd, started_at, turns, control) VALUES (?, ?, ?, ?, 5, ?)').run(id, 'p', base, at, control);
  for (const name of uses) db.prepare("INSERT INTO events (session_id, ts, kind, target) VALUES (?, ?, 'skill_used', ?)").run(id, at + 1000, name);
}

let batch = 0;
/** A lesson written to `file`: a learning (once per file) and its ledger row. */
function lesson(title, file, daysAgo, { sid = 's', actor = 'background', op = 'patch', undone = false, origin = 'native' } = {}) {
  const ts = Date.now() - daysAgo * DAY;
  const id = `lrn_${file}`;
  db.prepare("INSERT OR IGNORE INTO learnings (id, kind, scope, name, title, path, status, origin_session, created_at, updated_at) VALUES (?, 'skill', 'global', ?, ?, ?, 'active', ?, ?, ?)")
    .run(id, path.basename(path.dirname(file)), title, file, origin, ts, ts);
  db.prepare('INSERT INTO writes (batch, learning_id, ts, op, actor, session_id, file, before, after, title, why, reverted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(`b${++batch}`, id, ts, op, actor, sid, file, 'a', 'b', title, 'The user said so.', undone ? ts + 1 : null);
}

const home = (days = 30) => api('home', new URLSearchParams({ days: String(days) }));

before(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ouroboros-v030-')));
  process.env.HOME = path.join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.CLAUDE_CONFIG_DIR = path.join(base, 'claude');
  process.env.OUROBOROS_HOME = path.join(base, 'ouroboros');
  process.env.CLAUDE_PLUGIN_DATA = path.join(base, 'data');
  db = (await import('../scripts/db.mjs')).openDb();
  ({ createApi } = await import('../dashboard/api.mjs'));
});
after(() => { db.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
beforeEach(() => {
  for (const t of ['sessions', 'events', 'reviews', 'learnings', 'writes']) db.exec(`DELETE FROM ${t}`);
  fs.rmSync(path.join(base, 'claude'), { recursive: true, force: true });
  // The inventory is cached per API instance.
  api = createApi(db);
});

test('a lesson written to several files is one lesson; an undone one is none', () => {
  for (const n of ['deploy', 'release', 'review']) skill(n);
  lesson('Run the migration first', skillFile('deploy'), 2);
  lesson('Run the migration first', skillFile('release'), 2);
  lesson('Ask before a rollback', skillFile('deploy'), 1);
  lesson('Never mind', skillFile('review'), 1, { undone: true });
  lesson('Too old', skillFile('review'), 45);
  const d = home();
  assert.equal(d.saved, 2);
  assert.equal(d.undone, 1);
  assert.deepEqual(d.lessons.map((l) => l.title), ['Ask before a rollback', 'Run the migration first']);
  assert.deepEqual(d.lessons[1].places.sort(), ['deploy', 'release']);
  assert.equal(d.series.length, 30);
  assert.equal(d.series.reduce((n, x) => n + x.saved, 0), 2);
  assert.equal(d.skills.find((x) => x.name === 'deploy').lessons, 2);
});

test('a session counts as using a lesson only after it was written, the user’s own skills included', () => {
  skill('deploy');
  skill('untouched');
  lesson('Run the migration first', skillFile('deploy'), 5);
  session('before', 8, { uses: ['deploy'] });
  session('after', 3, { uses: ['deploy'] });
  session('other', 2, { uses: ['untouched'] });
  session('control', 1, { uses: ['deploy'], control: 1 });
  const d = home();
  assert.equal(d.sessions, 3);
  assert.equal(d.used, 1);
  assert.equal(d.series.reduce((n, x) => n + x.used, 0), 1);
  // Uses of a skill are all its uses.
  assert.equal(d.skills.find((x) => x.name === 'deploy').sessions, 2);
});

test('not used: old, unopened and callable by Claude; nothing is claimed before 30 days of watching', () => {
  skill('stale', { age: 60 });
  skill('fresh', { age: 3 });
  skill('used', { age: 60 });
  skill('typed-only', { age: 60, front: 'disable-model-invocation: true\n' });
  session('recent', 5, { uses: ['used'] });
  assert.equal(home().idle, null);
  session('first', 40);
  api = createApi(db);
  const { idle } = home();
  assert.deepEqual(idle.rows.map((r) => r.name), ['stale']);
  assert.equal(idle.rows[0].archive, null, 'only what Ouroboros created can be archived');
  lesson('Learned long ago', skillFile('stale'), 60, { origin: 'some-session', op: 'create' });
  assert.equal(home().idle.rows[0].archive, `lrn_${skillFile('stale')}`);
});

test('review yield: each lesson goes to the review that wrote it, and the costs add up', () => {
  skill('deploy');
  const review = (sid, mode, daysAgo, usd, status = 'ok') => db.prepare('INSERT INTO reviews (session_id, mode, trigger, status, cost_usd, ts) VALUES (?, ?, ?, ?, ?, ?)').run(sid, mode, 'x', status, usd, Date.now() - daysAgo * DAY);
  review('a', 'fork', 3, 0.5);
  lesson('From the copy', skillFile('deploy'), 2.9, { sid: 'a' });
  review('a', 'background', 2, 0.1);
  lesson('From the end of the session', skillFile('deploy'), 1.9, { sid: 'a' });
  review('b', 'background', 1, 0, 'skipped');
  review('b', 'corrections', 1, 0.2);
  lesson('You asked for it', skillFile('deploy'), 1, { sid: 'b', actor: 'requested' });
  lesson('In the session', skillFile('deploy'), 1, { sid: 'b', actor: 'inloop' });
  const y = home().yield;
  const row = (id) => y.rows.find((r) => r.id === id);
  assert.deepEqual([row('fork').reviews, row('fork').lessons], [1, 1]);
  assert.deepEqual([row('background').reviews, row('background').lessons], [1, 1]);
  assert.equal(row('requested').lessons, 1);
  assert.equal(row('requested').reviews, null);
  assert.equal(row('inloop').lessons, 1);
  assert.equal(row('approved'), undefined);
  assert.ok(Math.abs(y.usd - 0.8) < 1e-9);
  assert.ok(Math.abs(y.otherUsd - 0.2) < 1e-9);
  assert.ok(Math.abs(y.perLesson - 0.2) < 1e-9);
});

test('an empty install has a Home', () => {
  const d = home(7);
  assert.equal(d.series.length, 7);
  assert.deepEqual([d.saved, d.used, d.sessions, d.idle, d.yield.perLesson], [0, 0, 0, null, null]);
});

test('the font ships with the plugin, with its license, and no page asks another origin', () => {
  const pub = path.join(root, 'dashboard', 'public');
  assert.equal(fs.readFileSync(path.join(pub, 'geist.woff2')).subarray(0, 4).toString(), 'wOF2');
  assert.match(fs.readFileSync(path.join(pub, 'geist-OFL.txt'), 'utf8'), /SIL Open Font License/i);
  for (const f of ['index.html', 'style.css']) assert.doesNotMatch(fs.readFileSync(path.join(pub, f), 'utf8').replace(/http:\/\/www\.w3\.org\/2000\/svg/g, ''), /(?:src|href|url)\s*[=(]\s*["']?https?:/);
});
