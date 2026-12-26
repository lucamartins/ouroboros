// The whole-set review (scripts/set-review.mjs, scripts/findings.mjs, §6.8): which files are
// read together and when, what the code refuses, the second reading, and what approving,
// rejecting and undoing a finding does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ouro-set-')));
const fakeHome = path.join(tmp, 'home');
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.CLAUDE_CONFIG_DIR = path.join(fakeHome, '.claude');
process.env.OUROBOROS_HOME = path.join(fakeHome, '.ouroboros');
process.env.CLAUDE_PLUGIN_DATA = path.join(tmp, 'data');
for (const k of Object.keys(process.env)) if (k.startsWith('CLAUDE_PLUGIN_OPTION_')) delete process.env[k];
process.env.CLAUDE_PLUGIN_OPTION_SET_REVIEW = 'true';

const { monthSetSpend, monthSpend, openDb } = await import('../scripts/db.mjs');
const { normalize, projectKey } = await import('../scripts/paths.mjs');
const { cleanFinding: clean, dueRegions, EVERY_MS, filesOf, partsOf, readArgs, reviewSet } = await import('../scripts/set-review.mjs');
const { fitChanges, getFinding, waitingFindings } = await import('../scripts/findings.mjs');
const { maintain, refreshSet } = await import('../scripts/maintenance.mjs');
const { undo } = await import('../scripts/curator.mjs');
const { inboxCount, inboxCounts } = await import('../scripts/hook.mjs');
const inbox = await import('../scripts/inbox.mjs');
const { createApi } = await import('../dashboard/api.mjs');
const { runAction } = await import('../dashboard/actions.mjs');
const db = openDb();
after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold the file */ } });

