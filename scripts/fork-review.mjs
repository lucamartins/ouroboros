// Full-context background review (prototype, option `fork_review`). A copy of the running
// conversation (`claude -p --resume <id> --fork-session`), on the session's own model,
// reviews the stretch since the last review while the user goes on working. It sees what
// the digest leaves out (tool results, the skills as they were loaded) and, because it
// repeats the session's prefix, reads almost all of it from the prompt cache.
//
// The fork can only read: `--safe-mode` (no hooks, plugins or MCP servers), no settings
// files (so no allow rule of the user's applies), `dontAsk` (whatever is not allowed is
// refused) and three read tools allowed. It answers with proposals; this process writes
// them through the curator (secret filter, validation, ledger, undo).
//
//   node fork-review.mjs --session <id> [--trigger periodic|tools] [--from <line>] [--data <dir>]
//   node fork-review.mjs --session <id> --transcript <file> --cwd <dir> --dry-run
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { options } from './config.mjs';
import { apply } from './curator.mjs';
import { logError, monthSpend, openDb } from './db.mjs';
import { memoryDirFor, projectIdFor, skillNameFromPath } from './paths.mjs';
import { recordRepeat } from './repeats.mjs';
import { applyLearnings, claudeCommand, insertReview, isAnchored, recordedAutonomy, recordMiss, reviewerEnv, usageOf } from './review-worker.mjs';
import { destinationsText } from './router.mjs';
import { rubricText } from './rubric.mjs';
import { sessionStateText } from './session-state.mjs';
import { buildDigest, contextTokens, isHumanPrompt, readTranscript } from './transcript.mjs';

const TIMEOUT_MS = 10 * 60 * 1000;
const PER_REVIEW_BUDGET_USD = 3;
const MAX_ITEMS = 5;
const READ_TOOLS = ['Read', 'Grep', 'Glob'];

export function forkPrompt({ since = '', state = '', memoryDir = '', lang = options().learningLanguage } = {}) {
  const language = lang === 'auto' ? 'the language the user writes in' : lang === 'pt-BR' ? 'Brazilian Portuguese' : 'English';
  return `[Ouroboros background review] This is a copy of the conversation above, made to learn from it. The user is not reading it and the real session goes on elsewhere: do not continue the task, do not answer the user. Only Read, Grep and Glob work here; everything else is refused. Your last message is parsed by a program.

Review ${since ? `the stretch that starts at the user message beginning with ${JSON.stringify(since)}` : 'the whole conversation'} and improve what future sessions will read. You did this work, so you know what the files say, what failed and what finally worked.

Look for, in this order:
1. A skill, rule or memory that was in use here and turned out wrong, incomplete or misleading. Fix the sentence that misled.
2. The user correcting your approach, workflow, format or tone, or showing frustration. The lesson belongs in the skill that governs that kind of task, as an explicit step or pitfall.
3. A working path that took several attempts to find, and that a future session would have to find again.
4. The user having to repeat something already written in a skill, rule, memory or CLAUDE.md. Report it in "repeated"; propose an item only if the text itself can be made clearer, or is contradicted somewhere else.

Work actively: open the files that own these topics before concluding there is nothing. But when the stretch really taught nothing durable, an empty list is the right answer; never fill it with noise.

Before you propose a change:
- Read the target file now, in this review. What the conversation shows of it may be old. "old" must be an exact fragment that occurs once in it.
- Grep the other skills, rules and memories for the same topic. If another file says the opposite, propose the correction of that file too.
- A fact about code, configuration or infrastructure must match the source file: open it. If it can be read from the repository, it is not worth saving.
- State a general rule and one clause of why, in the style of the file. No dates, issue numbers or story of this session.

What is worth keeping (every rule must hold):
${rubricText()}

Where it belongs (first that fits):
${destinationsText()}
Project memories live in ${memoryDir || 'the auto-memory directory'}.
${state ? `\n${state}\n` : ''}
Finish with one JSON block and nothing after it:
\`\`\`json
{
  "items": [
    { "op": "patch", "target": "<absolute path>", "old": "<exact text>", "new": "<replacement>", "title": "<what was learned>", "why": "<what happened here that taught it>", "quote": "<verbatim words of the user behind it, or empty>", "confidence": 0.8 },
    { "op": "patch", "target": "<absolute path>", "section": "<existing heading>", "append": "<new line>", "title": "…", "why": "…", "quote": "…", "confidence": 0.8 },
    { "op": "create", "kind": "memory", "memory_type": "feedback|project|reference", "title": "…", "description": "<one line>", "body": "<fact, **Why:**, **How to apply:**>", "why": "…", "quote": "…", "confidence": 0.7 },
    { "op": "create", "kind": "preference", "topic": "<one or two words>", "text": "<one sentence>", "why": "…", "quote": "…", "confidence": 0.7 },
    { "op": "create", "kind": "skill", "scope": "global|project", "name": "<kebab-case class of task>", "title": "…", "description": "<when to use it, at most 250 characters>", "body": "<steps and pitfalls>", "why": "…", "quote": "…", "confidence": 0.7 }
  ],
  "repeated": [ { "file": "<absolute path that already says it>", "quote": "<the user's words>", "loaded": true } ]
}
\`\`\`
"loaded" says whether that file was in this conversation's context before the user had to repeat it. At most ${MAX_ITEMS} items, the most valuable first. Write what is saved in ${language}; an edit to an existing file follows that file's language.`;
}

