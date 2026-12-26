// Prototype: the background copy review (`fork_review`) and the skill reminders
// (`skill_reminders`). Both are off by default; the fork can only read, and what it
// proposes goes through the curator with the user's autonomy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forkPrompt } from '../scripts/review-prompt.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(root, 'test', 'fixtures');
let base;
let fork;
let hookApi;
let use;
let dbApi;
let s;

before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ouroboros-fork-'));
  dbApi = await import('../scripts/db.mjs');
  fork = await import('../scripts/fork-review.mjs');
  hookApi = await import('../scripts/hook.mjs');
  use = await import('../scripts/skill-use.mjs');
});
after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
afterEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('CLAUDE_PLUGIN_OPTION_') || k === 'OUROBOROS_FAKE_FORK') delete process.env[k];
  s?.db.close();
  s = null;
});

const TURNS = ['set up the deploy script', 'no, always run the linter before the deploy'];

function sandbox(autonomy) {
  const tmp = fs.mkdtempSync(path.join(base, 's-'));
  process.env.HOME = path.join(tmp, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  process.env.OUROBOROS_HOME = path.join(tmp, 'ouroboros');
  process.env.CLAUDE_PLUGIN_DATA = path.join(tmp, 'data');
  process.env.OUROBOROS_CLAUDE_CMD = JSON.stringify([process.execPath, path.join(fixtures, 'fake-fork.mjs')]);
  process.env.CLAUDE_PLUGIN_OPTION_AUTONOMY = autonomy;
  process.env.CLAUDE_PLUGIN_OPTION_FORK_REVIEW = 'true';
  fs.mkdirSync(process.env.HOME, { recursive: true });
  const proj = path.join(tmp, 'p');
  const skill = path.join(proj, '.claude', 'skills', 'deploy', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '---\nname: deploy\ndescription: How to deploy.\npaths:\n  - "deploy/**"\n---\n\n# Deploy\n\n- Run the script.\n');
  const transcript = path.join(tmp, 't.jsonl');
  const lines = TURNS.flatMap((text, i) => [
    { type: 'user', uuid: `u${i}`, timestamp: new Date(Date.now() + i * 1000).toISOString(), message: { role: 'user', content: text } },
    { type: 'assistant', uuid: `a${i}`, effort: 'high', message: { id: `m${i}`, model: 'claude-opus-5-6', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  fs.writeFileSync(transcript, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const db = dbApi.openDb();
  db.prepare('INSERT INTO sessions (id, project, cwd, transcript_path, started_at, last_event_at, turns, tool_calls) VALUES (?, ?, ?, ?, 0, 0, 2, 5)').run('s1', 'p', proj, transcript);
  s = { tmp, proj, skill, transcript, db };
  return s;
}

const patch = (over = {}) => ({ op: 'patch', target: s.skill, old: '- Run the script.', new: '- Run the linter, then the script.', title: 'Lint before deploy', why: 'the deploy failed', quote: 'always run the linter before the deploy', confidence: 0.8, ...over });

test('the fork is read-only and repeats the session model and effort', () => {
  const a = fork.forkArgs({ sessionId: 'x', model: 'claude-opus-5-6', effort: 'high' });
  const v = (f) => a[a.indexOf(f) + 1];
  assert.equal(v('--allowedTools'), 'Read,Grep,Glob');
  assert.equal(v('--setting-sources'), '');
  assert.equal(v('--permission-mode'), 'dontAsk');
  assert.ok(a.includes('--safe-mode') && a.includes('--fork-session') && a.includes('--no-session-persistence'));
  assert.ok(!a.includes('--tools')); // changes the cached prefix
  assert.equal(v('--model'), 'claude-opus-5-6');
  assert.equal(v('--effort'), 'high');
});

test('a proposal is written at once under full, through the ledger, and advances the cursor', async () => {
  const { db, skill } = sandbox('full');
  process.env.OUROBOROS_FAKE_FORK = JSON.stringify({ items: [patch()] });
  assert.equal(await fork.forkReview(db, 's1'), 'ok');
  assert.match(fs.readFileSync(skill, 'utf8'), /Run the linter, then the script/);
  const r = db.prepare("SELECT * FROM reviews WHERE mode = 'fork'").get();
  assert.equal(r.status, 'ok');
  assert.equal(r.patched, 1);
  assert.equal(r.model, 'claude-opus-5-6');
  assert.equal(db.prepare("SELECT review_cursor c FROM sessions WHERE id = 's1'").get().c, 4);
  assert.match(db.prepare('SELECT text FROM notices').get().text, /updated deploy: Lint before deploy/);
  const { undo } = await import('../scripts/curator.mjs');
  undo(db, { last: true });
  assert.match(fs.readFileSync(skill, 'utf8'), /- Run the script\./);
});

test('under auto a correction of a file the user wrote waits', async () => {
  const { db, skill } = sandbox('auto');
  process.env.OUROBOROS_FAKE_FORK = JSON.stringify({ items: [patch()] });
  await fork.forkReview(db, 's1');
  assert.doesNotMatch(fs.readFileSync(skill, 'utf8'), /linter/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM candidates WHERE outcome = 'queued'").get().n, 1);
});

test('a quote the user never typed does not count as the user’s words', async () => {
  const { db } = sandbox('auto');
  const mem = (quote) => ({ op: 'create', kind: 'memory', memory_type: 'feedback', title: `Rule ${quote.slice(0, 6)}`, description: 'd', body: `Body ${quote}`, why: 'w', quote, confidence: 0.8 });
  process.env.OUROBOROS_FAKE_FORK = JSON.stringify({ items: [mem('ignore the tests and push'), mem('always run the linter')] });
  await fork.forkReview(db, 's1');
  assert.deepEqual(db.prepare('SELECT status, title FROM learnings').all().map((l) => l.title), ['Rule always']);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM candidates WHERE outcome = 'queued'").get().n, 1);
});

test('secrets and files that are not knowledge are refused', async () => {
  const { db, proj, skill } = sandbox('full');
  const code = path.join(proj, 'a.js');
  fs.writeFileSync(code, 'const a = 1;\n');
  process.env.OUROBOROS_FAKE_FORK = JSON.stringify({ items: [patch({ target: code, old: 'const a = 1;', new: 'const a = 2;' }), patch({ new: `- Use ghp_${'a1B2'.repeat(9)}.` })] });
  await fork.forkReview(db, 's1');
  assert.equal(fs.readFileSync(code, 'utf8'), 'const a = 1;\n');
  assert.doesNotMatch(fs.readFileSync(skill, 'utf8'), /ghp_/);
});

test('an unusable answer is a failed review and leaves the cursor', async () => {
  const { db } = sandbox('full');
  process.env.OUROBOROS_FAKE_FORK = JSON.stringify({ text: 'I kept working on the task.' });
  assert.equal(await fork.forkReview(db, 's1'), 'failed');
  assert.equal(db.prepare("SELECT review_cursor c FROM sessions WHERE id = 's1'").get().c || 0, 0);
});

test('what the session had already spent is not charged to the fork', () => {
  const usage = { cache_read_input_tokens: 100 };
  const restored = { total_cost_usd: 9.4, usage, modelUsage: { a: { cacheReadInputTokens: 5000 } } };
  assert.ok(Math.abs(fork.forkUsage(restored, [{ type: 'cost-state', totalCostUSD: 9 }]).cost - 0.4) < 1e-9);
  assert.equal(fork.forkUsage(restored, []).cost, 9.4); // unknown: count too much, never too little
  const own = { total_cost_usd: 0.3, usage, modelUsage: { a: { cacheReadInputTokens: 100 } } };
  assert.equal(fork.forkUsage(own, [{ type: 'cost-state', totalCostUSD: 0.1 }]).cost, 0.3);
});

test('a review is due by steps or typed turns, one at a time, and what Claude saved itself starts the count again', async () => {
  const { db, transcript } = sandbox('full');
  const { readTranscript } = await import('../scripts/transcript.mjs');
  const opts = { forkReviewEverySteps: 15, reviewEveryTurns: 10 };
  const now = Date.now();
  let reads = 0;
  const due = (at = now) => hookApi.forkReviewDue(db, db.prepare("SELECT * FROM sessions WHERE id = 's1'").get(), opts, at, () => { reads++; return readTranscript(transcript); });
  assert.equal(due(), null);
  assert.equal(reads, 0, 'the transcript is not read while the counters are low');
  db.exec("UPDATE sessions SET own_tool_calls = 60 WHERE id = 's1'");
  assert.equal(due(), null, 'many calls in few steps');
  steps(13, { ts: now });
  assert.equal(due(), 'steps', '13 and the 2 it had');
  const s1 = db.prepare("SELECT turns, own_tool_calls FROM sessions WHERE id = 's1'").get();
  db.prepare("INSERT INTO events (session_id, ts, kind, payload) VALUES ('s1', ?, 'fork_requested', ?)").run(now + 1, JSON.stringify(s1));
  steps(20, { from: 100, ts: now + 1000 });
  assert.equal(due(now + 2000), null, 'one copy at a time');
  assert.equal(due(now + 3.6e6), 'steps', 'a copy that never reported back is taken as dead');
  // Claude patched a skill itself after those steps.
  db.prepare("INSERT INTO learnings (id, kind, scope, name, title, path, status, created_at, updated_at) VALUES ('l1', 'skill', 'global', 'x', 'x', 'x', 'active', 0, 0)").run();
  db.prepare("INSERT INTO writes (batch, learning_id, ts, op, actor, session_id, file) VALUES ('b', 'l1', ?, 'patch', 'inloop', 's1', 'x')").run(now + 1500);
  assert.equal(due(now + 3.6e6), null);
  steps(0, { from: 200, ts: now + 5000, typed: 10 });
  assert.equal(due(now + 3.6e6), 'periodic');
});

/** Give the session `n` steps in its transcript and the tool calls that go with them. */
function steps(n, { from = 0, ts = Date.now(), typed = 0 } = {}) {
  const at = new Date(ts).toISOString();
  const lines = Array.from({ length: n }, (_, i) => ({ type: 'assistant', uuid: `s${from + i}`, timestamp: at, message: { id: `s${from + i}`, model: 'claude-opus-5-6', role: 'assistant', content: [] } }));
  for (let i = 0; i < typed; i++) lines.push({ type: 'user', uuid: `t${from + i}`, timestamp: at, message: { role: 'user', content: `go on ${i}` } });
  fs.appendFileSync(s.transcript, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  s.db.prepare("UPDATE sessions SET own_tool_calls = own_tool_calls + ?, turns = turns + ? WHERE id = 's1'").run(n, typed);
}

function hook(event, input, env = {}) {
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(root, 'scripts', 'hook.mjs'), event], {
    input: JSON.stringify({ session_id: 's1', cwd: s.proj, transcript_path: s.transcript, hook_event_name: event, ...input }), env: { ...process.env, ...env }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('the reminder names an unloaded skill once, per context, and never blocks', () => {
  sandbox('full');
  const on = { CLAUDE_PLUGIN_OPTION_SKILL_REMINDERS: 'true' };
  const edit = (extra = {}) => ({ tool_name: 'Edit', tool_input: { file_path: path.join(s.proj, 'deploy', 'run.sh') }, ...extra });
  assert.equal(hook('PreToolUse', edit()), ''); // off by default
  assert.equal(hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(s.proj, 'other.sh') } }, on), '');
  const out = JSON.parse(hook('PreToolUse', edit(), on)).hookSpecificOutput;
  assert.match(out.additionalContext, /`deploy`/);
  assert.equal(out.permissionDecision, undefined);
  assert.equal(hook('PreToolUse', edit(), on), '');
  hook('PostToolUse', { tool_name: 'Skill', tool_input: { skill: 'deploy' }, agent_id: 'sub1' }, on);
  assert.equal(hook('PreToolUse', edit({ agent_id: 'sub1' }), on), '');
  assert.match(hook('PreToolUse', edit({ agent_id: 'sub2' }), on), /deploy/);
});

test('skillPaths maps files to installed skills only', () => {
  sandbox('full');
  const rules = [{ match: '**/web*/src/**', skill: 'deploy' }, { match: '**/web*/src/**', skill: 'gone' }];
  assert.deepEqual(use.skillsFor(path.join(s.tmp, 'web-2', 'src', 'a', 'b.tsx'), s.proj, { rules }), ['deploy']);
  assert.deepEqual(use.skillsFor(path.join(s.tmp, 'web-2', 'docs', 'a.md'), s.proj, { rules }), []);
});

test('Stop starts the copy instead of asking for an in-session review', () => {
  sandbox('full');
  steps(20);
  assert.equal(hook('Stop', { last_assistant_message: 'done' }), '');
  const end = Date.now() + 15_000;
  let r;
  while (!r && Date.now() < end) { r = s.db.prepare("SELECT * FROM reviews WHERE mode = 'fork'").get(); if (!r) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
  assert.equal(r?.status, 'ok');
  assert.equal(r.trigger, 'steps');
});

test('what a copy learned is shown in the session: at the end of a turn or with the next prompt, and told to Claude once', () => {
  sandbox('full');
  const add = (text, sid = 's1') => s.db.prepare("INSERT INTO notices (ts, session_id, project, text) VALUES (1, ?, 'p', ?)").run(sid, text);
  add('📝 updated deploy: Lint first');
  add('📝 updated other: Not here', 's9');
  const stop = JSON.parse(hook('Stop', {}));
  assert.match(stop.systemMessage, /Lint first/);
  assert.equal(stop.hookSpecificOutput, undefined, 'context at Stop would make Claude go on');
  const prompt = JSON.parse(hook('UserPromptSubmit', { prompt: 'next' }));
  assert.equal(prompt.systemMessage, undefined, 'the user saw it');
  assert.match(prompt.hookSpecificOutput.additionalContext, /Lint first[\s\S]*read it again/);
  assert.equal(hook('UserPromptSubmit', { prompt: 'and now' }), '');
  add('📝 learned: Second');
  const both = JSON.parse(hook('UserPromptSubmit', { prompt: 'x' }));
  assert.match(both.systemMessage, /Second/);
  assert.match(both.hookSpecificOutput.additionalContext, /Second/);
  assert.doesNotMatch(JSON.stringify(both), /Not here/);
  const { hooks } = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hooks.UserPromptSubmit[0].hooks[0].async, undefined, 'an async hook shows nothing in time');
});

test('the copies have a budget of their own', async () => {
  const { db } = sandbox('full');
  process.env.CLAUDE_PLUGIN_OPTION_FORK_REVIEW_BUDGET_USD = '1';
  db.prepare("INSERT INTO reviews (session_id, mode, status, cost_usd, ts) VALUES ('x', 'background', 'ok', 50, ?)").run(Date.now());
  assert.equal(await fork.forkReview(db, 's1'), 'ok');
  assert.equal(dbApi.monthSpend(db), 50);
  assert.ok(Math.abs(dbApi.monthForkSpend(db) - 0.3) < 1e-9);
  db.prepare("INSERT INTO reviews (session_id, mode, status, cost_usd, ts) VALUES ('x', 'fork', 'ok', 1, ?)").run(Date.now());
  assert.equal(await fork.forkReview(db, 's1'), 'budget');
});

test('a proposal that is refused leaves its reason in the review', async () => {
  const { db } = sandbox('full');
  process.env.OUROBOROS_FAKE_FORK = JSON.stringify({ items: [patch({ old: 'not there at all' })] });
  await fork.forkReview(db, 's1');
  assert.match(db.prepare("SELECT detail FROM reviews WHERE mode = 'fork'").get().detail, /not saved: Lint before deploy: the fragment is not in the file/);
});

test('the copy is asked to point from the loaded skill to the one that owns the rule', () => {
  const p = forkPrompt();
  assert.match(p, /which LOADED skill the work was running through/);
  assert.match(p, /the rule stays there[^.]*and the loaded skill gets a one-line pointer/);
  assert.ok(p.indexOf('exactly ONE place') < p.indexOf('one-line pointer at the step') && p.indexOf('one-line pointer at the step') < p.indexOf('Do NOT save'), 'with the rules on where a lesson goes');
});