const file = (rel, text) => {
  const f = path.join(fakeHome, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};
const read = (f) => fs.readFileSync(f, 'utf8');
const shop = path.join(fakeHome, 'src', 'shop');
const api = path.join(shop, 'api');
for (const d of [shop, api]) fs.mkdirSync(path.join(d, '.git'), { recursive: true });
const shopMd = file('src/shop/CLAUDE.md', '# Shop\n\n## Releases\n- Open pull requests as drafts.\n');
const apiMd = file('src/shop/api/CLAUDE.md', '# API\n\n## Tests\n- Run the sandbox before every merge.\n');
const rule = file('src/shop/api/.claude/rules/ci.md', '# CI\n\n- The pull request CI runs no tests.\nTOKEN="ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"\n');
const skill = file('.claude/skills/shop-release/SKILL.md', '---\nname: shop-release\ndescription: Releases the shop\n---\n# Release\n\n- Run the sandbox only when asked.\n- The pull request CI runs every test.\n');
const other = file('.claude/skills/commits/SKILL.md', '---\nname: commits\ndescription: Commit messages\n---\nShort subject.\n');
const globalMd = file('.claude/CLAUDE.md', '# Global\n\n- Open pull requests ready for review.\n');
const guide = file('src/shop/docs/guide.md', 'Run the sandbox before every merge.\n');
const session = (id, dir, ts = Date.now()) => db.prepare('INSERT INTO sessions (id, project, cwd, started_at, last_event_at) VALUES (?, ?, ?, ?, ?)').run(id, projectKey(dir), dir, ts, ts);
session('s1', shop);
session('s2', api);
session('s0', fakeHome); // its CLAUDE.md is still the global one
const region = projectKey(shop);
const mapped = db.prepare('INSERT INTO map (item, subject, project, confidence, hash, ts) VALUES (?, ?, ?, 0.9, ?, 1)');
mapped.run(normalize(skill), 'Releases', region, 'x');
mapped.run(normalize(other), 'Git', null, 'x');
mapped.run(normalize(globalMd), 'Preferences', projectKey(path.join(fakeHome, 'src', 'blog')), 'x');
const knowledge = () => createApi(db).knowledge();

// Two answers: what the first reading reports (FIRST) and the verdicts of the second (SECOND).
const calls = path.join(tmp, 'calls.jsonl');
const answers = path.join(tmp, 'answers.json');
const fake = path.join(tmp, 'claude.mjs');
fs.writeFileSync(fake, `
import fs from 'node:fs';
let p = ''; process.stdin.on('data', (d) => (p += d)).on('end', () => {
  const second = p.startsWith('Another reviewer');
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ second, prompt: p, args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
  const a = JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, 'utf8'))[second ? 'second' : 'first'];
  if (a === 'fail') { console.log(JSON.stringify({ is_error: true, result: 'overloaded', total_cost_usd: 0.5 })); return; }
  console.log(JSON.stringify({ result: 'I read them.\\n\\u0060\\u0060\\u0060json\\n' + JSON.stringify(a) + '\\n\\u0060\\u0060\\u0060', total_cost_usd: second ? 1 : 3, usage: { input_tokens: 10, output_tokens: 5 } }));
});`);
process.env.OUROBOROS_CLAUDE_CMD = JSON.stringify([process.execPath, fake]);
const called = () => (fs.existsSync(calls) ? read(calls).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const say = (findings, verdicts = 'all') => fs.writeFileSync(answers, JSON.stringify({
  first: findings === 'fail' ? 'fail' : { findings },
  second: verdicts === 'all' ? { verdicts: (findings === 'fail' ? [] : findings).map((_, i) => ({ n: i + 1, holds: true, why: 'opened both' })) } : verdicts,
}));
const finding = (extra = {}) => ({
  type: 'contradiction', title: 'The sandbox before a merge', harm: 'A session runs a slow suite nobody asked for.',
  evidence: [{ file: apiMd, quote: 'Run the sandbox before every merge.' }, { file: skill, quote: 'Run the sandbox only when asked.' }],
  checked: 'the deploy workflow runs it', decide: 'fact', confidence: 0.9,
  change: [{ file: apiMd, old: 'Run the sandbox before every merge.', new: 'Run the sandbox only when asked.' }], ...extra,
});
const drafts = finding({
  title: 'Draft or ready pull requests', decide: 'user', evidence: [{ file: shopMd, quote: 'Open pull requests as drafts.' }, { file: globalMd, quote: 'Open pull requests ready for review.' }],
  change: [{ file: shopMd, old: 'as drafts', new: 'ready for review' }, { file: skill, section: 'Release', append: '- Open the pull request ready for review.' }],
});
const week = (n) => Date.now() + n * 7 * 86_400_000;

test('a project is compared with the files the map gives it and the ones that load everywhere, without secrets', () => {
  const files = filesOf(db, knowledge(), region);
  const inTmp = files.filter((f) => normalize(f.file).startsWith(normalize(tmp)));
  assert.deepEqual(new Set(inTmp.map((f) => normalize(f.file))), new Set([shopMd, apiMd, rule, skill, globalMd].map(normalize)));
  assert.equal(files.find((f) => normalize(f.file) === normalize(globalMd)).everywhere, true);
  const ci = files.find((f) => normalize(f.file) === normalize(rule));
  assert.ok(!ci.text.includes('ghp_') && ci.text.includes('line left out'));
});

test('a set too large for one reading is split by subject, and what always loads goes in every part', () => {
  const f = (name, subject, size, always = false) => ({ file: name, subject, always, text: 'x'.repeat(size) });
  const files = [f('g', null, 10, true), f('a1', 'A', 40), f('a2', 'A', 30), f('b1', 'B', 50), f('c1', 'C', 20)];
  assert.equal(partsOf(files, 1000).length, 1);
  assert.deepEqual(partsOf(files, 90).map((p) => p.map((x) => x.file)), [['g', 'a1', 'a2'], ['g', 'b1', 'c1']]);
  const huge = partsOf([f('g', null, 500, true), f('a1', 'A', 400), f('a2', 'A', 400)], 100);
  assert.deepEqual(huge.map((p) => p.map((x) => x.file)), [['g', 'a1'], ['g', 'a2']], 'a file larger than a part goes alone');
});

test('the code refuses what the files do not back: an unknown kind, a quote that is not there, a file outside the set, a secret', () => {
  const files = filesOf(db, knowledge(), region);
  const cleanFinding = (raw, list) => clean(raw, list, shop);
  assert.ok(cleanFinding(finding(), files));
  assert.equal(cleanFinding(finding({ type: 'opinion' }), files), null);
  assert.equal(cleanFinding(finding({ evidence: [{ file: apiMd, quote: 'Never run the sandbox.' }] }), files), null);
  assert.equal(cleanFinding(finding({ evidence: [{ file: other, quote: 'Short subject.' }] }), files), null, 'not a file of this project');
  assert.equal(cleanFinding(finding({ harm: 'password: "hunter2-very-long-1234"' }), files), null);
  const one = cleanFinding(finding({ evidence: [...finding().evidence, { file: apiMd, quote: 'Made up by the model.' }], change: [{ file: guide, old: 'aaaa', new: 'bbbb' }, { file: path.join(tmp, 'elsewhere.md'), old: 'aaaa', new: 'bbbb' }] }), files);
  assert.deepEqual([one.evidence.length, one.changes, one.elsewhere.map(normalize)], [2, [], [normalize(guide)]], 'the quote that is not there and the change outside the set go, the finding stays');
});

test('reads once, checks again, and only what survives waits, whatever the autonomy', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_AUTONOMY = 'full';
  const weak = finding({ title: 'Two names for the CI rule', type: 'duplicate', evidence: [{ file: rule, quote: 'The pull request CI runs no tests.' }], change: [] });
  const lost = finding({ title: 'Nobody answered for this one', type: 'structure', evidence: [{ file: skill, quote: 'The pull request CI runs every test.' }], change: [] });
  say([finding(), drafts, weak, lost], { verdicts: [{ n: 1, holds: true, why: 'The workflow runs it.' }, { n: 2, holds: true, why: 'Both files load.' }, { n: 3, holds: false, why: 'The skill already says it.' }] });
  const before = [apiMd, shopMd, skill].map(read);
  const r = await reviewSet(db, knowledge());
  assert.deepEqual([r.status, r.found, r.kept, r.cost], ['ok', 4, 2, 4]);
  delete process.env.CLAUDE_PLUGIN_OPTION_AUTONOMY;
  assert.deepEqual([apiMd, shopMd, skill].map(read), before, 'nothing is written');
  const [first, second] = called();
  assert.deepEqual([first.second, second.second, called().length], [false, true, 2]);
  assert.equal(normalize(first.cwd), normalize(shop));
  assert.ok(!first.prompt.includes('ghp_') && first.prompt.includes('loads="in every project"'));
  assert.ok(second.prompt.includes('Two names for the CI rule'));
  for (const c of [first, second]) {
    assert.ok(c.args.includes('--safe-mode') && !c.args.some((a) => /Write|Edit|Bash/.test(a)), 'read-only');
    assert.equal(c.args[c.args.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');
  }
  assert.deepEqual(db.prepare('SELECT title, status FROM findings ORDER BY id').all().map((f) => f.status), ['waiting', 'waiting', 'refuted', 'refuted'], 'no verdict is no confirmation');
  assert.deepEqual(waitingFindings(db).map((f) => f.owner_decides), [0, 1]);
  assert.deepEqual([monthSetSpend(db), monthSpend(db)], [4, 0], 'a budget of its own');
  assert.match(db.prepare("SELECT text FROM notices WHERE session_id = 'maintenance' ORDER BY id DESC").get().text, /2 findings wait/);
});

test('it runs once a week, and only when a file changed', async () => {
  const n = called().length;
  fs.appendFileSync(rule, '- It builds.\n');
  assert.equal((await reviewSet(db, knowledge())).status, 'current', 'changed, but not a week yet');
  const due = dueRegions(db, knowledge(), { now: Date.now() + EVERY_MS + 1000 });
  assert.deepEqual(due.find((d) => d.region.id === region).changed.map(normalize), [normalize(rule)]);
  fs.writeFileSync(rule, read(rule).replace('- It builds.\n', ''));
  assert.equal(dueRegions(db, knowledge(), { now: week(1) }).length, 0, 'a week, but nothing changed');
  delete process.env.CLAUDE_PLUGIN_OPTION_SET_REVIEW;
  fs.appendFileSync(rule, '- It builds.\n');
  assert.equal((await reviewSet(db, knowledge(), { now: week(1) })).status, 'off', 'off unless the user turns it on');
  process.env.CLAUDE_PLUGIN_OPTION_SET_REVIEW = 'true';
  assert.equal(called().length, n);
});

test('the inbox shows a finding to its project and the ones inside it, outside bulk decisions', async () => {
  assert.deepEqual([inboxCounts(db).findings, inboxCounts(db).total], [2, 2]);
  assert.equal(inboxCount(db, projectKey(api)), 2, 'a repository inside the project');
  assert.equal(inboxCount(db, projectKey(path.join(fakeHome, 'src', 'blog'))), 0);
  const list = inbox.inboxEntries(db, { project: api });
  assert.deepEqual(list.map((e) => e.type), ['finding', 'finding']);
  assert.match(inbox.listText(list), /2 findings/);
  const card = inbox.showEntry(db, list[1].key);
  assert.match(card.text, /Who decides: you/);
  assert.match(card.text, /Diff of .*CLAUDE\.md[\s\S]*Diff of .*SKILL\.md/, 'the diff of every file');
  const page = createApi(db)('inbox', new URLSearchParams());
  assert.deepEqual([page.counts.findings, page.approvable, page.rejectable], [2, 0, 0]);
  const cards = page.projects[0].groups[0].entries;
  assert.deepEqual([cards[1].yours, cards[1].files.length, cards[1].problem], [true, 2, null]);
  const graph = createApi(db)('graph', new URLSearchParams());
  assert.ok(graph.regions.every((r) => !('dir' in r)));
  assert.equal(graph.regions.find((r) => r.id === region).compared.kept, 2);
});

test('approving changes every file or none, and one undo reverts them all', async () => {
  const [, d] = waitingFindings(db);
  const was = [shopMd, skill].map(read);
  // The second file changed so that its edit no longer fits: the first is not written either.
  fs.writeFileSync(shopMd, was[0].replace('as drafts', 'as DRAFTS'));
  assert.equal((await runAction(db, 'approve', `fd:${d.id}`, createApi(db))).status, 'stale');
  assert.equal(read(skill), was[1]);
  fs.writeFileSync(shopMd, was[0]);
  const r = await runAction(db, 'approve', `fd:${d.id}`, createApi(db));
  assert.equal(r.status, 'patched');
  assert.match(read(shopMd), /ready for review/);
  assert.match(read(skill), /every test\.\n- Open the pull request ready for review\./);
  assert.equal(getFinding(db, d.id).status, 'applied');
  assert.equal(undo(db, { batch: r.batch }).status, 'undone');
  assert.deepEqual([shopMd, skill].map(read), was);
  assert.equal(getFinding(db, d.id).status, 'reverted');
});

test('the user can edit a finding, and a version that does not fit changes nothing', () => {
  const [f] = waitingFindings(db);
  const key = `fd:${f.id}`;
  assert.equal(inbox.editAndApprove(db, key, { edits: [{ file: apiMd, old: 'not there', new: 'x' }] }).status, 'invalid');
  assert.equal(inbox.editAndApprove(db, key, {}).status, 'invalid');
  assert.equal(inbox.previewEdit(db, key, { edits: [{ file: path.join(shop, 'main.js'), old: 'aaaa', new: 'b' }] }).status, 'invalid', 'only knowledge files');
  const edits = [{ file: skill, description: 'Releases the shop. Use when shipping it.' }];
  assert.match(inbox.previewEdit(db, key, { edits }).text, /Use when shipping it/);
  const was = read(skill);
  const r = inbox.editAndApprove(db, key, { edits });
  assert.deepEqual([r.status, r.edited], ['patched', true]);
  assert.match(read(skill), /description: Releases the shop\. Use when shipping it\./);
  undo(db, { batch: r.batch });
  assert.equal(read(skill), was);
});

test('what was already decided is told to the next reading and not reported twice', async () => {
  say([finding({ title: 'Sandbox only when asked for' }), finding({ title: 'The sandbox before merges' }), finding({ title: 'The CI and the tests', evidence: [{ file: rule, quote: 'The pull request CI runs no tests.' }, { file: skill, quote: 'The pull request CI runs every test.' }], change: [{ file: skill, old: 'runs every test', new: 'runs no tests' }] })]);
  const r = await reviewSet(db, knowledge(), { now: week(1) });
  const first = called().filter((c) => !c.second).at(-1);
  assert.match(first.prompt, /\[the user undid it\] The sandbox before a merge/);
  assert.match(first.prompt, /\[checked and did not hold\] Two names for the CI rule/);
  assert.match(first.prompt, /New or changed since the last comparison[^\n]*\n- [^\n]*ci\.md/);
  assert.equal(r.found, 2, 'much the same title on the same files is dropped by the code');
  const [a, b] = waitingFindings(db);
  assert.equal(inbox.reject(db, `fd:${a.id}`, { reason: 'not true here' }).status, 'rejected_by_user');
  assert.match(getFinding(db, a.id).note, /not true here/);
  assert.equal((await runAction(db, 'finding_done', b.id, createApi(db))).status, 'fixed');
  assert.equal(getFinding(db, b.id).status, 'done');
  assert.equal(waitingFindings(db).length, 0);
});

test('a finding whose files moved on is closed by the next reading', async () => {
  fs.appendFileSync(shopMd, '- Tag the release.\n');
  const f = finding({ title: 'Tagging a release', evidence: [{ file: shopMd, quote: 'Tag the release.' }], change: [{ file: shopMd, old: 'Tag the release.', new: 'The workflow tags the release.' }] });
  // The second reading corrects the change and names a document that says the old thing too.
  const better = [{ file: shopMd, old: 'Tag the release.', new: 'Never tag by hand.' }, { file: guide, old: 'x', new: 'y' }];
  say([f], { verdicts: [{ n: 1, holds: true, why: 'the change was incomplete', change: better }] });
  assert.equal((await reviewSet(db, knowledge(), { now: week(2) })).kept, 1);
  const [w] = waitingFindings(db);
  assert.deepEqual([w.changes, w.elsewhere.map(normalize)], [better.slice(0, 1), [normalize(guide)]]);
  assert.match(inbox.showEntry(db, `fd:${w.id}`).text, /Also says the old thing[^\n]*guide\.md/);
  fs.writeFileSync(shopMd, read(shopMd).replace('- Tag the release.\n', '- Nothing to tag.\n'));
  say([]);
  await reviewSet(db, knowledge(), { now: week(3) });
  assert.equal(getFinding(db, w.id).status, 'stale');
});

test('a failed second reading is done again without paying for the first; a failed first waits days', async () => {
  fs.appendFileSync(shopMd, '- Announce it.\n');
  say([finding({ title: 'Announcing twice', evidence: [{ file: shopMd, quote: 'Announce it.' }], change: [] })], 'fail');
  assert.equal((await reviewSet(db, knowledge(), { now: week(4) })).status, 'failed');
  assert.equal(waitingFindings(db).length, 0, 'what was not checked does not reach the inbox');
  assert.equal(dueRegions(db, knowledge(), { now: week(4) + 86_400_000 }).length, 0, 'not the next day');
  const n = called().length;
  say([finding({ title: 'Announcing twice' })]);
  const r = await reviewSet(db, knowledge(), { now: week(5) });
  assert.deepEqual([r.status, r.kept, called().slice(n).map((c) => c.second)], ['ok', 1, [true]]);
  const [f] = waitingFindings(db);
  assert.equal(inbox.approve(db, `fd:${f.id}`).status, 'invalid', 'no exact change to write');
  assert.match(inbox.showEntry(db, `fd:${f.id}`).text, /takes a rewrite/);
});

test('its own budget stops it, the user can ask for one project, and one runs at a time', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_SET_REVIEW_BUDGET_USD = '1';
  const n = called().length;
  assert.equal((await reviewSet(db, knowledge(), { region })).status, 'budget');
  process.env.CLAUDE_PLUGIN_OPTION_SET_REVIEW_BUDGET_USD = '100';
  assert.equal(called().length, n);
  const dry = await refreshSet(db, { region, dryRun: true });
  assert.deepEqual([dry.status, called().length], ['dry_run', n]);
  delete process.env.CLAUDE_PLUGIN_OPTION_SET_REVIEW;
  say([]);
  assert.equal((await refreshSet(db, { region })).status, 'ok', 'asked for: with the weekly run off and nothing changed');
  assert.equal((await maintain(db, { force: true })).set, null, 'the daily upkeep does not start it when it is off');
  db.prepare("INSERT INTO meta (key, value) VALUES ('set_running', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(Date.now()));
  assert.equal((await refreshSet(db, { region })).status, 'running');
  assert.equal((await runAction(db, 'set_review', region, createApi(db))).status, 'running');
  db.prepare("DELETE FROM meta WHERE key = 'set_running'").run();
  assert.equal((await runAction(db, 'set_review', 'nowhere', createApi(db))).status, 'not_found');
  assert.equal((await reviewSet(db, knowledge(), { region: 'nowhere' })).status, 'nothing_to_compare');
});

test('a change may turn a long copy into a pointer, but never touch a heading or a plugin', () => {
  const long = file('src/shop/api/.claude/rules/long.md', `# Long\n\n${'A copied rule. '.repeat(100)}\n`);
  const copy = 'A copied rule. '.repeat(100).trim();
  assert.equal(fitChanges([{ file: long, old: copy, new: 'See rule `ci`.' }]).error, undefined);
  assert.match(fitChanges([{ file: long, old: '# Long', new: '# Short' }]).error, /heading/);
  const plugin = file('.claude/plugins/cache/kit/skills/x/SKILL.md', '---\nname: x\ndescription: d\n---\nBody text.\n');
  assert.match(fitChanges([{ file: plugin, old: 'Body text.', new: 'Other.' }]).error, /may change/);
  assert.ok(readArgs({ model: 'opus', budget: 8 }).includes('dontAsk'));
});