/** The JSON block that ends the fork's answer, or null. */
export function parseForkAnswer(text) {
  const s = String(text || '');
  const blocks = [...s.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  for (const candidate of [blocks.at(-1), s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)]) {
    if (!candidate) continue;
    try {
      const o = JSON.parse(candidate);
      if (Array.isArray(o?.items)) return { items: o.items.slice(0, MAX_ITEMS), repeated: Array.isArray(o.repeated) ? o.repeated : [] };
    } catch { /* try the next form */ }
  }
  return null;
}

/** Model, effort and Claude Code version of the session's last answer: the fork must repeat them to hit the cache. */
export function sessionModel(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === 'assistant' && !e.isSidechain && /^claude-/.test(e.message?.model || '')) return { model: e.message.model, effort: typeof e.effort === 'string' ? e.effort : null, version: typeof e.version === 'string' ? e.version : null };
  }
  return { model: null, effort: null, version: null };
}

/** The version of the Claude Code that would run the fork, or null when it does not say. */
export function installedVersion() {
  const [cmd, ...pre] = claudeCommand();
  const r = spawnSync(cmd, [...pre, '--version'], { encoding: 'utf8', timeout: 20_000, windowsHide: true, env: reviewerEnv(), input: '' });
  return /^(\d+\.\d+\.\d+)/.exec(String(r.stdout || '').trim())?.[1] || null;
}

export function forkArgs({ sessionId, model, effort }) {
  return [
    '-p', '--resume', sessionId, '--fork-session', '--no-session-persistence',
    '--safe-mode', '--setting-sources', '', '--permission-mode', 'dontAsk', '--allowedTools', READ_TOOLS.join(','),
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
    '--max-budget-usd', String(PER_REVIEW_BUDGET_USD), '--output-format', 'json',
  ];
}

/** Run the fork in the session's folder (a session is found by the folder it ran in). */
export function runFork({ prompt, cwd, ...session }) {
  const [cmd, ...pre] = claudeCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...pre, ...forkArgs(session)], { cwd, windowsHide: true, env: reviewerEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed;
      try { parsed = JSON.parse(out); } catch { return reject(new Error(`fork exited ${code}: ${(err || out).slice(0, 500)}`)); }
      const answer = parsed.is_error ? null : parseForkAnswer(parsed.result);
      if (answer) return resolve({ ...answer, result: parsed });
      const e = new Error(`fork gave no usable answer: ${String(parsed.result || parsed.subtype || '').slice(0, 500)}`);
      e.result = parsed;
      reject(e);
    });
    child.stdin.end(prompt);
  });
}

