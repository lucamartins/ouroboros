// The knowledge map (scripts/map.mjs, §9.4): which project and subject each item is shown
// under, who decides it, what is read again and what the dashboard can change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ouro-map-')));
const fakeHome = path.join(tmp, 'home');
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.CLAUDE_CONFIG_DIR = path.join(fakeHome, '.claude');
process.env.OUROBOROS_HOME = path.join(fakeHome, '.ouroboros');
process.env.CLAUDE_PLUGIN_DATA = path.join(tmp, 'data');
for (const k of Object.keys(process.env)) if (k.startsWith('CLAUDE_PLUGIN_OPTION_')) delete process.env[k];

const { openDb } = await import('../scripts/db.mjs');
const { normalize, projectKey } = await import('../scripts/paths.mjs');
const { GENERAL, mapPrompt, mapRows, placeItems, regionsOf, setPlace, updateMap } = await import('../scripts/map.mjs');
const { refreshMap } = await import('../scripts/maintenance.mjs');
const { createApi } = await import('../dashboard/api.mjs');
const { runAction } = await import('../dashboard/actions.mjs');
const db = openDb();
after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold the file */ } });

const regionOf = (id) => ({ inner: 'shop', shop: 'shop', blog: 'blog', home: null }[id] ?? null);
const regionName = (r) => ({ shop: 'Shop', blog: 'Blog' }[r]);
const regions = new Set(['shop', 'blog']);
const node = (id, extra = {}) => ({ id, name: id, label: id, kind: 'skill', scope: 'personal', project_id: null, usesBy: {}, ...extra });
const said = (project, confidence = 0.9, extra = {}) => ({ subject: 'Releases', project, why: 'says so', confidence, ...extra });
const placed = (nodes, edges, rows) => placeItems({ nodes, edges }, new Map(Object.entries(rows)), { regionOf, regionName, regions });

test('a repository inside a project with a CLAUDE.md joins its region; a folder without one, and the home folder, group nothing', () => {
  const r = regionsOf([
    { id: 'home', dir: '/u' }, { id: 'shop', dir: '/u/src/shop' }, { id: 'api', dir: '/u/src/shop/api' }, { id: 'apix', dir: '/u/src/shop-x' },
    { id: 'src', dir: '/u/src' }, { id: 'gone', dir: null },
  ], new Set(['home', 'shop', 'api']), '/u');
  assert.deepEqual(Object.fromEntries(r), { home: null, shop: 'shop', api: 'shop', apix: 'apix', src: 'src', gone: 'gone' });
});

test('where an item goes: its folder, then the reading, never a plugin in a project', () => {
  const p = placed([
    node('rule', { kind: 'rules', scope: 'project', project_id: 'inner' }), node('read'), node('any'), node('kit', { scope: 'plugin' }), node('new'),
    node('global-md', { kind: 'instructions', scope: 'global', project_id: 'home' }), node('ref', { kind: 'reference', parent: 'read' }),
  ], [], { rule: said('blog'), read: said('shop'), any: said(null), kit: said('shop'), 'global-md': said(null) });
  assert.deepEqual([p.get('rule').region, p.get('rule').basis], ['shop', 'lives'], 'its folder wins over the reading');
  assert.deepEqual([p.get('read').region, p.get('read').basis, p.get('read').subject], ['shop', 'claude', 'Releases']);
  assert.equal(p.get('any').region, null);
  assert.deepEqual([p.get('kit').region, p.get('kit').basis, p.get('kit').subject], [null, 'plugin', 'Releases']);
  assert.deepEqual([p.get('new').region, p.get('new').basis, p.get('new').subject], [null, 'waiting', null]);
  assert.deepEqual([p.get('ref').region, p.get('ref').withSkill], ['shop', true]);
});

