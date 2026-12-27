// v0.34 (§6.9, §7.5): skills as the main home of what is learned (memories absorbed by a
// skill, names without a prefix), the split of large skills, and the budget of the listing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ouro-v034-')));
const claude = path.join(tmp, 'home', '.claude');
process.env.HOME = path.join(tmp, 'home');
process.env.USERPROFILE = process.env.HOME;
process.env.CLAUDE_CONFIG_DIR = claude;
process.env.OUROBOROS_HOME = path.join(tmp, 'home', '.ouroboros');
process.env.CLAUDE_PLUGIN_DATA = path.join(tmp, 'data');
delete process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET;
for (const k of Object.keys(process.env)) if (k.startsWith('CLAUDE_PLUGIN_OPTION_')) delete process.env[k];

const { openDb } = await import('../scripts/db.mjs');
const curator = await import('../scripts/curator.mjs');
const { dropLearnedPrefix } = await import('../scripts/migrate.mjs');
const { moveSections, sectionsOf } = await import('../scripts/sections.mjs');
const { refreshSplit } = await import('../scripts/maintenance.mjs');
const { getFinding, waitingFindings } = await import('../scripts/findings.mjs');
const { inboxCount } = await import('../scripts/hook.mjs');
const { listPluginSkills, skillListing } = await import('../scripts/inventory.mjs');
const inbox = await import('../scripts/inbox.mjs');
const { createApi } = await import('../dashboard/api.mjs');
const db = openDb();
after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold the file */ } });

const auto = { actor: 'inloop', autonomy: 'auto' };
const read = (f) => fs.readFileSync(f, 'utf8');
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const proj = path.join(tmp, 'work', 'shop');
fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
const status = (id) => db.prepare('SELECT status FROM learnings WHERE id = ?').get(id).status;