const squash = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Tie a proposal to the user's own words: the quote must really be in a turn the user
 * typed. Code checks it, so text from a tool result or a web page cannot pass as the
 * user's. Returns the evidence in the form `isAnchored` reads ("USER #n: …").
 */
export function evidenceOf(item, userTurns) {
  const quote = squash(item.quote);
  const turn = quote.length >= 8 ? userTurns.find((t) => squash(t.text).includes(quote)) : null;
  return turn ? `USER #${turn.n}: "${String(item.quote).trim()}". ${item.why || ''}`.trim() : String(item.why || '');
}

/** Write the proposals. What a file already owns goes to the evaluation queue, which reads that file. */
export async function saveItems(db, session, reviewId, items, opts, userTurns) {
  const results = [];
  const owned = [];
  for (const raw of items) {
    const item = { ...raw, evidence: evidenceOf(raw, userTurns) };
    const autonomy = recordedAutonomy(isAnchored(item.evidence, userTurns), opts.autonomy);
    const payload = { cwd: session.cwd, memory_dir: memoryDirFor({ cwd: session.cwd }), trigger: 'fork', session_id: session.id, items: [item] };
    const [r] = apply(db, payload, { actor: 'background', autonomy, ownerCheck: true });
    if (r?.status === 'has_owner') owned.push(item);
    // A patch answers with the file's name; the notice says what was learned.
    results.push({ ...r, title: raw.title || r?.title });
  }
  if (owned.length) await applyLearnings(db, session, reviewId, owned, opts, { userTurns });
  const said = results.filter((r) => ['created', 'patched', 'queued'].includes(r?.status))
    .map((r) => (r.status === 'queued' ? `⏳ waiting for approval: ${r.title}` : `📝 ${r.status === 'created' ? 'learned' : 'updated'}: ${r.title}`));
  if (said.length) db.prepare('INSERT INTO notices (ts, session_id, project, text) VALUES (?, ?, ?, ?)').run(Date.now(), session.id, session.project, said.join('\n'));
  return results;
}

/**
 * What the fork itself cost. Resuming a session that had already ended makes Claude Code
 * restore its running total, so `total_cost_usd` also holds what the session had spent:
 * the last `cost-state` of the transcript says how much. `modelUsage` carries that total
 * too while `usage` is the fork's alone, so more tokens there means it was restored.
 * `entries` are read after the fork ran: a session that ends right after the hook writes
 * its `cost-state` while the fork is starting.
 */
export function forkUsage(result, entries) {
  const usage = usageOf(result);
  const total = Object.values(result?.modelUsage || {}).reduce((n, m) => n + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0), 0);
  if (total <= usage.cacheRead + usage.cacheWrite) return usage;
  const before = entries.findLast((e) => e?.type === 'cost-state' && Number(e.totalCostUSD) <= usage.cost);
  return { ...usage, cost: usage.cost - (Number(before?.totalCostUSD) || 0) };
}

/** First words of the first turn the user typed from `from` on, to tell the fork where the stretch starts. */
function stretchStart(entries, from) {
  if (!from) return '';
  const first = entries.slice(from).find(isHumanPrompt);
  const c = first?.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((b) => b.type === 'text')?.text : '';
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 100);
}

/** The name a learning is recorded under: the folder of a SKILL.md, else the file's name. */
function savedName(file) {
  const f = String(file || '');
  return skillNameFromPath(f) || path.basename(f);
}