test('the evidence can overrule the reading: an unsure one, links or use elsewhere; use in one project alone proves nothing', () => {
  const rule = (id, project) => node(id, { kind: 'rules', scope: 'project', project_id: project });
  const nodes = [
    node('unsure'), node('linked'), node('spread', { usesBy: { shop: 2, blog: 4 } }), node('few', { usesBy: { shop: 1, blog: 3 } }), node('busy', { usesBy: { shop: 30 } }),
    rule('b1', 'blog'), rule('b2', 'blog'), rule('s1', 'inner'),
  ];
  const edges = [['linked', 'b1'], ['b2', 'linked'], ['linked', 's1']].map(([source, target]) => ({ source, target, type: 'mention' }));
  const p = placed(nodes, edges, { unsure: said('shop', 0.4), linked: said('shop'), spread: said('shop'), few: said('shop'), busy: said(null) });
  for (const id of ['unsure', 'linked', 'spread']) assert.deepEqual([p.get(id).region, p.get(id).basis], [null, 'doubt'], id);
  assert.match(p.get('linked').why, /2 items of Blog and 1 of Shop/);
  assert.match(p.get('spread').why, /only 2 of the 6 sessions/);
  // One neighbor linked and named counts once.
  const twice = [['x', 'b1', 'link'], ['x', 'b1', 'mention'], ['x', 's1', 'link']].map(([source, target, type]) => ({ source, target, type }));
  assert.equal(placed([node('x'), rule('b1', 'blog'), rule('s1', 'shop')], twice, { x: said('shop') }).get('x').region, 'shop');
  assert.equal(p.get('few').region, 'shop', 'too few sessions to say anything');
  assert.equal(p.get('busy').region, null, 'used only in one project, but it works anywhere');
});

test("the user's choice wins over everything, field by field, and can be taken back", () => {
  const nodes = [node('x'), node('r', { kind: 'rules', scope: 'project', project_id: 'shop' }), node('kit', { scope: 'plugin' })];
  setPlace(db, 'x', { project: 'blog' });
  setPlace(db, 'x', { subject: '  My   subject ' });
  setPlace(db, 'r', { project: GENERAL });
  setPlace(db, 'kit', { project: 'shop' });
  const at = () => placeItems({ nodes, edges: [] }, mapRows(db), { regionOf, regionName, regions });
  assert.deepEqual([at().get('x').region, at().get('x').subject, at().get('x').basis], ['blog', 'My subject', 'user']);
  assert.deepEqual([at().get('r').region, at().get('r').basis], [null, 'user']);
  assert.equal(at().get('kit').region, 'shop');
  setPlace(db, 'x', { project: '', subject: '' });
  assert.deepEqual([at().get('x').basis, at().get('x').subject], ['waiting', null]);
  // A project that joined another region takes what was placed in it along.
  setPlace(db, 'x', { project: 'inner' });
  assert.deepEqual([at().get('x').region, at().get('x').basis], ['shop', 'user']);
  assert.equal(placed([node('m')], [], { m: said('inner') }).get('m').region, 'shop');
  // The same subject in another case is the same subject.
  setPlace(db, 'x', { subject: 'Releases' });
  setPlace(db, 'r', { subject: 'releases' });
  assert.equal(at().get('r').subject, 'Releases');
  db.exec('DELETE FROM map');
});

test('the prompt says that a location, a name and use alone prove nothing, and offers the subjects in use', () => {
  const item = { kind: 'skill', label: 'deploy', lives: 'user folder', description: 'Deploys.', text: 'Run it.', linked: ['a (Shop)'], used: 'Shop 3' };
  const base = { items: [item], regions: [{ id: 'shop', name: 'Shop' }], sessions: { shop: 9 } };
  const first = mapPrompt({ ...base, subjects: [] });
  assert.match(first, /First choose 6 to 14 subjects/);
  assert.match(first, /Shop 9\), so use alone proves nothing/);
  assert.match(first, /shared name proves nothing/);
  assert.match(first, /linked with: a \(Shop\)\n {2}used in sessions of: Shop 3/);
  const next = mapPrompt({ ...base, subjects: ['Releases'] });
  assert.match(next, /already has the subjects below[\s\S]*- Releases/);
  assert.doesNotMatch(next, /First choose/);
});

