// Full-context background review (option `fork_review`). A copy of the running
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
//   node fork-review.mjs --session <id> [--trigger periodic|steps] [--from <line>] [--data <dir>]
//   node fork-review.mjs --session <id> --transcript <file> --cwd <dir> --dry-run
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { options } from './config.mjs';
import { fileDisplayName } from './changesets.mjs';
import { apply } from './curator.mjs';
import { logError, monthForkSpend, openDb } from './db.mjs';
import { memoryDirFor, projectIdFor, skillNameFromPath } from './paths.mjs';
import { recordRepeat } from './repeats.mjs';
import { applyLearnings, claudeCommand, insertReview, isAnchored, recordedAutonomy, recordMiss, reviewerEnv, usageOf } from './review-worker.mjs';
import { forkPrompt, MAX_ITEMS } from './review-prompt.mjs';
import { sessionStateText } from './session-state.mjs';
import { buildDigest, contextTokens, isHumanPrompt, readTranscript } from './transcript.mjs';

const TIMEOUT_MS = 10 * 60 * 1000;
const PER_REVIEW_BUDGET_USD = 5; // a cold cache (a session open since before an update) takes up to 3
const READ_TOOLS = ['Read', 'Grep', 'Glob'];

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
    .map((r) => (r.status === 'queued' ? `⏳ waiting for approval: ${r.title}` : `📝 ${r.status === 'created' ? 'learned' : `updated ${fileDisplayName(r.path)}`}: ${r.title}`));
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
  if (monthForkSpend(db) >= opts.forkReviewBudgetUsd) {
    insertReview(db, { ...base, status: 'skipped', detail: 'monthly budget of background copy reviews reached' });
    return 'budget';
  }
  // A session open since before an update runs the older version, whose prefix is another
  // one: its first copy writes the whole context to the cache again (US$ 1.80 to 2.70
  // measured, against 0.30 to 0.70), the next ones read what that one wrote. v0.28 skipped
  // them all, and long sessions, which teach the most, are the ones that outlive an update.
  const installed = version && installedVersion();
  const cold = installed && installed !== version ? `; cold cache: the session runs Claude Code ${version}, the copy ${installed}` : '';
  const start = from ?? session.review_cursor ?? 0;
  const digest = buildDigest(entries, { fromLine: start });
  const started = Date.now();
  let answer;
  try {
    answer = await runFork({
      prompt: forkPrompt({ lang: opts.learningLanguage, since: stretchStart(entries, start), state: sessionStateText(db, sessionId, { audience: 'claude' }), memoryDir: memoryDirFor({ cwd: session.cwd }) }),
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
    detail: `context ${contextTokens(entries)}; repeated: ${answer.repeated.length} (${answer.repeated.filter((r) => r.loaded).length} with the rule loaded)${cold}`,
  });
  const results = await saveItems(db, session, reviewId, answer.items, opts, digest.userTurns);
  for (const r of answer.repeated) {
    recordRepeat(db, session, { learningId: recordMiss(db, session, savedName(r.file), reviewId), file: r.file, quote: r.quote, loaded: typeof r.loaded === 'boolean' ? r.loaded : null, source: 'fork', reviewId });
  }
  const n = (s) => results.filter((r) => r?.status === s).length;
  // Why a proposal was not written is kept: a refusal nobody sees looks like a review that found nothing.
  const refused = results.filter((r) => !['created', 'patched', 'queued', 'has_owner'].includes(r?.status)).map((r) => `${r?.title || '(untitled)'}: ${r?.reason || r?.status}`);
  db.prepare("UPDATE reviews SET learned = ?, patched = ?, detail = detail || ? WHERE id = ?")
    .run(n('created'), n('patched'), refused.length ? `; not saved: ${refused.join(' | ').slice(0, 1500)}` : '', reviewId);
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
    const a = await runFork({ prompt: forkPrompt({ lang: options().learningLanguage, since: stretchStart(entries, from), memoryDir: memoryDirFor({ cwd: args.cwd }) }), cwd: args.cwd, sessionId: args.session, model, effort });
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