/** Review `session` with a fork and save what it proposes. Returns a short status. */
export async function forkReview(db, sessionId, { trigger = 'periodic', from = null } = {}) {
  const opts = options();
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  if (!session?.transcript_path || !fs.existsSync(session.transcript_path)) return 'no-transcript';
  const entries = readTranscript(session.transcript_path);
  const { model, effort, version } = sessionModel(entries);
  const base = { sessionId, mode: 'fork', trigger, model, sessionStartedAt: session.started_at };
  if (monthSpend(db) >= opts.monthlyBudgetUsd) {
    insertReview(db, { ...base, status: 'skipped', detail: 'monthly budget reached' });
    return 'budget';
  }
  // A session open since before an update runs the older version, whose prefix is another
  // one: the copy would write the whole context to the cache again (US$ 1.70 measured,
  // against 0.46). The cursor stays: the end-of-session review reads the stretch.
  const installed = version && installedVersion();
  if (installed && installed !== version) {
    insertReview(db, { ...base, status: 'skipped', detail: `the session runs Claude Code ${version} and ${installed} is installed: the copy could not use its prompt cache` });
    return 'version';
  }
  const start = from ?? session.review_cursor ?? 0;
  const digest = buildDigest(entries, { fromLine: start });
  const started = Date.now();
  let answer;
  try {
    answer = await runFork({
      prompt: forkPrompt({ since: stretchStart(entries, start), state: sessionStateText(db, sessionId, { audience: 'claude' }), memoryDir: memoryDirFor({ cwd: session.cwd }) }),
      cwd: session.cwd, sessionId, model, effort,
    });
  } catch (err) {
    // The cursor stays: the end-of-session review reads the stretch.
    insertReview(db, { ...base, status: 'failed', detail: String(err.message).slice(0, 1000), usage: forkUsage(err.result, readTranscript(session.transcript_path)), durationMs: Date.now() - started });
    logError(db, 'fork-review', err);
    return 'failed';
  }
  const reviewId = insertReview(db, {
    ...base, status: 'ok', turns: digest.humanTurns, usage: forkUsage(answer.result, readTranscript(session.transcript_path)), durationMs: Date.now() - started,
    detail: `context ${contextTokens(entries)}; repeated: ${answer.repeated.length} (${answer.repeated.filter((r) => r.loaded).length} with the rule loaded)`,
  });
  const results = await saveItems(db, session, reviewId, answer.items, opts, digest.userTurns);
  for (const r of answer.repeated) {
    recordRepeat(db, session, { learningId: recordMiss(db, session, savedName(r.file), reviewId), file: r.file, quote: r.quote, loaded: typeof r.loaded === 'boolean' ? r.loaded : null, source: 'fork', reviewId });
  }
  const n = (s) => results.filter((r) => r?.status === s).length;
  db.prepare('UPDATE reviews SET learned = ?, patched = ? WHERE id = ?').run(n('created'), n('patched'), reviewId);
  db.prepare('UPDATE sessions SET review_cursor = MAX(COALESCE(review_cursor, 0), ?) WHERE id = ?').run(entries.length, sessionId);
  return 'ok';
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[argv[i].slice(2)] = true;
    else args[argv[i++].slice(2)] = next;
  }
  return args;
}

/** Ask the fork and print its answer with the cost; reads and writes no Ouroboros state. */
async function dryRun(args) {
  const entries = readTranscript(args.transcript);
  const { model, effort } = sessionModel(entries);
  const from = Number(args.from) || 0;
  const started = Date.now();
  const report = { session: args.session, project: projectIdFor(args.cwd), model, effort, context: contextTokens(entries) };
  try {
    const a = await runFork({ prompt: forkPrompt({ since: stretchStart(entries, from), memoryDir: memoryDirFor({ cwd: args.cwd }) }), cwd: args.cwd, sessionId: args.session, model, effort });
    const { userTurns } = buildDigest(entries, { fromLine: from });
    Object.assign(report, { usage: forkUsage(a.result, entries), steps: a.result.num_turns, items: a.items.map((i) => ({ ...i, anchored: isAnchored(evidenceOf(i, userTurns), userTurns) })), repeated: a.repeated });
  } catch (err) {
    Object.assign(report, { error: err.message, usage: forkUsage(err.result, entries) });
  }
  console.log(JSON.stringify({ ...report, seconds: Math.round((Date.now() - started) / 1000) }, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args['dry-run']) return dryRun(args);
  if (args.data) process.env.CLAUDE_PLUGIN_DATA = args.data;
  const db = openDb();
  try {
    await forkReview(db, args.session, { trigger: args.trigger, from: args.from === undefined ? null : Number(args.from) });
  } catch (err) {
    logError(db, 'fork-review', err);
  } finally {
    db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
