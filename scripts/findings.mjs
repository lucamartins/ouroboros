// Findings of the whole-set review (set-review.mjs, §6.8): what only shows when the files of
// a project are read together, such as two rules that contradict each other. A finding may
// change several files at once, so it is not a changeset (one file, many learnings): it
// carries its own quotes and edits. It always waits for the user; approving writes every
// file in one ledger batch, so one undo reverts them all.
import path from 'node:path';
import { applyEdits, MAX_REMOVED_CHARS } from './changesets.mjs';
import { writeTexts } from './curator.mjs';
import { parseFrontmatter } from './inventory.mjs';
import { inInstalledPlugin, knowledgeKind, PATCHABLE } from './knowledge.mjs';
import { normalize, readKnowledgeFile } from './paths.mjs';
import { moveSections } from './sections.mjs';

/** Turning a copied section into a pointer removes more than a correction does; the user sees the whole diff first. */
const MAX_REMOVED = MAX_REMOVED_CHARS * 5;

export const FINDING_TYPES = {
  contradiction: 'Contradiction',
  duplicate: 'Duplicate',
  missing_pointer: 'Missing pointer',
  trigger: 'Description',
  structure: 'Structure',
  split: 'Large skill',
};

const parse = (s, fallback) => { try { return JSON.parse(s) ?? fallback; } catch { return fallback; } };
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** A stored finding with its JSON columns read. */
export function readFinding(row) {
  return row ? { ...row, evidence: parse(row.evidence, []), changes: parse(row.changes, []), elsewhere: parse(row.elsewhere, []), projects: parse(row.projects, []) } : null;
}

export function getFinding(db, id) {
  return readFinding(db.prepare('SELECT * FROM findings WHERE id = ?').get(id));
}

export function waitingFindings(db) {
  return db.prepare("SELECT * FROM findings WHERE status = 'waiting' ORDER BY id").all().map(readFinding);
}

/**
 * The changes against the files as they are now: [{ file, before, after, description }], one per
 * file, or { error }. All or nothing: half of a contradiction corrected is still one. A change
 * may also move a section of a SKILL.md to a reference file ({ file, move, to, pointer }, see
 * sections.mjs): that file comes right after its skill, with `support` and maybe no `before`.
 */
export function fitChanges(changes) {
  if (!Array.isArray(changes) || !changes.length) return { error: 'no change was proposed' };
  const byFile = new Map();
  for (const c of changes) {
    if (!c?.file || !path.isAbsolute(String(c.file))) return { error: 'a change names no file' };
    const file = path.resolve(String(c.file));
    if (!byFile.has(normalize(file))) byFile.set(normalize(file), { file, edits: [] });
    const { file: _, ...edit } = c;
    byFile.get(normalize(file)).edits.push({ ...edit, corrects: true });
  }
  const files = [];
  for (const { file, edits } of byFile.values()) {
    const name = path.basename(file);
    if (!PATCHABLE.has(knowledgeKind(file)) || inInstalledPlugin(file)) return { error: `${name} is not a knowledge file Ouroboros may change` };
    const before = readKnowledgeFile(file);
    if (before === null) return { error: `${name} no longer exists` };
    const moves = edits.filter((e) => e.move !== undefined);
    const { after, applied, rejected } = applyEdits(before, edits.filter((e) => e.move === undefined), { maxRemoved: MAX_REMOVED });
    if (rejected.length || (!applied.length && !moves.length)) return { error: `${name}: ${rejected.map((r) => r.reason).join('; ') || 'nothing to apply'}` };
    const description = applied.findLast((e) => e.description !== undefined)?.description;
    if (!moves.length) { files.push({ file, before, after, edits: applied, description }); continue; }
    if (name.toLowerCase() !== 'skill.md') return { error: `${name}: only a SKILL.md has sections to move` };
    const split = moveSections(after, moves);
    if (split.error) return { error: `${name}: ${split.error}` };
    files.push({ file, before, after: split.after, edits: [...applied, ...split.parts.map((p) => ({ move: p.heading, to: p.to, pointer: p.pointer, text: p.text }))], description });
    for (const [to, text] of split.moved) {
      const target = path.join(path.dirname(file), ...to.split('/'));
      if (byFile.has(normalize(target))) return { error: `${to} is both edited and moved into` };
      const was = readKnowledgeFile(target);
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      files.push({ file: target, before: was, after: `${was?.trim() ? `${was.trimEnd()}${eol}${eol}` : ''}${text}${eol}`, edits: [], support: true });
    }
  }
  return { files };
}

/** Whether the files still say what the finding quotes. */
export function stillQuoted(finding) {
  return finding.evidence.every((e) => squash(readKnowledgeFile(e.file)).includes(squash(e.quote)));
}

/** Write a finding's changes; `changes` replaces the proposed ones (the user's own version). */
export function applyFinding(db, id, { changes } = {}) {
  const f = getFinding(db, id);
  if (!f || f.status !== 'waiting') return { status: 'not_found', reason: 'no finding waiting with that id' };
  if (!changes && !f.changes.length) return { status: 'invalid', reason: 'it proposes no exact change: edit the files, then mark it done' };
  const fit = fitChanges(changes || f.changes);
  if (fit.error) return changes ? { status: 'invalid', reason: fit.error } : { status: 'stale', reason: `the change no longer fits (${fit.error}): edit it in /ouroboros:inbox, or reject it` };
  const r = writeTexts(db, {
    files: fit.files.map(({ file, before, after, description, support }) => ({ file, after, expectBefore: before, description, support })),
    title: f.title, why: [f.harm, f.checked ? `Checked: ${f.checked}` : null].filter(Boolean).join('\n'), confidence: 0.9, trigger: 'set', actor: 'manual',
  });
  if (r.status !== 'patched') return r;
  db.prepare("UPDATE findings SET status = 'applied', batch = ?, changes = ?, decided_at = ? WHERE id = ?").run(r.batch, JSON.stringify(changes || f.changes), Date.now(), id);
  return { ...r, title: f.title };
}

/** Close a finding without writing: `rejected` (never proposed again) or `done` (the user changed the files). */
export function closeFinding(db, id, status, reason) {
  const f = getFinding(db, id);
  if (!f || f.status !== 'waiting') return { status: 'not_found', reason: 'no finding waiting with that id' };
  db.prepare('UPDATE findings SET status = ?, note = COALESCE(?, note), decided_at = ? WHERE id = ?').run(status, reason || null, Date.now(), id);
  return { status: status === 'done' ? 'fixed' : 'rejected_by_user', title: f.title };
}

/** A finding as the dashboard shows it. */
export function findingView(f) {
  const fit = f.changes.length ? fitChanges(f.changes) : null;
  return {
    id: f.id, kind: f.type, label: FINDING_TYPES[f.type] || f.type, title: f.title, harm: f.harm, checked: f.checked, note: f.note, created_at: f.created_at,
    yours: !!f.owner_decides, evidence: f.evidence, elsewhere: f.elsewhere, problem: fit?.error || null,
    files: fit?.files?.map(({ file, before, edits }) => ({
      // A description is shown like any other replaced text.
      file, edits: edits.map((e) => (e.description === undefined ? e : { old: parseFrontmatter(before).data.description || '', new: e.description })),
    })) || [],
  };
}
