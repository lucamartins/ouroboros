// v0.29: a skill is recognized by its real path, support files of a skill, search over past
// conversations, and the repeats verdict compares only comparable periods.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86_400_000;
let base;
let db;
let curator;
let knowledge;
let searchApi;
let api;
let repo; // the skill's own repository
let linked; // the same skill as Claude Code lists it

before(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ouroboros-v029-')));
  process.env.HOME = path.join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.CLAUDE_CONFIG_DIR = path.join(base, 'claude');
  process.env.OUROBOROS_HOME = path.join(base, 'ouroboros');
  process.env.CLAUDE_PLUGIN_DATA = path.join(base, 'data');
  curator = await import('../scripts/curator.mjs');
  knowledge = await import('../scripts/knowledge.mjs');
  searchApi = await import('../scripts/search.mjs');
  db = (await import('../scripts/db.mjs')).openDb();
  api = (await import('../dashboard/api.mjs')).createApi(db);
});
after(() => { db.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
beforeEach(() => {
  for (const t of ['sessions', 'reviews', 'learnings', 'writes', 'repeats', 'candidates', 'changesets', 'meta']) db.exec(`DELETE FROM ${t}`);
  for (const d of ['claude', 'my-skills']) fs.rmSync(path.join(base, d), { recursive: true, force: true });
  repo = path.join(base, 'my-skills', 'deploy');
  linked = path.join(base, 'claude', 'skills', 'deploy');
  fs.mkdirSync(path.join(repo, 'reference'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'SKILL.md'), '---\nname: deploy\ndescription: How to deploy.\n---\n\n# Deploy\n\n- Run the script.\n');
  fs.writeFileSync(path.join(repo, 'reference', 'hosts.md'), '# Hosts\n\n- One host.\n');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.symlinkSync(repo, linked, process.platform === 'win32' ? 'junction' : 'dir');
});

const apply = (items, opts = {}) => curator.apply(db, { cwd: base, items }, { actor: 'background', autonomy: 'full', ...opts });
const read = (...p) => fs.readFileSync(path.join(repo, ...p), 'utf8');

test('a skill named by the path of its own repository is patched, under the path Claude Code loads', () => {
  assert.equal(knowledge.knowledgeKind(path.join(repo, 'SKILL.md')), 'skill');
  assert.equal(knowledge.knowledgeKind(path.join(repo, 'reference', 'hosts.md')), 'skill');
  assert.equal(knowledge.knowledgeKind(path.join(base, 'my-skills', 'README.md')), 'source');
  const patch = (file, old, next) => apply([{ op: 'patch', target: file, old, new: next, title: 't', confidence: 0.8 }])[0];
  const a = patch(path.join(repo, 'SKILL.md'), '- Run the script.', '- Run the linter, then the script.');
  const b = patch(path.join(linked, 'SKILL.md'), '# Deploy\n', '# Deploy\n\nFrom main only.\n');
  assert.deepEqual([a.status, b.status], ['patched', 'patched']);
  assert.equal(a.id, b.id, 'one record for the two names');
  assert.equal(a.path, path.join(linked, 'SKILL.md'));
  assert.equal(patch(path.join(repo, 'reference', 'hosts.md'), '- One host.', '- Two hosts.').status, 'patched');
  assert.match(read('SKILL.md'), /From main only[\s\S]*Run the linter/);
});

test('a file of an installed plugin is not changed: its next update would undo it', () => {
  const file = path.join(base, 'claude', 'plugins', 'cache', 'x', 'skills', 'a', 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# A\n\n- One line.\n');
  const [r] = apply([{ op: 'patch', target: file, old: '- One line.', new: '- Two lines.', title: 't' }]);
  assert.equal(r.status, 'rejected');
  assert.match(r.reason, /plugin/);
});

const support = (over = {}) => ({ op: 'write_file', skill: repo, file: 'references/rollback.md', content: '# Rollback\n\n1. Redeploy the last tag.', title: 'How to roll back', why: 'w', confidence: 0.8, ...over });

test('a support file is written with a pointer in SKILL.md, once, and undone whole', () => {
  const [r] = apply([support()]);
  assert.equal(r.status, 'patched');
  assert.equal(read('references', 'rollback.md'), '# Rollback\n\n1. Redeploy the last tag.\n');
  assert.match(read('SKILL.md'), /## Support files\n\n- `references\/rollback\.md`: How to roll back\n$/);
  apply([support({ content: '# Rollback\n\n1. Redeploy the last good tag.' })]);
  assert.equal(read('SKILL.md').split('references/rollback.md').length, 2);
  curator.undo(db, { last: true });
  curator.undo(db, { last: true });
  assert.equal(fs.existsSync(path.join(repo, 'references')), false);
  assert.doesNotMatch(read('SKILL.md'), /Support files/);
});

test('a support file stays inside the skill, holds no secret and does not drop what was there', () => {
  const why = (over) => { const [r] = apply([support(over)]); assert.equal(r.status, 'rejected', JSON.stringify(over)); return r.reason; };
  for (const file of ['../x.md', 'references/../../x.md', 'SKILL.md', 'notes.md', 'scripts/run.exe', 'references/.env.md', '/etc/x.md']) assert.match(why({ file }), /not a support file/);
  assert.match(why({ skill: path.join(base, 'nowhere') }), /skill not found/);
  assert.match(why({ content: `Use ghp_${'a1B2'.repeat(9)}` }), /secret/);
  apply([support({ content: 'A long line of what is known.\n'.repeat(60) })]);
  assert.match(why({ content: 'Short.' }), /drop most/);
  const out = path.join(base, 'outside');
  fs.mkdirSync(out, { recursive: true });
  fs.symlinkSync(out, path.join(repo, 'scripts'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(why({ file: 'scripts/check.py', content: 'print(1)' }), /outside the skill/);
});

test('below full autonomy a support file of the user’s skill waits, and is written when approved', () => {
  const [r] = apply([support()], { autonomy: 'auto' });
  assert.equal(r.status, 'queued');
  assert.equal(fs.existsSync(path.join(repo, 'references')), false);
  assert.equal(curator.decideQueued(db, r.candidateId, true).status, 'patched');
  assert.match(read('references', 'rollback.md'), /Redeploy/);
});

test('archiving a skill Ouroboros created takes its support files along, never a file of the user', () => {
  const [made] = apply([{ op: 'create', kind: 'skill', scope: 'global', name: 'zip', title: 'Zip for Linux', description: 'Build a zip.', body: 'Steps.', confidence: 0.8 }]);
  const dir = path.dirname(made.path);
  apply([support({ skill: dir, file: 'scripts/zip.py', content: 'print(1)' })]);
  fs.writeFileSync(path.join(dir, 'mine.txt'), 'x');
  assert.match(curator.forget(db, { match: made.id }).reason, /mine\.txt/);
  assert.ok(fs.existsSync(path.join(dir, 'scripts', 'zip.py')));
  fs.rmSync(path.join(dir, 'mine.txt'));
  assert.equal(curator.forget(db, { match: made.id }).status, 'archived');
  assert.equal(fs.existsSync(dir), false);
  curator.undo(db, { last: true });
  assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'zip.py'), 'utf8'), 'print(1)\n');
});

// ---------- search ----------

function transcript(id, cwd, entries, project = 'p') {
  const file = path.join(base, 'claude', 'projects', project, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, entries.map((e, i) => `${JSON.stringify({ cwd, uuid: `${id}${i}`, timestamp: new Date(Date.now() - DAY + i * 1000).toISOString(), ...e })}\n`).join(''));
  return file;
}
const user = (content, over = {}) => ({ type: 'user', message: { role: 'user', content }, ...over });
const claude = (...content) => ({ type: 'assistant', message: { role: 'assistant', content: content.map((c) => (typeof c === 'string' ? { type: 'text', text: c } : c)) } });

test('past conversations are found by word, without accents, with what came around', () => {
  const idx = searchApi.openSearch(path.join(base, 'search-a'));
  try {
    const here = path.join(base, 'web');
    const file = transcript('aaaa1111', here, [
      user('a publicação no Notion é sempre em português'),
      claude('Entendi.', { type: 'tool_use', name: 'Bash', input: { command: 'npm run publish-notes' } }),
      user([{ type: 'tool_result', is_error: true, content: 'ENOENT: notes.md missing' }]),
      user([{ type: 'tool_result', content: 'zebra output of a tool' }]),
      claude(`The key is ghp_${'a1B2'.repeat(9)}\nand the giraffe is safe`),
    ]);
    transcript('bbbb2222', path.join(base, 'other'), [user('outra coisa sobre o Notion')], 'q');
    searchApi.updateIndex(idx);
    const ids = (q, o) => searchApi.search(idx, q, { cwd: here, ...o }).map((s) => s.session);
    assert.deepEqual(ids('publicacao notion'), ['aaaa1111', 'bbbb2222'], 'all the words first, then any');
    assert.deepEqual(ids('notion', { project: true }), ['aaaa1111']);
    assert.deepEqual(ids('publish-notes'), ['aaaa1111']);
    assert.deepEqual(ids('ENOENT', { role: 'tool' }), ['aaaa1111']);
    assert.deepEqual(ids('zebra'), [], 'tool output is not kept');
    assert.deepEqual(ids('girafe*'), []);
    assert.deepEqual(ids('giraf*'), ['aaaa1111']);
    assert.deepEqual(ids('") OR (*'), [], 'the query is data, not syntax');
    assert.doesNotMatch(JSON.stringify(searchApi.show(idx, 'aaaa')), /ghp_/);
    assert.deepEqual(ids('notion', { session: 'aaaa1111' }), ['bbbb2222'], 'what is in the current context is left out');
    // Only what was added is read again; a half-written line waits.
    fs.appendFileSync(file, `${JSON.stringify(user('Summary', { isCompactSummary: true, cwd: here }))}\n${JSON.stringify(user('the walrus came later', { cwd: here }))}\n{"type":"user"`);
    assert.equal(searchApi.updateIndex(idx).added, 1);
    assert.deepEqual(ids('walrus'), ['aaaa1111']);
    assert.deepEqual(ids('publicação', { session: 'aaaa1111' }), ['aaaa1111'], 'a compaction took it out of the context');
    // A transcript Claude Code removed stays searchable.
    fs.rmSync(file);
    searchApi.updateIndex(idx);
    assert.deepEqual(ids('walrus'), ['aaaa1111']);
  } finally { idx.close(); }
});

test('excluded projects are not indexed, and the command line answers', () => {
  const out = path.join(base, 'secret-client');
  fs.mkdirSync(path.join(base, 'ouroboros'), { recursive: true });
  fs.writeFileSync(path.join(base, 'ouroboros', 'config.json'), JSON.stringify({ excludeProjects: [`${out.replace(/\\/g, '/')}**`] }));
  transcript('cccc3333', out, [user('the penguin plan')]);
  transcript('dddd4444', path.join(base, 'web'), [user('the penguin party')]);
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(root, 'scripts', 'search.mjs'), ...args, '--data', path.join(base, 'search-b'), '--cwd', base], { encoding: 'utf8', env: process.env });
  const r = run('search', 'penguin');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dddd4444[\s\S]*party/);
  assert.doesNotMatch(r.stdout, /cccc3333/);
  assert.match(run('show', 'dddd4444', '--around', '0').stdout, /\[0\] user: the penguin party/);
  assert.match(run('recent').stdout, /dddd4444/);
  assert.match(run('search', 'walnut').stdout, /nothing found/);
  fs.rmSync(path.join(base, 'ouroboros', 'config.json'));
});

