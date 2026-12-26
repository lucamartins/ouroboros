// Saved rules the user had to repeat (§9.2, v0.28): the figure that says whether learning
// works. The correction rate cannot: it also counts what the user says for the first time
// (feedback on a new screen, a bug in the product). Here each correction the instrument
// found is set against the rules saved before the session began, and a model says which of
// them ask for what a rule already says. Words in common cannot tell: the user may write
// in one language and the rules be saved in another.
import path from 'node:path';
import { options } from './config.mjs';
import { logError, monthSpend } from './db.mjs';
import { bumpMiss, insertReview, runModel, usageOf } from './review-worker.mjs';

/** Newest rules first; past this many the oldest are left out of the prompt. */
const MAX_RULES = 300;

export const REPEATS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['repeats'],
  properties: {
    repeats: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['correction', 'rule', 'asks', 'same', 'why'],
        properties: { correction: { type: 'integer' }, rule: { type: 'integer' }, asks: { type: 'string' }, same: { type: 'boolean' }, why: { type: 'string' } },
      },
    },
  },
};

/**
 * What Ouroboros had saved, and still applies, when the session began: one entry per
 * ledger batch and learning. A rule saved during the session is not one the user repeats:
 * the correction may be what taught it.
 */
export function rulesBefore(db, session) {
  return db.prepare(`
    SELECT w.learning_id, w.title, w.why, w.file, MAX(w.ts) ts FROM writes w JOIN learnings l ON l.id = w.learning_id
    WHERE l.status = 'active' AND w.op IN ('create', 'patch') AND w.reverted_at IS NULL AND w.title IS NOT NULL AND w.ts < ?
      AND (l.project IS NULL OR l.project = ? OR l.scope = 'global') AND w.file NOT LIKE '%MEMORY.md'
    GROUP BY w.learning_id, w.title ORDER BY ts DESC LIMIT ?`).all(session.started_at || 0, session.project, MAX_RULES);
}

const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

export function repeatsPrompt({ corrections, rules }) {
  return `A user corrected a coding assistant during a session. Before that session began, the rules below were already saved for the assistant to follow. Find the corrections that make the user REPEAT a saved rule: had the assistant followed that rule, the user would not have needed to say this.

- The correction must ask for the same thing the rule says. The same subject, screen or feature is not enough.
- First-time feedback about a product, a design or a result, a bug report, a question and new information are not repeats, even when a general rule ("make screens intuitive") could be stretched to cover them.
- A reminder counts ("did you already update the X page?" when a rule says to always update it).
- When in doubt, leave it out. An empty list is the usual answer.
- The two may be in different languages.

Saved rules:
${rules.map((r, i) => `R${i + 1}. ${oneLine(r.title, 200)}${r.why ? ` — ${oneLine(r.why, 240)}` : ''}`).join('\n')}

Corrections, in the user's words:
${corrections.map((c, i) => `C${i + 1}. ${oneLine(c.quote, 400)}`).join('\n')}

For each candidate give the numbers of the correction and of the one rule, in "asks" what the user asks for in this correction, in "same" whether the rule itself already states that very request (true), or only a general principle, a neighbouring topic or a rule for another screen, document or step it could be derived from (false), and in "why" a short reason. Only the true ones count.`;
}

/**
 * Record that the user repeated something already written, once per session and rule
 * (whoever noticed: the check, the end-of-session reviewer or the background copy), and
 * count the miss on the learning when Ouroboros wrote it. Returns whether it is new.
 */
export function recordRepeat(db, session, { learningId = null, file = null, rule = null, quote = null, loaded = null, source, reviewId = null, ts = Date.now(), suggest = true }) {
  const learning = learningId ? db.prepare('SELECT * FROM learnings WHERE id = ?').get(learningId) : null;
  const known = db.prepare(`SELECT 1 FROM repeats WHERE session_id = ? AND ((learning_id IS NOT NULL AND learning_id = ? AND (rule IS ? OR source <> ?))
    OR (learning_id IS NULL AND lower(file) = lower(?)))`).get(session.id, learningId, rule, source, file || '');
  if (!known) db.prepare('INSERT INTO repeats (session_id, review_id, learning_id, file, rule, quote, loaded, source, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(session.id, reviewId, learningId, file || learning?.path || null, rule || learning?.title || (file ? path.basename(file) : null),
      quote ? String(quote).slice(0, 500) : null, loaded === null ? null : loaded ? 1 : 0, source, ts);
  if (learning) bumpMiss(db, session, learning, reviewId || 0, ts, { rule, suggest });
  return !known;
}

