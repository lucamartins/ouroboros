// v0.28: the skill reminder sees what the shell writes, the background copy runs while
// subagents do and skips a session on another Claude Code version, and saved rules the
// user had to repeat are the figure that judges learning.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(root, 'test', 'fixtures');
const DAY = 86_400_000;
let base;
let proj;
let db;
let use;
let fork;
let repeats;
let api;

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ouroboros-v028-'));
  process.env.HOME = path.join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.CLAUDE_CONFIG_DIR = path.join(base, 'claude');
  process.env.OUROBOROS_HOME = path.join(base, 'ouroboros');
  process.env.CLAUDE_PLUGIN_DATA = path.join(base, 'data');
  process.env.CLAUDE_PLUGIN_OPTION_FORK_REVIEW = 'true';
  process.env.CLAUDE_PLUGIN_OPTION_SKILL_REMINDERS = 'true';
  proj = path.join(base, 'web');
  const skill = path.join(proj, '.claude', 'skills', 'front', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '---\nname: front\ndescription: Screens.\npaths:\n  - "src/**"\n---\n\n# Front\n');
  use = await import('../scripts/skill-use.mjs');
  fork = await import('../scripts/fork-review.mjs');
  repeats = await import('../scripts/repeats.mjs');
  db = (await import('../scripts/db.mjs')).openDb();
  api = (await import('../dashboard/api.mjs')).createApi(db);
});
after(() => { db.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
beforeEach(() => { for (const t of ['sessions', 'events', 'reviews', 'corrections', 'candidates', 'learnings', 'writes', 'repeats', 'meta', 'errors']) db.exec(`DELETE FROM ${t}`); });

const fake = (name) => { process.env.OUROBOROS_CLAUDE_CMD = JSON.stringify([process.execPath, path.join(fixtures, name)]); };

test('the files a shell command writes are read from its text', () => {
  const cwd = path.resolve(base, 'repo');
  const w = (command) => use.filesWritten(command, cwd).map((f) => path.relative(cwd, f).replace(/\\/g, '/')).sort();
  assert.deepEqual(w('cat > src/a.ts <<\'EOF\'\nimport x from "y/z.js"; // > not/this.ts\nEOF\necho ok >> log.txt'), ['log.txt', 'src/a.ts']);
  assert.deepEqual(w('cd src && sed -i "s/a > b/c/" lib/b.ts lib/c.ts'), ['src/lib/b.ts', 'src/lib/c.ts']);
  assert.deepEqual(w('cd src; f="app/(main)/[id]/page.tsx"; sed -i \'s/x/y/\' "$f"'), ['src/app/(main)/[id]/page.tsx']);
  assert.deepEqual(w('D=src/lib\necho 1 > "$D"/n.ts'), ['src/lib/n.ts']);
  assert.deepEqual(w("python - <<'E'\np='src/m.py'\ns=open(p).read()\nopen(p,'w').write(s)\nE"), ['src/m.py']);
  assert.deepEqual(w('node -e "require(\'fs\').writeFileSync(\'src/n.js\', \'1\')"'), ['src/n.js']);
  assert.deepEqual(w('cp /tmp/x.ts src/x.ts && echo a | tee src/t.txt'), ['src/t.txt', 'src/x.ts']);
  assert.deepEqual(w("Set-Content -Encoding utf8 src/p.ts 'a'"), ['src/p.ts']);
  // Reading, and what cannot be resolved, is not a write.
  for (const c of ['cat src/a.ts | grep "x" 2>/dev/null', 'npm test 2>&1', "sed -n '1,5p' src/a.ts", 'echo a > $UNKNOWN/b.ts', "python - <<'E'\nprint(open('src/a.py').read())\nE", '', undefined]) assert.deepEqual(w(c), [], String(c));
});

function hook(event, input) {
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(root, 'scripts', 'hook.mjs'), event], {
    input: JSON.stringify({ session_id: 's1', cwd: proj, hook_event_name: event, ...input }), env: process.env, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('a shell write to a file a skill owns gets the reminder, once', () => {
  const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(hook('PreToolUse', bash('cat src/a.ts')), '');
  assert.equal(hook('PreToolUse', bash('echo 1 > notes.txt')), '');
  const out = JSON.parse(hook('PreToolUse', bash('echo 1 > src/a.ts'))).hookSpecificOutput;
  assert.match(out.additionalContext, /`front`.*a\.ts/);
  assert.equal(out.permissionDecision, undefined);
  assert.equal(hook('PreToolUse', bash('echo 1 > src/b.ts')), '');
  assert.equal(JSON.parse(db.prepare("SELECT payload FROM events WHERE kind = 'skill_reminded'").get().payload).tool, 'Bash');
  const { hooks } = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  assert.match(hooks.PreToolUse[0].matcher, /Bash\|PowerShell/);
});

function session(id, over = {}) {
  const s = { project: 'p', cwd: proj, transcript_path: null, started_at: Date.now(), turns: 0, own_tool_calls: 0, control: 0, ...over };
  db.prepare('INSERT INTO sessions (id, project, cwd, transcript_path, started_at, last_event_at, turns, own_tool_calls, control) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, s.project, s.cwd, s.transcript_path, s.started_at, s.started_at, s.turns, s.own_tool_calls, s.control);
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
}

function transcript(name, typed, version = '2.1.358') {
  const file = path.join(base, `${name}.jsonl`);
  const lines = Array.from({ length: typed }, (_, i) => [
    { type: 'user', uuid: `u${i}`, version, message: { role: 'user', content: `do step ${i}` } },
    { type: 'assistant', uuid: `a${i}`, version, effort: 'high', message: { id: `m${i}`, model: 'claude-opus-5-6', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ]).flat();
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return file;
}

test('the background copy starts while subagents run; only the session’s own calls and typed turns count', () => {
  fake('fake-fork.mjs');
  const t = transcript('t1', 3);
  session('s1', { transcript_path: t, turns: 12 });
  const stop = () => hook('Stop', { transcript_path: t, background_tasks: [{ id: 'a1' }] });
  const requested = () => db.prepare("SELECT target FROM events WHERE kind = 'fork_requested'").all().map((e) => e.target);
  stop();
  assert.deepEqual(requested(), [], '12 prompts, 3 of them typed');
  hook('PostToolUse', { tool_name: 'Read', tool_input: {}, agent_id: 'sub' });
  hook('PostToolUse', { tool_name: 'Read', tool_input: {} });
  assert.deepEqual({ ...db.prepare("SELECT tool_calls, own_tool_calls FROM sessions WHERE id = 's1'").get() }, { tool_calls: 2, own_tool_calls: 1 });
  db.exec("UPDATE sessions SET own_tool_calls = 100 WHERE id = 's1'");
  stop();
  assert.deepEqual(requested(), ['tools']);
  // Let the detached worker finish before the next test clears the tables.
  const end = Date.now() + 15_000;
  while (!db.prepare("SELECT 1 FROM reviews WHERE mode = 'fork'").get() && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  assert.equal(db.prepare("SELECT status FROM reviews WHERE mode = 'fork'").get().status, 'ok');
});

test('a session on another Claude Code version is left to the end-of-session review', async () => {
  fake('fake-fork.mjs');
  session('s2', { transcript_path: transcript('t2', 2, '2.1.354') });
  assert.equal(await fork.forkReview(db, 's2'), 'version');
  const r = db.prepare("SELECT status, detail, cost_usd FROM reviews WHERE mode = 'fork'").get();
  assert.equal(r.status, 'skipped');
  assert.match(r.detail, /2\.1\.354.*2\.1\.358/);
  assert.equal(r.cost_usd, 0);
  assert.equal(db.prepare("SELECT review_cursor c FROM sessions WHERE id = 's2'").get().c || 0, 0);
});

/** A learning with one ledger entry per title. */
function rule(id, titles, ts, over = {}) {
  const file = path.join(base, `${id}.md`);
  db.prepare("INSERT INTO learnings (id, kind, scope, project, name, title, path, status, created_at, updated_at) VALUES (?, 'skill', 'global', ?, ?, ?, ?, ?, ?, ?)")
    .run(id, over.project ?? null, id, titles[0], file, over.status || 'active', ts, ts);
  for (const t of titles) db.prepare("INSERT INTO writes (batch, learning_id, ts, op, actor, file, title, reverted_at) VALUES (?, ?, ?, 'patch', 'inloop', ?, ?, ?)").run(`${id}-${t}`, id, ts, file, t, over.reverted ?? null);
}

function measured(s, quotes, turns = 10) {
  const id = Number(db.prepare("INSERT INTO reviews (session_id, mode, status, instrument, turns_reviewed, corrections, session_started_at, ts) VALUES (?, 'corrections', 'ok', 'corrections', ?, ?, ?, ?)")
    .run(s.id, turns, quotes.length, s.started_at, Date.now()).lastInsertRowid);
  for (const q of quotes) db.prepare("INSERT INTO corrections (review_id, session_id, quote, kind, ts) VALUES (?, ?, ?, 'explicit', 0)").run(id, s.id, q);
  return id;
}

test('only rules saved before the session, still active, count as repeated', async () => {
  fake('fake-claude.mjs');
  const now = Date.now();
  rule('l1', ['Use pnpm', 'Update the changelog page'], now - 9 * DAY);
  rule('l2', ['Undone tabs'], now - 9 * DAY, { reverted: 1 });
  rule('l3', ['Archived spaces'], now - 9 * DAY, { status: 'archived' });
  rule('l4', ['Late lint'], now);
  const s = session('r1', { started_at: now - DAY });
  assert.deepEqual(repeats.rulesBefore(db, s).map((r) => r.title).sort(), ['Update the changelog page', 'Use pnpm']);
  const id = measured(s, ['de novo, a página SAYS:changelog', 'this screen is crowded', 'SAYS:lint']);
  assert.equal(await repeats.checkRepeats(db, s, id, db.prepare('SELECT quote FROM corrections ORDER BY id').all(), { model: 'haiku', trigger: 'session_end' }), 1);
  assert.equal(db.prepare('SELECT repeats n FROM reviews WHERE id = ?').get(id).n, 1);
  const row = db.prepare('SELECT * FROM repeats').get();
  assert.deepEqual([row.learning_id, row.rule, row.source], ['l1', 'Update the changelog page', 'check']);
  assert.ok(db.prepare("SELECT cost_usd c FROM reviews WHERE mode = 'repeats'").get().c > 0, 'its cost is in the budget');
});

test('a rewording is suggested when the same rule is repeated twice, not when two rules of one file are', () => {
  rule('l1', ['Use pnpm', 'Update the changelog page'], 1);
  const say = (sid, title, extra = {}) => repeats.recordRepeat(db, { id: sid, project: 'p', cwd: proj }, { learningId: 'l1', rule: title, source: 'check', ...extra });
  const suggested = () => db.prepare("SELECT title FROM candidates WHERE outcome = 'suggested'").all().map((c) => c.title);
  assert.equal(say('a', 'Use pnpm'), true);
  assert.equal(say('a', 'Use pnpm'), false, 'once per session');
  say('b', 'Update the changelog page');
  assert.deepEqual(suggested(), []);
  say('c', 'Use pnpm');
  say('d', 'Use pnpm');
  assert.deepEqual(suggested(), ['Saved but repeated: Use pnpm']);
  assert.equal(db.prepare("SELECT misses FROM learnings WHERE id = 'l1'").get().misses, 4);
  say('e', 'Update the changelog page', { suggest: false });
  assert.equal(suggested().length, 1, 'a backfill of the past suggests nothing');
});

test('the background copy records a repeated rule Ouroboros did not write', async () => {
  fake('fake-fork.mjs');
  session('s3', { transcript_path: transcript('t3', 2) });
  process.env.OUROBOROS_FAKE_FORK = JSON.stringify({ items: [], repeated: [{ file: path.join(base, 'CLAUDE.md'), quote: 'I said ready, not draft', loaded: true }] });
  assert.equal(await fork.forkReview(db, 's3'), 'ok');
  delete process.env.OUROBOROS_FAKE_FORK;
  const r = db.prepare('SELECT * FROM repeats').get();
  assert.deepEqual([r.learning_id, r.rule, r.loaded, r.source], [null, 'CLAUDE.md', 1, 'fork']);
});

test('the backfill checks what was measured before, and a failed check stays unchecked', async () => {
  const now = Date.now();
  rule('l1', ['Use pnpm'], now - 9 * DAY);
  const a = measured(session('b1', { started_at: now - DAY }), ['SAYS:pnpm']);
  process.env.OUROBOROS_CLAUDE_CMD = JSON.stringify([process.execPath, '-e', 'process.exit(1)']);
  assert.deepEqual(await repeats.backfillRepeats(db), { checked: 0, repeats: 0, failed: 1, stopped: null });
  assert.equal(db.prepare('SELECT repeats n FROM reviews WHERE id = ?').get(a).n, null);
  fake('fake-claude.mjs');
  assert.deepEqual(await repeats.backfillRepeats(db, { dryRun: true }), { pending: 1 });
  assert.deepEqual(await repeats.backfillRepeats(db), { checked: 1, repeats: 1, failed: 0, stopped: null });
  assert.deepEqual(await repeats.backfillRepeats(db, { dryRun: true }), { pending: 0 });
});

test('the dashboard sets the period against the one before, on checked sessions only', () => {
  const now = Date.now();
  rule('l1', ['Use pnpm'], now - 90 * DAY);
  const add = (id, at, turns, n, over = {}) => {
    const s = session(id, { started_at: at, ...over });
    const r = measured(s, [], turns);
    db.prepare('UPDATE reviews SET repeats = ? WHERE id = ?').run(n, r);
    if (n) repeats.recordRepeat(db, s, { learningId: 'l1', rule: 'Use pnpm', quote: 'pnpm!', source: 'check' });
  };
  const get = () => api('repeated', new URLSearchParams({ days: '30' }));
  assert.equal(get().verdict.state, 'waiting');
  add('n1', now - 2 * DAY, 1000, 5);
  add('n2', now - 3 * DAY, 100, null);
  add('n3', now - 3 * DAY, 100, 50, { control: 1 });
  let r = get();
  assert.deepEqual([r.now.turns, r.now.count, r.now.rate, r.unchecked], [1000, 5, 0.5, 1]);
  assert.equal(r.verdict.state, 'short');
  assert.match(r.verdict.text, /1 measured session was not checked yet/);
  add('p1', now - 40 * DAY, 1000, 60);
  r = get();
  assert.equal(r.verdict.state, 'lower');
  assert.match(r.verdict.text, /^You repeat saved rules 5\.5 fewer times/);
  assert.deepEqual(r.rows.map((x) => [x.rule, x.sessions, x.quote]), [['Use pnpm', 1, 'pnpm!']], 'control sessions and the earlier period are not listed');
});