test('a new skill absorbs the memories it covers, in one batch; undo brings them back', () => {
  const memory = (title, description) => curator.apply(db, { cwd: proj, items: [{ kind: 'memory', memory_type: 'project', title, description, confidence: 0.8 }] }, auto)[0];
  const seed = memory('Seed before the import', 'The import needs the seeded tables');
  const cache = memory('Clear the import cache', 'A stale cache repeats old rows');
  const edited = memory('Import runs at night', 'The nightly job owns the import');
  fs.appendFileSync(edited.path, 'By hand.\n');
  const index = path.join(path.dirname(seed.path), 'MEMORY.md');
  const before = read(index);
  const [s] = curator.apply(db, { cwd: proj, items: [{
    kind: 'skill', scope: 'project', name: 'data-import', title: 'Data import', description: 'Run the data import. Use when importing.', body: '1. Seed\n2. Clear the cache',
    absorbs: [seed.path, path.basename(cache.path), edited.path, path.join(proj, 'README.md')],
  }] }, auto);
  assert.equal(s.status, 'created', s.reason);
  assert.deepEqual(s.absorbed, ['Seed before the import', 'Clear the import cache']);
  assert.match(s.warning, /import-runs-at-night\.md \(edited by hand\).*README\.md \(not a memory/);
  assert.deepEqual([seed, cache, edited].map((m) => [status(m.id), fs.existsSync(m.path)]), [['archived', false], ['archived', false], ['active', true]]);
  assert.doesNotMatch(read(index), /Seed before|Clear the import/);
  assert.equal(curator.undo(db, { id: s.id }).status, 'undone');
  assert.deepEqual([status(s.id), status(seed.id), status(cache.id)], ['reverted', 'active', 'active']);
  assert.ok(!fs.existsSync(s.path) && fs.existsSync(seed.path));
  assert.equal(read(index), before);
});

test('skills and rules learned before lose the "learned-" prefix once, with their records', () => {
  const skills = path.join(claude, 'skills');
  // As v0.33 left them: the prefix in the folder, the name and the records.
  const old = (name, extra = '') => {
    const [r] = curator.apply(db, { cwd: proj, items: [{ kind: 'skill', scope: 'global', name, title: `About ${name}`, description: `Unlike the rest: ${name}`, body: `Do ${name} well.${extra}` }] }, { actor: 'manual' });
    assert.equal(r.status, 'created', r.reason);
    return r;
  };
  const shots = old('learned-page-shots');
  const prefs = old('learned-prefs-status-line', ' See `learned-page-shots`, not learned-page-shots-old.');
  const taken = old('learned-commits');
  const mine = write(path.join(skills, 'commits', 'SKILL.md'), '---\nname: commits\ndescription: Mine\n---\nSee learned-page-shots.\n');
  const [rule] = curator.apply(db, { cwd: proj, items: [{ kind: 'rule', topic: 'learned-python', paths: ['**/*.py'], text: 'Type hints on every function' }] }, { actor: 'manual' });
  write(path.join(skills, 'learned-page-shots', 'scripts', 'shot.mjs'), '// by hand\n');
  const pointed = write(path.join(skills, 'site', 'SKILL.md'), '---\nname: site\ndescription: The site. Use when editing the site.\n---\n## Check\n\n- Look at it.\n');
  assert.equal(curator.apply(db, { cwd: proj, items: [{ op: 'patch', kind: 'skill', target: 'site', append: '- Take a picture first (skill `learned-page-shots`).' }] }, { actor: 'manual' })[0].status, 'patched');
  const use = db.prepare("INSERT INTO events (session_id, ts, kind, target) VALUES ('s', 1, 'skill_used', ?)");
  use.run('learned-page-shots'); use.run('learned-by-somebody-else');
  write(path.join(process.env.OUROBOROS_HOME, 'config.json'), JSON.stringify({ skillPaths: [{ match: '**/*.png', skill: 'learned-page-shots' }] }));

  const done = dropLearnedPrefix(db);
  assert.deepEqual(done.map((r) => r.to).sort(), ['page-shots', 'python', 'status-line']);
  assert.match(read(path.join(skills, 'page-shots', 'SKILL.md')), /^---\nname: page-shots\n/);
  assert.ok(fs.existsSync(path.join(skills, 'page-shots', 'scripts', 'shot.mjs')) && !fs.existsSync(path.join(skills, 'learned-page-shots')));
  assert.match(read(path.join(skills, 'status-line', 'SKILL.md')), /See `page-shots`, not learned-page-shots-old\./);
  assert.ok(fs.existsSync(path.join(claude, 'rules', 'python.md')) && !fs.existsSync(rule.path));
  assert.ok(fs.existsSync(taken.path), 'a name that is taken keeps the old one');
  assert.match(read(pointed), /skill `page-shots`/, 'a pointer Ouroboros added to a skill of the user follows the name');
  assert.match(read(mine), /learned-page-shots/, 'a file the user wrote is not touched');
  assert.deepEqual(db.prepare("SELECT target FROM events WHERE kind = 'skill_used' ORDER BY id").all().map((e) => e.target), ['page-shots', 'learned-by-somebody-else']);
  assert.equal(JSON.parse(read(path.join(process.env.OUROBOROS_HOME, 'config.json'))).skillPaths[0].skill, 'page-shots');
  assert.match(db.prepare('SELECT text FROM notices ORDER BY id DESC').get().text, /learned-page-shots → page-shots.*pointers updated in .*site/);
  assert.deepEqual(dropLearnedPrefix(db), [], 'once');

  // The old name still finds it, and the ledger still undoes what was written under it.
  const [p] = curator.apply(db, { cwd: proj, items: [{ op: 'patch', kind: 'skill', target: 'learned-page-shots', append: '- Wait for the fonts.' }] }, { actor: 'manual' });
  assert.equal(p.status, 'patched', p.reason);
  assert.equal(curator.undo(db, { id: shots.id }).status, 'undone');
  assert.equal(curator.undo(db, { id: prefs.id }).status, 'undone');
  assert.ok(!fs.existsSync(path.join(skills, 'status-line')));
});

const LARGE = [
  '---', 'name: deploys', 'description: Deploy the shop', '---', '# Deploys', '', 'Usual task.', '', '## Steps', '', '1. Build.', '',
  '## Roll back production', '', 'See [the table](references/codes.md), [steps](#steps) and [docs](https://x.test/a).', '', '```sh', '## not a heading', 'cat [a](b)', '```', '', '### After it', '', 'Old rows. '.repeat(900), '',
  '## Error codes', '', 'E1 means one. '.repeat(500), '', '## Always', '', 'Ask first.', '',
].join('\n');

test('sections move word for word: the heading stays with a pointer, links still work, bad moves are refused', () => {
  assert.deepEqual(sectionsOf(LARGE).map((s) => s.heading), ['# Deploys', '## Steps', '## Roll back production', '### After it', '## Error codes', '## Always']);
  const r = moveSections(LARGE, [
    { move: '## Error codes', to: 'references/errors.md', pointer: 'Read `references/errors.md` when a deploy prints E1.' },
    { move: '## Roll back production', to: 'references/rollback.md', pointer: 'before rolling back' },
  ]);
  assert.match(r.after, /## Roll back production\n\n`references\/rollback\.md`: before rolling back\n\n## Error codes\n\nRead `references\/errors\.md` when a deploy prints E1\.\n\n## Always\n\nAsk first\.\n$/);
  const moved = r.moved.get('references/rollback.md');
  assert.match(moved, /^## Roll back production\n\nSee \[the table\]\(\.\.\/references\/codes\.md\), \[steps\]\(\.\.\/SKILL\.md#steps\) and \[docs\]\(https:\/\/x\.test\/a\)\.\n\n```sh\n## not a heading\ncat \[a\]\(b\)\n```\n\n### After it/);
  const crlf = moveSections(LARGE.replace(/\n/g, '\r\n'), [{ move: '## Error codes', to: 'references/e.md', pointer: 'on E1' }]);
  assert.doesNotMatch(crlf.after + crlf.moved.get('references/e.md'), /[^\r]\n/);
  const bad = (m) => moveSections(LARGE, [].concat(m)).error;
  const ok = { to: 'references/x.md', pointer: 'when needed' };
  assert.match(bad({ ...ok, move: '## Gone' }), /not in the file/);
  assert.match(bad({ ...ok, move: '# Deploys' }), /title/);
  assert.match(bad({ ...ok, move: '## Steps', to: '../../x.md' }), /not a reference file/);
  assert.match(bad({ ...ok, move: '## Steps', pointer: '' }), /needs one line/);
  assert.match(bad([{ ...ok, move: '## Roll back production' }, { ...ok, move: '### After it' }]), /overlaps/);
});

test('a large skill gets one proposal, which waits, moves the text when approved and undoes in one step', async () => {
  const calls = path.join(tmp, 'calls.txt');
  const answer = path.join(tmp, 'answer.json');
  const fake = write(path.join(tmp, 'claude.mjs'), `import fs from 'node:fs';
let p = ''; process.stdin.on('data', (d) => (p += d)).on('end', () => { fs.appendFileSync(${JSON.stringify(calls)}, p + '\\0');
  console.log(JSON.stringify({ structured_output: JSON.parse(fs.readFileSync(${JSON.stringify(answer)}, 'utf8')), total_cost_usd: 0.05, usage: {} })); });`);
  process.env.OUROBOROS_CLAUDE_CMD = JSON.stringify([process.execPath, fake]);
  const called = () => (fs.existsSync(calls) ? read(calls).split('\0').filter(Boolean) : []);
  const secret = 'TOKEN="ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"';
  const file = write(path.join(claude, 'skills', 'deploys', 'SKILL.md'), LARGE.replace('Usual task.', `Usual task. ${secret}`));
  const text = read(file);
  assert.ok(text.length > 15_000);
  write(path.join(claude, 'skills', 'published', 'SKILL.md'), LARGE.replace('---\n# Deploys', 'metadata:\n  version: "2.1.0"\n---\n# Deploys'));
  db.prepare('INSERT INTO sessions (id, project, cwd, started_at) VALUES (?, ?, ?, ?)').run('s-known', proj, proj, Date.now()); // the map starts at the known projects
  assert.deepEqual((await refreshSplit(db, { dryRun: true })).skills, [{ file, chars: text.length }]);
  assert.equal(called().length, 0);

  fs.writeFileSync(answer, JSON.stringify({ reason: 'The steps stay.', moves: [
    { section: 3, to: 'references/rollback.md', pointer: 'Read `references/rollback.md` before a rollback.', why: 'Rollbacks are rare.' },
    { section: 5, to: 'references/errors.md', pointer: 'Read `references/errors.md` when a deploy fails.', why: 'Only failed deploys.' },
    { section: 99, to: 'references/none.md', pointer: 'x', why: 'x' },
  ] }));
  const r = await refreshSplit(db);
  assert.deepEqual([r.status, r.skill, r.sections], ['proposed', 'deploys', 2]);
  assert.ok(!called()[0].includes('ghp_') && called()[0].includes('5. '));
  assert.equal(read(file), text, 'nothing is written before the approval');
  const [f] = waitingFindings(db);
  assert.equal(f.type, 'split');
  assert.equal(inboxCount(db, 'any-project'), 1, 'a skill of no project is announced everywhere');
  const card = inbox.showEntry(db, `fd:${f.id}`);
  assert.match(card.text, /Large skill[\s\S]*## Error codes → references\/errors\.md[\s\S]*Why these: Roll back production: Rollbacks are rare\./);
  assert.equal((await refreshSplit(db)).status, 'current', 'it waits: not asked again');
  const view = createApi(db)('inbox', {}).projects.flatMap((p) => p.groups).flatMap((g) => g.entries).find((e) => e.key === `fd:${f.id}`);
  assert.deepEqual(view.files.map((x) => x.edits.length), [2, 0, 0], 'the skill with its two moves, and the files that receive them');
  assert.match(view.files[0].edits[1].text, /^## Error codes/);

  const done = inbox.approve(db, `fd:${f.id}`);
  assert.equal(done.status, 'patched', done.reason);
  assert.ok(read(file).includes(secret) && read(file).length < 2_000);
  assert.match(read(path.join(path.dirname(file), 'references', 'errors.md')), /^## Error codes\n\nE1 means one\./);
  assert.equal(curator.undo(db, { batch: done.batch }).status, 'undone');
  assert.equal(read(file), text);
  assert.ok(!fs.existsSync(path.join(path.dirname(file), 'references')));
  assert.equal(getFinding(db, f.id).status, 'reverted');
  assert.equal((await refreshSplit(db)).status, 'current', 'undone: not proposed again');

  // Once it has grown a lot it is read again; most of it needed every time is a real answer.
  fs.writeFileSync(file, text.replace('## Always', `## More\n\n${'New text. '.repeat(500)}\n\n## Always`));
  fs.writeFileSync(answer, JSON.stringify({ reason: 'All of it is the usual task.', moves: [] }));
  assert.equal((await refreshSplit(db)).status, 'whole');
  assert.equal(called().length, 2);
  assert.equal(waitingFindings(db).length, 0);
});

test('plugin skills in the folders its manifest names are counted', () => {
  const root = path.join(tmp, 'plugins', 'kit');
  write(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kit', skills: ['./skills/', './skills/voice', './extra/one'] }));
  for (const d of ['skills/a', 'skills/voice/b', 'extra/one', 'other/c']) write(path.join(root, d, 'SKILL.md'), `---\nname: ${path.basename(d)}\ndescription: D\n---\n`);
  write(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'kit@m': [{ installPath: root }] } }));
  assert.deepEqual(listPluginSkills().map((s) => s.name).sort(), ['kit:a', 'kit:b', 'kit:one']);
});

test('the skill listing is measured against what Claude Code gives it', () => {
  const s = (name, scope, descriptionChars, extra = {}) => ({ name, scope, descriptionChars, plugin: scope === 'plugin' ? name.split(':')[0] : undefined, ...extra });
  const list = [s('acme:a', 'plugin', 5000), s('acme:b', 'plugin', 100), s('mine', 'personal', 200), s('quiet', 'personal', 900), s('typed', 'personal', 500, { userOnly: true })];
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ skillOverrides: { quiet: 'name-only' } }));
  const l = skillListing(list);
  assert.deepEqual([l.skills, l.chars, l.budget200k, l.budget1m, l.fixed], [4, (1536 + 10) + 110 + 208 + 9, 8000, 40000, false]);
  assert.deepEqual(l.groups.map((g) => [g.name, g.skills]), [['acme', 2], ['Your own skills', 2]]);
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ skillListingBudgetFraction: 0.02 }));
  assert.equal(skillListing(list).budget200k, 16000);
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ env: { SLASH_COMMAND_TOOL_CHAR_BUDGET: '12000' } }));
  assert.deepEqual([skillListing(list).budget1m, skillListing(list).fixed], [12000, true]);
});