/**
 * Which of a session's corrections repeat a saved rule. No model call when there is
 * nothing to compare. Returns { found: [{ correction, rule, why }], usage }.
 */
export async function findRepeats({ corrections, rules, model }) {
  if (!corrections.length || !rules.length) return { found: [], usage: usageOf(null) };
  const result = await runModel({ prompt: repeatsPrompt({ corrections, rules }), schema: REPEATS_SCHEMA, model });
  const seen = new Set();
  const found = [];
  for (const r of result.structured_output.repeats || []) {
    const correction = corrections[r.correction - 1];
    const rule = rules[r.rule - 1];
    // One rule per correction; numbers that do not exist are ignored.
    if (!correction || !rule || r.same !== true || seen.has(r.correction)) continue;
    seen.add(r.correction);
    found.push({ correction, rule, why: r.why });
  }
  return { found, usage: usageOf(result) };
}

/**
 * Check the corrections of one instrument review and store the result (`reviews.repeats`,
 * NULL until a check completes). The cost goes in its own row, on the day it was spent.
 * Never throws: the correction count stands without it.
 */
export async function checkRepeats(db, session, reviewId, corrections, { model, trigger, ts = Date.now() }) {
  const rules = corrections.length ? rulesBefore(db, session) : [];
  const started = Date.now();
  const row = { sessionId: session.id, mode: 'repeats', trigger, model, sessionStartedAt: session.started_at };
  try {
    const { found, usage } = await findRepeats({ corrections, rules, model });
    db.prepare('UPDATE reviews SET repeats = ? WHERE id = ?').run(found.length, reviewId);
    if (corrections.length && rules.length) insertReview(db, { ...row, status: 'ok', detail: `${found.length} of ${corrections.length} corrections repeat a saved rule`, usage, durationMs: Date.now() - started });
    for (const f of found) recordRepeat(db, session, { learningId: f.rule.learning_id, file: f.rule.file, rule: f.rule.title, quote: f.correction.quote, source: 'check', reviewId, ts, suggest: trigger !== 'backfill' });
    return found.length;
  } catch (err) {
    insertReview(db, { ...row, status: 'failed', detail: oneLine(err.message, 500), usage: usageOf(err.result), durationMs: Date.now() - started });
    logError(db, 'review-worker:repeats', err);
    return null;
  }
}

/** Check the reviews not checked yet (measured before v0.28, or whose check failed), newest first, within the month's budget. */
export async function backfillRepeats(db, { days = 60, limit = 100, dryRun = false } = {}) {
  const pending = db.prepare(`
    SELECT r.id, r.session_id, r.ts FROM reviews r WHERE r.instrument = 'corrections' AND r.status = 'ok' AND r.repeats IS NULL AND r.ts >= ?
      AND r.session_id NOT IN (SELECT id FROM sessions WHERE control = 1)
    ORDER BY r.ts DESC LIMIT ?`).all(Date.now() - days * 86_400_000, limit);
  if (dryRun) return { pending: pending.length };
  const out = { checked: 0, repeats: 0, failed: 0, stopped: null };
  for (const r of pending) {
    const opts = options();
    if (monthSpend(db) >= opts.monthlyBudgetUsd) { out.stopped = 'monthly budget reached'; break; }
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(r.session_id);
    if (!session) continue;
    const corrections = db.prepare('SELECT quote FROM corrections WHERE review_id = ? ORDER BY id').all(r.id);
    const n = await checkRepeats(db, session, r.id, corrections, { model: opts.reviewerModel, trigger: 'backfill', ts: r.ts });
    if (n === null) out.failed++;
    else { out.checked++; out.repeats += n; }
  }
  return out;
}