// ---------- with a model (a fake CLI that answers from the prompt) ----------
const calls = path.join(tmp, 'calls.jsonl');
const fake = path.join(tmp, 'claude.mjs');
fs.writeFileSync(fake, `
import fs from 'node:fs';
let p = ''; process.stdin.on('data', (d) => (p += d)).on('end', () => {
  const items = [...p.matchAll(/^#(\\d+) \\[(\\S+)\\] (.+?) \\| lives in: (.+)$/gm)].map((m) => ({ n: +m[1], label: m[3] }));
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ prompt: p, labels: items.map((i) => i.label) }) + '\\n');
  if (process.env.FAKE_FAIL) { console.log(JSON.stringify({ is_error: true, result: 'overloaded', total_cost_usd: 0.01 })); return; }
  const out = items.filter((i) => i.label !== process.env.FAKE_SKIP).map((i) => ({ n: i.n, subject: 'releases', project: /shop/.test(i.label) ? 'SHOP' : 'general', why: 'test', confidence: 0.9 }));
  console.log(JSON.stringify({ structured_output: { subjects: ['Releases'], items: [...out, { n: 999, subject: 'Ghost', project: 'general', why: '', confidence: 1 }] }, total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 } }));
});`);
process.env.OUROBOROS_CLAUDE_CMD = JSON.stringify([process.execPath, fake]);
const called = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const file = (rel, text) => {
  const f = path.join(fakeHome, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};
const shop = path.join(fakeHome, 'src', 'shop');
fs.mkdirSync(path.join(shop, '.git'), { recursive: true });
file('src/shop/CLAUDE.md', '# Shop\nRules of the shop.\n');
const shopSkill = file('.claude/skills/shop-release/SKILL.md', '---\nname: shop-release\ndescription: Releases the shop\n---\nPush the tag.\n');
const anySkill = file('.claude/skills/commits/SKILL.md', '---\nname: commits\ndescription: Commit messages\n---\nPassword: "hunter2-very-long-secret-1234"\n');
db.prepare("INSERT INTO sessions (id, project, cwd, started_at, last_event_at) VALUES ('s1', ?, ?, 1, 1)").run(projectKey(shop), shop);

/** A CLAUDE.md above the temporary folder (the developer's own) is read too: how many. */
const outside = () => createApi(db).knowledge().nodes.filter((n) => !normalize(n.file).startsWith(normalize(tmp))).length;

test('only what is new or changed is read; a secret stays out; what the answer leaves out waits', async () => {
  process.env.FAKE_SKIP = 'commits';
  let r = await refreshMap(db);
  assert.deepEqual([r.status, r.read, r.pending], ['ok', 2 + outside(), 1]);
  assert.ok(!called()[0].prompt.includes('hunter2'), 'a text that seems to hold a secret is not sent');
  delete process.env.FAKE_SKIP;
  r = await refreshMap(db);
  assert.deepEqual([r.read, r.pending], [1, 0]);
  assert.deepEqual(called()[1].labels, ['commits']);
  assert.match(called()[1].prompt, /- releases/, 'the subjects in use are offered');
  r = await refreshMap(db);
  assert.deepEqual([r.status, called().length], ['current', 2], 'nothing changed: no call');
  fs.appendFileSync(shopSkill, 'Then announce it.\n');
  await refreshMap(db);
  assert.deepEqual(called()[2].labels, ['shop-release']);
  assert.ok(![...mapRows(db).values()].some((x) => x.subject === 'Ghost'), 'a number that does not exist is ignored');
  const row = db.prepare("SELECT mode, trigger, COUNT(*) n, SUM(cost_usd) cost FROM reviews WHERE trigger = 'map'").get();
  assert.deepEqual([row.mode, row.n, Math.round(row.cost * 100)], ['maintenance', 3, 6], 'each call is in the cost');
});

test('the graph route places every item, and the dashboard can move one', async () => {
  const api = createApi(db);
  const get = () => createApi(db)('graph', new URLSearchParams());
  const at = (g, f) => g.nodes.find((n) => n.id === normalize(f)).place;
  const g = get();
  const region = g.regions.find((r) => r.name === 'shop');
  assert.ok(region);
  assert.deepEqual([at(g, shopSkill).region, at(g, shopSkill).basis], [region.id, 'claude']);
  assert.equal(at(g, anySkill).region, null);
  assert.equal(g.map.waiting, 0);
  assert.ok(g.nodes.every((n) => !('file' in n) && !('usesBy' in n)));
  const inShop = createApi(db)('graph', new URLSearchParams({ project: region.id }));
  assert.ok(inShop.nodes.some((n) => n.id === normalize(shopSkill)), 'the project filter keeps what is placed there');

  const item = normalize(anySkill);
  assert.equal((await runAction(db, 'map_place', { item, project: region.id }, api)).status, 'placed');
  assert.deepEqual([at(get(), anySkill).region, at(get(), anySkill).basis], [region.id, 'user']);
  assert.equal((await runAction(db, 'map_place', { item, project: 'nowhere' }, api)).status, 'invalid');
  assert.equal((await runAction(db, 'map_place', { item: 'ghost', project: GENERAL }, api)).status, 'not_found');
  assert.equal((await runAction(db, 'map_place', { item, subject: 5 }, api)).status, 'invalid');
  await runAction(db, 'map_place', { item, subject: 'Gym billing' }, api);
  // A rebuild reads everything again and keeps the user's choice.
  const before = called().length;
  const r = await refreshMap(db, { rebuild: true });
  assert.equal(r.read, 3 + outside());
  assert.match(called()[before].prompt, /First choose[\s\S]*already named these[^\n]*"Gym billing"/, 'the subjects the user named stay');
  assert.equal(at(get(), anySkill).basis, 'user');
});

test('a failed call, no budget and reviews turned off leave the map as it was', async () => {
  fs.appendFileSync(shopSkill, 'Again.\n');
  const n = called().length;
  process.env.CLAUDE_PLUGIN_OPTION_MONTHLY_BUDGET_USD = '0';
  assert.equal((await refreshMap(db)).status, 'budget');
  process.env.CLAUDE_PLUGIN_OPTION_MONTHLY_BUDGET_USD = '5';
  process.env.CLAUDE_PLUGIN_OPTION_BACKGROUND_REVIEW = 'false';
  assert.deepEqual([(await refreshMap(db)).status, called().length], ['off', n]);
  delete process.env.CLAUDE_PLUGIN_OPTION_BACKGROUND_REVIEW;
  process.env.FAKE_FAIL = '1';
  const r = await updateMap(db, createApi(db).knowledge());
  assert.deepEqual([r.status, r.read], ['failed', 0]);
  delete process.env.FAKE_FAIL;
  assert.equal(mapRows(db).get(normalize(shopSkill)).subject, 'releases');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM reviews WHERE trigger = 'map' AND status = 'failed'").get().n, 1);
});

test('a secret in the description, or cut in half by the limit, is not sent', async () => {
  const token = `ghp_${'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'}`;
  const a = file('.claude/skills/logs-in/SKILL.md', '---\nname: logs-in\ndescription: "Login with token: hunter2abcdef99"\n---\nLogs in.\n');
  const b = file('.claude/skills/calls-api/SKILL.md', `---\nname: calls-api\ndescription: Calls the API\n---\n${'x'.repeat(480)} ${token}\n`);
  const from = called().length;
  await refreshMap(db);
  const sent = called().slice(from).map((c) => c.prompt).join('');
  assert.match(sent, /logs-in[\s\S]*calls-api|calls-api[\s\S]*logs-in/);
  assert.ok(!sent.includes('hunter2') && !sent.includes('ghp_'));
  for (const f of [a, b]) fs.rmSync(path.dirname(f), { recursive: true });
});

test('projects that share a name, or are called "general", are told apart in the prompt and in the answer', async () => {
  const nodes = [node('general-thing', { file: anySkill }), node('shop-thing', { file: anySkill })];
  const from = called().length;
  await updateMap(db, { nodes, edges: [], regions: [{ id: 'g1', name: 'General' }, { id: 'a1', name: 'api' }, { id: 'a2', name: 'api' }], regionOf: (x) => x, sessions: {} });
  assert.match(called()[from].prompt, /Projects: General \[g1\], api \[a1\], api \[a2\]/);
  assert.equal(mapRows(db).get('general-thing').project, null);
});

test('a CLAUDE.md in a folder that only holds repositories groups them, though no session ran there', () => {
  const inner = path.join(fakeHome, 'src', 'umbrella', 'inner');
  fs.mkdirSync(path.join(inner, '.git'), { recursive: true });
  file('src/umbrella/CLAUDE.md', '# Umbrella\n');
  file('src/umbrella/inner/CLAUDE.md', '# Inner\n');
  db.prepare("INSERT INTO sessions (id, project, cwd, started_at, last_event_at) VALUES ('s2', ?, ?, 1, 1)").run(projectKey(inner), inner);
  const g = createApi(db)('graph', new URLSearchParams());
  const r = g.regions.find((x) => x.name === 'umbrella');
  assert.deepEqual(r?.inside, ['inner']);
  assert.ok(g.nodes.filter((n) => /umbrella/.test(n.path)).every((n) => n.place.region === r.id));
  assert.ok(!g.regions.some((x) => x.name === 'inner'));
});

test('an item whose file is gone leaves the map, unless the user placed it; one update runs at a time', async () => {
  fs.rmSync(path.dirname(shopSkill), { recursive: true });
  fs.rmSync(path.dirname(anySkill), { recursive: true });
  await refreshMap(db);
  assert.ok(!mapRows(db).has(normalize(shopSkill)));
  assert.ok(mapRows(db).has(normalize(anySkill)), 'a choice made by hand waits for the file to come back');
  db.prepare("UPDATE meta SET value = ? WHERE key = 'map_running'").run(String(Date.now()));
  assert.equal((await refreshMap(db)).status, 'running');
});