test('two indexers at once leave the index as one would', async () => {
  const entries = Array.from({ length: 3000 }, (_, i) => user(`message number ${i} about the ostrich`));
  transcript('eeee5555', path.join(base, 'web'), entries, 'r');
  const data = path.join(base, 'search-c');
  const codes = await Promise.all([1, 2, 3].map(() => new Promise((resolve) => {
    spawn(process.execPath, ['--no-warnings', path.join(root, 'scripts', 'search.mjs'), 'index', '--data', data], { stdio: 'inherit', env: process.env }).on('exit', resolve);
  })));
  assert.deepEqual(codes, [0, 0, 0]);
  const idx = searchApi.openSearch(data);
  try {
    assert.equal(idx.prepare('SELECT COUNT(*) n FROM messages').get().n, 3000);
    assert.equal(searchApi.recent(idx)[0].title, 'message number 0 about the ostrich');
    // A session whose messages are all known already (forked from another) still has a title.
    idx.exec('DELETE FROM files');
    searchApi.updateIndex(idx);
    assert.equal(searchApi.recent(idx)[0].title, 'message number 0 about the ostrich');
  } finally { idx.close(); }
});

// ---------- the repeats verdict ----------

test('two periods are compared only when about as many rules were saved in both', () => {
  const now = Date.now();
  db.prepare("INSERT INTO meta (key, value) VALUES ('learning_enabled_at', '1')").run();
  const rules = (n, ts) => {
    for (let i = 0; i < n; i++) {
      const id = `l${ts}-${i}`;
      db.prepare("INSERT INTO learnings (id, kind, scope, name, title, path, status, created_at, updated_at) VALUES (?, 'memory', 'global', ?, ?, ?, 'active', 0, 0)").run(id, id, id, id);
      db.prepare("INSERT INTO writes (batch, learning_id, ts, op, actor, file, title) VALUES (?, ?, ?, 'create', 'inloop', ?, ?)").run(id, id, ts, id, id);
    }
  };
  const measured = (sid, started, repeats) => db.prepare("INSERT INTO reviews (session_id, mode, status, instrument, turns_reviewed, corrections, repeats, session_started_at, ts) VALUES (?, 'corrections', 'ok', 'corrections', 400, ?, ?, ?, ?)").run(sid, repeats, repeats, started, started);
  measured('old', now - 40 * DAY, 0);
  measured('new', now - 2 * DAY, 12);
  rules(10, now - 50 * DAY);
  rules(20, now - 20 * DAY);
  const verdict = () => api('repeated', new URLSearchParams({ days: '30' })).verdict;
  assert.equal(verdict().state, 'waiting');
  assert.match(verdict().text, /10 saved rules on average then and 30 now/);
  rules(40, now - 49 * DAY);
  assert.equal(verdict().state, 'higher');
});
