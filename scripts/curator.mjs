// The only writer of Ouroboros learnings. Deterministic: validates, filters secrets,
// routes, deduplicates, enforces budgets, writes atomically and records every file
// change in the ledger so it can be undone.
//
//   node curator.mjs apply   [--file proposals.json]   (JSON on stdin otherwise)
//   node curator.mjs undo    [--id lrn_x | --last]
//   node curator.mjs forget  --match <id | name | text>
//   node curator.mjs inventory --cwd <dir> [--memory-dir <dir>] [--session <id>]
//   (all accept --data <dir>)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { options } from './config.mjs';
import { applyChangeset, applyEdits, claimsOf, fileDisplayName, pendingChangeset, queueEdit, rejectChangeset } from './changesets.mjs';
import { getMeta, logError, openDb, setMetaOnce } from './db.mjs';
import { listMemories, listMemoriesIn, listSkills, parseFrontmatter } from './inventory.mjs';
import { inInstalledPlugin, knowledgeKind, listedSkillPath, PATCHABLE, sameFile } from './knowledge.mjs';
import { claudeDir, classifyPath, gitRoot, globalInstructionsFile, memoryDirFor, normalize, ouroborosDir, projectIdFor, readKnowledgeFile, repoRoot } from './paths.mjs';
import { cleanPaths, findByName, findOwners, ruleFile } from './router.mjs';
import { addObservations, closeObservations, sessionStateText } from './session-state.mjs';
import { ensureSettingsFile, expandHome, loadSettings, routeFor } from './settings.mjs';
import { addedText, revertChange } from './textdiff.mjs';

// ---------- small helpers ----------

export function newId() {
  return `lrn_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

export function slug(s, max = 48) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, max).replace(/-+$/, '');
}

function trigrams(s) {
  const t = ` ${String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const set = new Set();
  for (let i = 0; i < t.length - 2; i++) set.add(t.slice(i, i + 3));
  return set;
}

export function similarity(a, b) {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

export const DUPLICATE_THRESHOLD = 0.6;

const SECRET_RE = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{10,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[opusr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bya29\.[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{30,}/,
  /\bhf_[A-Za-z0-9]{30,}/,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/,
  /\bre_[A-Za-z0-9]{20,}/,
  /\bwhsec_[A-Za-z0-9]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  // A bearer token written out (not "Bearer <token>" or "Bearer $TOKEN").
  /\bBearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{20,}/i,
];

/**
 * Patterns that capture a value: it is a secret unless it is plainly a placeholder or a
 * reference to where the secret lives ("$TOKEN", "<password>", "process.env.X").
 */
const SECRET_VALUE_RE = [
  // key = value, key: value
  { re: /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*['"`]?([^\s'"`]{8,})/gi },
  // scheme://user:password@host
  { re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:([^\s@/]{4,})@/gi },
  // "the password is hunter2hunter2": only what looks like a value (letters and digits), not a sentence
  { re: /\b(?:password|passwd|passphrase|senha|secret|token|api[_ -]?key)\s+(?:is|was|é)\s+['"`]?([^\s'"`]{8,})/gi, mixed: true },
];
const NOT_A_SECRET_VALUE = /^(?:\$\{|\$\(|\$[A-Za-z_][A-Za-z0-9_]*$|[<{[(%]|\*+$|x{3,}$|\.{3}|pass(?:word)?\b|secret\b|changeme\b|example|your[-_]|redacted|process\.env|os\.environ|env[.[]|getenv|null\b|none\b|true\b|false\b|undefined\b)/i;

function hasSecret(text) {
  const t = String(text);
  if (SECRET_RE.some((re) => re.test(t))) return true;
  for (const { re, mixed } of SECRET_VALUE_RE) {
    for (const m of t.matchAll(re)) {
      const v = m[1];
      if (NOT_A_SECRET_VALUE.test(v)) continue;
      if (mixed && !(/\d/.test(v) && /[A-Za-z]/.test(v))) continue;
      return true;
    }
  }
  return false;
}

export function containsSecret(...texts) {
  return texts.some((t) => t && hasSecret(t));
}

function yamlStr(s) {
  const v = String(s ?? '').replace(/\r?\n/g, ' ').trim();
  return /^[\s\-?:,[\]{}#&*!|>'"%@`]|[:#]\s|\s$/.test(v) || v === '' ? JSON.stringify(v) : v;
}

function readOrNull(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

export { gitRoot, memoryDirFor };

// ---------- ledger: transactional file writes ----------

class Batch {
  /** One ledger batch: the files of one operation, with what it learned (title) and why. */
  constructor(db, { actor, sessionId, title = null, why = null }) {
    this.db = db;
    this.id = crypto.randomBytes(6).toString('hex');
    this.actor = actor;
    this.sessionId = sessionId || null;
    this.title = title ? String(title).replace(/\s+/g, ' ').trim().slice(0, 300) : null;
    this.why = why ? String(why).trim().slice(0, 2000) : null;
    this.writes = [];
  }

  /** content === null removes the file; { link: target } creates a directory link. */
  write(file, content, { learningId, op }) {
    const before = readLinkOrFile(file);
    if (content && typeof content === 'object' && content.link) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.symlinkSync(content.link, file, process.platform === 'win32' ? 'junction' : 'dir');
      this.writes.push({ file, before, after: `@link:${content.link}`, learningId, op });
      return;
    }
    if (content === null) {
      if (before !== null) fs.rmSync(file, { force: true });
      // An archived skill leaves no empty folder behind (Claude Code would still list it).
      if (classifyPath(file) === 'skill') {
        try { if (!fs.readdirSync(path.dirname(file)).length) fs.rmdirSync(path.dirname(file)); } catch { /* keep */ }
      }
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, file);
    }
    this.writes.push({ file, before, after: content, learningId, op });
  }

  rollback() {
    for (const w of [...this.writes].reverse()) restore(w.file, w.before);
    this.writes = [];
  }

  commit() {
    const ts = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO writes (batch, learning_id, ts, op, actor, session_id, file, before, after, title, why)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const w of this.writes) stmt.run(this.id, w.learningId ?? null, ts, w.op, this.actor, this.sessionId, w.file, w.before, w.after, this.title, this.why);
  }
}

function readLinkOrFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return `@link:${fs.readlinkSync(file)}`;
  } catch {
    return null;
  }
  return readOrNull(file);
}

function restore(file, content) {
  const current = readLinkOrFile(file);
  if (current !== null && String(current).startsWith('@link:')) fs.unlinkSync(file);
  else if (current !== null && content === null) fs.rmSync(file, { force: true });
  if (content === null) {
    // Remove directories the write created, when empty (e.g. a skill folder).
    const dir = path.dirname(file);
    try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* keep */ }
    return;
  }
  if (String(content).startsWith('@link:')) {
    fs.symlinkSync(content.slice(6), file, process.platform === 'win32' ? 'junction' : 'dir');
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// ---------- rendering ----------

function renderMemory({ name, description, type, id, confidence, trigger, body }) {
  return [
    '---',
    `name: ${yamlStr(name)}`,
    `description: ${yamlStr(description)}`,
    'metadata:',
    `  type: ${type}`,
    '  origin: ouroboros',
    `  id: ${id}`,
    `  confidence: ${confidence}`,
    `  created: ${today()}`,
    `  trigger: ${trigger}`,
    '---',
    '',
    String(body || description).trim(),
    '',
  ].join('\n');
}

function renderSkill({ name, description, title, id, confidence, trigger, body }) {
  return [
    '---',
    `name: ${yamlStr(name)}`,
    `description: ${yamlStr(description)}`,
    'metadata:',
    '  origin: ouroboros',
    `  id: ${id}`,
    `  confidence: ${confidence}`,
    `  created: ${today()}`,
    `  trigger: ${trigger}`,
    '---',
    '',
    `# ${title}`,
    '',
    String(body || '').trim(),
    '',
  ].join('\n');
}

function indexLine(title, fileName, description) {
  return `- [${String(title).replace(/[[\]]/g, '')}](${fileName}) — ${String(description).replace(/\r?\n/g, ' ').trim()}`;
}

function withIndexLine(indexText, line, fileName) {
  const lines = (indexText ?? '').split(/\r?\n/).filter((l, i, a) => !(i === a.length - 1 && l === ''));
  const at = lines.findIndex((l) => l.includes(`](${fileName})`));
  if (at >= 0) lines[at] = line;
  else lines.push(line);
  return `${lines.join('\n')}\n`;
}

function withoutIndexLine(indexText, fileName) {
  if (indexText === null) return null;
  return `${indexText.split(/\r?\n/).filter((l) => l && !l.includes(`](${fileName})`)).join('\n')}\n`;
}

function countIndexEntries(indexText) {
  return (indexText ?? '').split(/\r?\n/).filter((l) => l.trim()).length;
}

/** Entries in the MEMORY.md index of a memory directory. */
export function indexEntriesIn(dir) {
  return countIndexEntries(readOrNull(path.join(dir, 'MEMORY.md')));
}

/** Replaces the top-level `description:` value, including any continuation lines (block or folded scalars). */
export function setDescription(text, description) {
  const fm = /^(﻿?---[ \t]*\r?\n)([\s\S]*?\r?\n)(---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!fm) return text;
  const lines = fm[2].split(/(?<=\n)/);
  const at = lines.findIndex((l) => /^description[ \t]*:/.test(l));
  if (at < 0) return text;
  let end = at + 1;
  while (end < lines.length && (/^[ \t]/.test(lines[end]) || !lines[end].trim())) end++;
  while (end > at + 1 && !lines[end - 1].trim()) end--; // keep blank lines that follow the value
  const eol = /\r\n$/.test(lines[at]) ? '\r\n' : '\n';
  lines.splice(at, end - at, `description: ${yamlStr(description)}${eol}`);
  return fm[1] + lines.join('') + fm[3] + text.slice(fm[0].length);
}

// ---------- apply ----------

function normalizeItem(raw, payload) {
  const item = { ...raw };
  delete item.ownFile; // set by code only (a file Ouroboros created), never by a proposal
  delete item.ownUntouched;
  delete item.oneFact;
  // One spelling of a file target for every check that follows: "~/.claude/CLAUDE.md"
  // names the same file as its absolute path, and must meet the same approval rules.
  if (typeof item.target === 'string' && path.isAbsolute(expandHome(item.target.trim()))) item.target = path.resolve(expandHome(item.target.trim()));
  if (item.op === 'write_file') return supportFile(item, payload);
  item.op = item.op === 'patch' ? 'patch' : 'create';
  // "profile" is the kind used before global facts moved to the global CLAUDE.md.
  // "preference" is the kind used until v0.33: with `paths` a rule, without them a skill.
  const legacy = item.kind === 'preference';
  if (legacy) item.kind = cleanPaths(item.paths).length ? 'rule' : 'skill';
  item.kind = ['memory', 'skill', 'global', 'rule'].includes(item.kind) ? item.kind : item.kind === 'profile' ? 'global' : 'memory';
  item.scope = item.scope === 'global' || item.kind === 'rule' || legacy ? 'global' : 'project';
  item.confidence = Math.min(0.9, Math.max(0.3, Number(item.confidence) || 0.6));
  item.trigger = payload.trigger || 'manual';
  item.projectDir = item.project_dir || payload.cwd || process.cwd();
  if (item.kind === 'memory' && item.scope === 'global') item.kind = 'global';
  if (item.kind === 'global') return item.op === 'create' ? globalFact(item) : { ...item, kind: 'instructions', scope: 'global' };
  if (item.kind === 'rule' && item.op === 'create') return ruleItem(item);
  if (item.kind === 'skill' && item.op === 'create' && !String(item.body || '').trim() && (item.text || legacy)) return factSkill(item);
  return item;
}

/** Folders of a skill that hold its support files, and what may be written there: text only. */
const SUPPORT_FILE_RE = /^(?:references?|templates?|scripts|examples|assets)(?:\/[\w][\w.-]*){1,2}$/;
const SUPPORT_EXT_RE = /\.(?:md|txt|json|ya?ml|toml|csv|sql|kql|graphql|html|css|jsx?|mjs|cjs|tsx?|py|rb|go|sh|ps1)$/i;
const MAX_SUPPORT_CHARS = 40_000;

/**
 * A whole support file of a skill (`references/<topic>.md`, `scripts/<check>.py`): depth
 * a task needs only sometimes, or a script it will need again. `skill` names the skill
 * (its folder, its SKILL.md or its name) and `file` the path inside it.
 */
function supportFile(item, payload) {
  const projectDir = item.project_dir || payload.cwd || process.cwd();
  const content = String(item.content ?? '');
  return {
    ...item, kind: 'skill', scope: item.scope === 'global' ? 'global' : 'project', projectDir, trigger: payload.trigger || 'manual',
    confidence: Math.min(0.9, Math.max(0.3, Number(item.confidence) || 0.6)),
    file: String(item.file || '').trim().replace(/\\/g, '/').replace(/^\.\//, ''),
    // What the inbox shows and the secret filter reads.
    content, body: content, title: String(item.title || item.file || '').trim(),
  };
}

/** Where a support file goes: { skill: SKILL.md, file } or { error }. */
function resolveSupportFile(item, settings) {
  const named = String(item.skill || '').trim();
  let skill = null;
  if (path.isAbsolute(expandHome(named))) {
    const p = path.resolve(expandHome(named));
    skill = /^skill\.md$/i.test(path.basename(p)) ? p : path.join(p, 'SKILL.md');
  } else if (named) {
    skill = findByName(skillsInScope(item, settings), named)?.file || null;
  }
  if (!skill || !fs.existsSync(skill)) return { error: `skill not found: ${named || '(none)'}` };
  if (inInstalledPlugin(skill)) return { error: PLUGIN_FILE };
  if (!SUPPORT_FILE_RE.test(item.file) || !SUPPORT_EXT_RE.test(item.file)) return { error: `not a support file of a skill: ${item.file || '(none)'} (use references/, templates/, scripts/, examples/ or assets/, and a text file)` };
  skill = listedSkillPath(skill, item.projectDir);
  const file = path.join(path.dirname(skill), ...item.file.split('/'));
  // A link inside the skill's folder must not lead the write out of it.
  let up = path.dirname(file);
  while (!fs.existsSync(up)) up = path.dirname(up);
  const root = fs.realpathSync(path.dirname(skill));
  const real = fs.realpathSync(up);
  if (real !== root && !real.startsWith(root + path.sep)) return { error: 'the support file would be written outside the skill' };
  return { skill, file };
}

/** Write a support file and make sure SKILL.md points at it: a file nothing names is never read. */
function writeSupportFile(db, batch, item, settings) {
  const t = resolveSupportFile(item, settings);
  if (t.error) return { status: 'rejected', reason: t.error };
  if (!item.content.trim()) return { status: 'rejected', reason: 'a support file needs its content' };
  if (item.content.length > MAX_SUPPORT_CHARS) return { status: 'rejected', reason: `the file has ${item.content.length} chars; the limit is ${MAX_SUPPORT_CHARS}` };
  const before = readOrNull(t.file);
  const eol = before?.includes('\r\n') ? '\r\n' : '\n';
  const content = `${item.content.replace(/\r\n/g, '\n').trimEnd()}\n`.replace(/\n/g, eol);
  if (before === content) return { status: 'rejected', reason: 'the file already says this' };
  // "Send the whole file" went wrong when most of what was there is gone.
  if (before !== null && before.length > 1000 && content.length < before.length / 2) return { status: 'rejected', reason: `the new content would drop most of ${item.file}; patch it instead` };
  const skillText = readOrNull(t.skill);
  const known = learningForPath(db, t.skill);
  const id = known?.id || newId();
  batch.write(t.file, content, { learningId: id, op: 'patch' });
  if (!skillText.includes(item.file)) {
    const line = `- \`${item.file}\`: ${String(item.pointer || item.title).replace(/\s+/g, ' ').trim()}`;
    batch.write(t.skill, appendToSection(skillText, /^#{1,6}\s+references\b/im.test(skillText) ? 'References' : 'Support files', line), { learningId: id, op: 'patch' });
  }
  const { data } = parseFrontmatter(skillText);
  const name = data.name || path.basename(path.dirname(t.skill));
  upsertLearning(db, {
    id, kind: 'skill', scope: known?.scope || 'global', name, title: known?.title || name, path: t.skill,
    confidence: item.confidence, trigger: item.trigger, session: known ? known.origin_session : 'native',
  });
  return { status: 'patched', id, kind: 'skill', path: t.file, title: `${name}/${item.file}` };
}

/** The one sentence a rule, a one-fact skill or a global fact states. */
function factText(item) {
  return String(item.text || item.append || item.body || item.description || item.title || '').replace(/\s+/g, ' ').trim();
}

const bullet = (text) => (/^[-*]\s/.test(text) ? text : `- ${text}`);

/**
 * A fact that matters only with certain files, on every project: a line in the user rule
 * of its topic, which Claude Code loads with those files. When the rule file exists the
 * item becomes an addition to it; when it does not, it is created with this first line.
 */
function ruleItem(item) {
  const text = factText(item);
  const topic = slug(item.topic || item.name || '', 32);
  if (!topic || !text) return { ...item, invalid: 'a rule needs a "topic" (one or two words) and a "text"' };
  const paths = cleanPaths(item.paths);
  if (!paths.length) return { ...item, invalid: 'a rule needs "paths" (the files it is about); what is about a topic goes in a skill' };
  const file = ruleFile(topic);
  const base = { ...item, scope: 'global', topicSlug: topic, paths, homeFile: file, factText: text, title: item.title || text.slice(0, 120) };
  return fs.existsSync(file) ? { ...base, op: 'patch', kind: 'rules', target: file, append: bullet(text), section: '' } : base;
}

/**
 * A skill proposed with one sentence (`text`) instead of a body: what is known about its
 * topic so far. When a skill of that name exists the sentence is added to it; when not, the
 * skill starts with it and grows with the topic.
 */
function factSkill(item) {
  const text = factText({ ...item, description: '', title: '' });
  const topic = String(item.topic || item.name || '').replace(/\s+/g, ' ').trim();
  const name = slug(item.name || topic, 56);
  if (!topic || !name || !text) return { ...item, invalid: 'a skill given as one fact needs a "name" (its topic, in one to three words) and a "text"' };
  const base = { ...item, name, factText: text, oneFact: true, factTitle: item.title || text.slice(0, 120) };
  const settings = loadSettings();
  const there = findByName(skillsInScope(item, settings).filter((s) => item.scope !== 'global' || normalize(s.file).startsWith(`${normalize(path.join(claudeDir(), 'skills'))}/`)), name);
  if (there) return { ...base, op: 'patch', target: there.file, append: bullet(text), section: '', title: base.factTitle, description: undefined };
  const heading = topic.replace(/[-_]+/g, ' ');
  return {
    ...base, title: base.factTitle, heading: heading[0].toUpperCase() + heading.slice(1), body: bullet(text),
    description: item.description || `What was learned about ${topic.replace(/-/g, ' ')}. Use whenever the task involves ${topic.replace(/-/g, ' ')}.`,
  };
}

/**
 * A fact valid on every project is an addition to the user's global CLAUDE.md, which
 * Claude Code loads in every session: at the end of `section` when given, else at the
 * end of the file. Like any change to a CLAUDE.md it waits for the user. When the user
 * has no such file it is not created here: it reads as its title (`readKnowledgeFile`)
 * and is written when the change is approved.
 */
function globalFact(item) {
  const text = String(item.text || item.append || item.body || item.description || item.title || '').replace(/\s+/g, ' ').trim();
  const file = globalInstructionsFile();
  return {
    ...item, op: 'patch', kind: 'instructions', scope: 'global', target: file, section: item.section || '',
    append: text && !/^[-*]\s/.test(text) ? `- ${text}` : text, title: item.title || text.slice(0, 120), globalFact: text,
  };
}

/** The lines of a markdown file that state something (bullets and prose), for duplicate checks. */
function statements(text) {
  return String(text || '').split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim())
    .filter((l) => l.length > 15 && !/^(#|<!--|```|\|)/.test(l))
    .map((l) => ({ text: l }));
}

/**
 * The same way-of-working rule already saved in another project is really a global
 * preference: it becomes a global fact instead of a copy project by project.
 */
function promoteToGlobal(db, item, payload) {
  if (item.op !== 'create' || item.kind !== 'memory' || !['feedback', 'user'].includes(item.memory_type)) return item;
  const title = String(item.title || '').trim();
  const description = String(item.description || title).replace(/\s+/g, ' ').trim();
  const dir = memoryDirFor({ memoryDir: payload.memory_dir, cwd: item.projectDir });
  const probe = `${slug(item.name || title)} ${title} ${description}`;
  const here = listMemoriesIn(dir).filter((m) => !m.index);
  if (findSimilar(here.map((m) => ({ text: `${m.name} ${m.description}` })), probe)) return item;
  // Memory directories outside the config folder are found through the folders sessions ran in.
  const cwds = db.prepare('SELECT cwd, MAX(started_at) last FROM sessions WHERE cwd IS NOT NULL GROUP BY cwd ORDER BY last DESC').all().map((r) => r.cwd);
  const elsewhere = findSimilar(listMemories(null, cwds).filter((m) => !m.index && normalize(path.dirname(m.file)) !== normalize(dir))
    .map((m) => ({ text: `${m.name} ${m.description}`, project: m.project })), probe);
  if (!elsewhere) return item;
  return { ...globalFact({ ...item, kind: 'global', text: description }), promoted: elsewhere.project };
}

/** Where a project's own skills live: the repository's main checkout (a worktree is temporary), else the folder. */
function projectRootOf(dir) {
  return repoRoot(dir) || gitRoot(dir) || dir;
}

function skillsInScope(item, settings) {
  const cwds = [projectRootOf(item.projectDir)];
  const out = listSkills(cwds);
  const route = routeFor(settings, item.projectDir);
  if (route) {
    const dir = path.resolve(expandHome(route.skillsDir));
    for (const d of safeList(dir)) {
      const file = path.join(dir, d, 'SKILL.md');
      const text = readOrNull(file);
      if (text === null) continue;
      const { data } = parseFrontmatter(text);
      out.push({ name: data.name || d, description: data.description || '', file });
    }
  }
  return out;
}

function safeList(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function findSimilar(candidates, text) {
  let best = null;
  for (const c of candidates) {
    const score = similarity(text, c.text);
    if (score >= DUPLICATE_THRESHOLD && (!best || score > best.score)) best = { ...c, score };
  }
  return best;
}

function budgetWarning(used, limit, settings, label) {
  return limit && used / limit >= settings.limits.consolidateAt
    ? `${label} at ${Math.round((used / limit) * 100)}% of its budget — consolidate soon`
    : undefined;
}

function upsertLearning(db, row) {
  db.prepare(`
    INSERT INTO learnings (id, kind, scope, memory_type, block, project, name, title, path, confidence, status, trigger, origin_session, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, confidence = MAX(learnings.confidence, excluded.confidence),
      status = 'active', updated_at = excluded.updated_at
  `).run(row.id, row.kind, row.scope, row.memory_type ?? null, row.block ?? null, row.project ?? null, row.name, row.title,
    row.path, row.confidence, row.trigger ?? null, row.session ?? null, Date.now(), Date.now());
}

function learningForPath(db, file) {
  const exact = db.prepare("SELECT * FROM learnings WHERE lower(path) = lower(?) AND status = 'active' ORDER BY updated_at DESC").get(file);
  if (exact || knowledgeKind(file) !== 'skill') return exact;
  // The same skill under its other name (a folder linked into the skills directory).
  const base = path.basename(file).toLowerCase();
  return db.prepare("SELECT * FROM learnings WHERE kind = 'skill' AND status = 'active' ORDER BY updated_at DESC").all()
    .find((l) => path.basename(l.path || '').toLowerCase() === base && sameFile(l.path, file));
}

function createMemory(db, batch, item, settings, payload) {
  const title = String(item.title || '').trim();
  const description = String(item.description || title).replace(/\s+/g, ' ').trim();
  if (!title || !String(item.body || description).trim()) return { status: 'rejected', reason: 'memory needs a title and a body or description' };
  const type = ['user', 'feedback', 'project', 'reference'].includes(item.memory_type) ? item.memory_type : 'project';
  const dir = memoryDirFor({ memoryDir: payload.memory_dir, cwd: item.projectDir });
  const name = slug(item.name || title);
  const fileName = `${name}.md`;
  const file = path.join(dir, fileName);
  const indexFile = path.join(dir, 'MEMORY.md');

  const existing = listMemoriesIn(dir).filter((m) => !m.index);
  if (fs.existsSync(file)) return { status: 'duplicate', target: file, reason: `a memory named "${name}" already exists; patch it instead` };
  const probe = `${name} ${title} ${description}`;
  const dup = findSimilar(existing.map((m) => ({ text: `${m.name} ${m.description}`, file: m.file, name: m.name })), probe);
  if (dup) return { status: 'duplicate', target: dup.file, existing: dup.text, reason: 'a similar memory exists; patch it instead' };

  const indexText = readOrNull(indexFile);
  const entries = countIndexEntries(indexText) + 1;
  if (entries > settings.limits.memoryIndexLines) {
    return { status: 'over_budget', reason: `MEMORY.md would have ${entries}/${settings.limits.memoryIndexLines} entries; merge or forget memories first` };
  }
  const id = newId();
  batch.write(file, renderMemory({ name, description, type, id, confidence: item.confidence, trigger: item.trigger, body: item.body }), { learningId: id, op: 'create' });
  batch.write(indexFile, withIndexLine(indexText, indexLine(title, fileName, description), fileName), { learningId: id, op: 'create' });
  upsertLearning(db, { id, kind: 'memory', scope: 'project', memory_type: type, project: projectIdFor(item.projectDir || process.cwd()), name, title, path: file, confidence: item.confidence, trigger: item.trigger });
  return { status: 'created', id, kind: 'memory', path: file, title, warning: budgetWarning(entries, settings.limits.memoryIndexLines, settings, 'MEMORY.md') };
}

function createSkill(db, batch, item, settings, payload) {
  if (item.invalid) return { status: 'rejected', reason: item.invalid };
  const title = String(item.title || '').trim();
  const description = String(item.description || '').replace(/\s+/g, ' ').trim();
  if (!title || !description || !String(item.body || '').trim()) return { status: 'rejected', reason: 'skill needs a title, a description and a body' };
  if (description.length > settings.limits.skillDescriptionChars) {
    return { status: 'rejected', reason: `description has ${description.length} chars; the limit is ${settings.limits.skillDescriptionChars}` };
  }

  const route = item.scope === 'project' ? routeFor(settings, item.projectDir) : null;
  const base = slug(item.name || title);
  let dir;
  let link = null;
  if (item.scope === 'global') {
    dir = path.join(claudeDir(), 'skills', base);
  } else if (route) {
    dir = path.join(path.resolve(expandHome(route.skillsDir)), base);
    if (route.linkInto) link = path.join(path.resolve(expandHome(route.linkInto)), base);
  } else {
    dir = path.join(projectRootOf(item.projectDir), '.claude', 'skills', base);
  }
  const file = path.join(dir, 'SKILL.md');
  if (fs.existsSync(file) || (link && fs.existsSync(link))) return { status: 'duplicate', target: file, reason: `a skill named "${base}" already exists; patch it instead` };
  const dup = findSimilar(skillsInScope(item, settings).map((s) => ({ text: `${s.name} ${s.description}`, file: s.file, name: s.name })), `${base} ${title} ${description}`);
  if (dup) return { status: 'duplicate', target: dup.file, existing: dup.name, reason: `skill "${dup.name}" covers this; patch it instead` };

  const id = newId();
  batch.write(file, renderSkill({ name: base, description, title: item.heading || title, id, confidence: item.confidence, trigger: item.trigger, body: item.body }), { learningId: id, op: 'create' });
  if (link) batch.write(link, { link: dir }, { learningId: id, op: 'create' });
  upsertLearning(db, { id, kind: 'skill', scope: item.scope, project: item.scope === 'project' ? projectIdFor(item.projectDir) : null, name: base, title, path: file, confidence: item.confidence, trigger: item.trigger });
  const { absorbed, kept } = absorbMemories(db, batch, item, payload);
  return {
    status: 'created', id, kind: 'skill', path: file, title, ...(absorbed.length ? { absorbed } : {}),
    warning: kept.length ? `not archived, so still in the project's memory: ${kept.join('; ')}` : undefined,
  };
}

/**
 * The project memories a new skill replaces (`absorbs`: their paths): facts of one topic
 * saved one by one until there were enough for a skill. They are archived in the skill's own
 * ledger batch, so one undo removes the skill and brings them back. Only memories of the
 * item's project that Ouroboros wrote and nobody edited since; the others stay.
 */
function absorbMemories(db, batch, item, payload) {
  const absorbed = [];
  const kept = [];
  const dir = normalize(memoryDirFor({ memoryDir: payload?.memory_dir, cwd: item.projectDir }));
  for (const given of new Set((Array.isArray(item.absorbs) ? item.absorbs : []).map(String))) {
    const file = path.resolve(dir, expandHome(given.trim()));
    const l = db.prepare("SELECT * FROM learnings WHERE lower(path) = lower(?) AND kind = 'memory' AND status = 'active'").get(file);
    if (!l || normalize(path.dirname(file)) !== dir || l.pinned || !ownUntouched(db, file)) { kept.push(`${path.basename(file)} (${!l ? 'not a memory Ouroboros saved in this project' : l.pinned ? 'you chose to keep it' : 'edited by hand'})`); continue; }
    archiveMemory(db, batch, l);
    db.prepare("UPDATE learnings SET status = 'archived', updated_at = ? WHERE id = ?").run(Date.now(), l.id);
    absorbed.push(l.title);
  }
  return { absorbed, kept };
}

/** Move a memory to the archive and take its line out of MEMORY.md. */
function archiveMemory(db, batch, l) {
  const content = readOrNull(l.path);
  if (content === null) throw new Error(`file not found: ${l.path}`);
  batch.write(path.join(ouroborosDir(), 'archive', `${today()}-${l.id}-${path.basename(l.path)}`), content, { learningId: l.id, op: 'archive' });
  batch.write(l.path, null, { learningId: l.id, op: 'archive' });
  const indexFile = path.join(path.dirname(l.path), 'MEMORY.md');
  const idx = readOrNull(indexFile);
  if (idx !== null) batch.write(indexFile, withoutIndexLine(idx, path.basename(l.path)), { learningId: l.id, op: 'archive' });
}

function createRule(db, batch, item) {
  if (item.invalid) return { status: 'rejected', reason: item.invalid };
  const id = newId();
  const content = ['---', 'paths:', ...item.paths.map((p) => `  - ${JSON.stringify(p)}`), '---', '', `# ${String(item.topic || item.name).replace(/\s+/g, ' ').trim()}`, '', bullet(item.factText), ''].join('\n');
  batch.write(item.homeFile, content, { learningId: id, op: 'create' });
  upsertLearning(db, { id, kind: 'rules', scope: 'global', name: path.basename(item.homeFile, '.md'), title: item.title, path: item.homeFile, confidence: item.confidence, trigger: item.trigger });
  return { status: 'created', id, kind: 'rules', path: item.homeFile, title: item.title };
}

/** Whether Ouroboros created this file (so adding to it is not a change to something a person wrote). */
export function createdByOuroboros(db, file) {
  return !!db.prepare("SELECT 1 FROM learnings WHERE lower(path) = lower(?) AND status = 'active' AND origin_session IS NOT 'native'").get(path.resolve(String(file)));
}

/**
 * Whether a memory is still exactly what Ouroboros wrote: it created the file, every
 * later write of its started from what the previous one left, and the file is what the
 * last one left (the user never edited it by hand). Refining such a memory is Ouroboros
 * rewriting its own words, not the user's, so in `auto` it needs no approval; one hand
 * edit and the file is the user's again, for good. (Until v0.25 only the last write was
 * compared with the file, so an Ouroboros addition on top of a hand edit made the file
 * "untouched" again, and the next correction rewrote the user's line without asking.)
 */
export function ownUntouched(db, file) {
  const target = path.resolve(String(file));
  if (knowledgeKind(target) !== 'memory' || !createdByOuroboros(db, target)) return false;
  const all = db.prepare('SELECT before, after FROM writes WHERE lower(file) = lower(?) AND reverted_at IS NULL ORDER BY id').all(target);
  // This file's history starts with the write that created it (an earlier file of the same name is gone).
  const writes = all.slice(Math.max(0, all.findLastIndex((w) => w.before === null)));
  if (!writes.length || writes[0].before !== null) return false;
  for (let i = 1; i < writes.length; i++) if (writes[i].before !== writes[i - 1].after) return false;
  const last = writes[writes.length - 1];
  return last.after !== null && last.after === readOrNull(target);
}

const PLUGIN_FILE = 'it belongs to an installed plugin, whose next update would replace the change: save it where you own the file';

/** Resolve the file a patch targets: learning id, a knowledge file path, or a name. */
function resolvePatchTarget(db, item, settings, payload) {
  const target = String(item.target || '').trim();
  if (!target) return null;
  if (/^lrn_/.test(target)) {
    const l = db.prepare('SELECT * FROM learnings WHERE id = ?').get(target);
    if (l) return { file: l.path, kind: l.kind, learning: l };
  }
  if (path.isAbsolute(expandHome(target))) {
    const file = path.resolve(expandHome(target));
    const kind = knowledgeKind(file);
    if (!PATCHABLE.has(kind)) return { error: 'only memory, skill, rule and CLAUDE.md files can be patched' };
    if (inInstalledPlugin(file)) return { error: PLUGIN_FILE };
    return { file: kind === 'skill' ? listedSkillPath(file, item.projectDir) : file, kind };
  }
  if (item.kind === 'skill') {
    const s = findByName(skillsInScope(item, settings), target);
    return s ? { file: s.file, kind: 'skill' } : null;
  }
  const dir = memoryDirFor({ memoryDir: payload.memory_dir, cwd: item.projectDir });
  const file = path.join(dir, target.endsWith('.md') ? target : `${slug(target)}.md`);
  return fs.existsSync(file) ? { file, kind: 'memory' } : null;
}

/**
 * Add text at the end of a section: a markdown heading (until the next heading of the
 * same or higher level) or a bold bullet ("- **Topic**", until the next sibling bullet).
 * A section the file does not have yet is created at its end (until v0.29 the text was
 * added there without its heading, and read as part of whatever came last); without a
 * `section`, append at the end of the file.
 */
export function appendToSection(text, section, addition) {
  const add = String(addition || '').trim();
  if (!add) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const want = String(section || '').toLowerCase().replace(/[*`#]/g, '').trim();
  const norm = (l) => l.toLowerCase().replace(/[*`#]/g, '').replace(/^\s*[-*]\s+/, '').trim();
  let start = -1;
  let level = 0;
  let bullet = null;
  if (want) {
    for (let i = 0; i < lines.length; i++) {
      const h = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
      if (h && norm(h[2]).startsWith(want)) { start = i; level = h[1].length; break; }
      const b = /^(\s*)[-*]\s+\*\*(.+?)\*\*/.exec(lines[i]);
      if (b && norm(b[2]).startsWith(want)) { start = i; bullet = b[1]; break; }
    }
  }
  if (want && start < 0) {
    const body = text.replace(/\s+$/, '');
    return `${body}${body ? eol + eol : ''}## ${String(section).replace(/^[#\s]+/, '').trim()}${eol}${eol}${add.replace(/\r?\n/g, eol)}${eol}`;
  }
  let end = lines.length;
  if (start >= 0) {
    for (let i = start + 1; i < lines.length; i++) {
      const h = /^(#{1,6})\s/.exec(lines[i]);
      if (h && (bullet !== null || h[1].length <= level)) { end = i; break; }
      if (bullet !== null && lines[i].startsWith(bullet) && /^[-*]\s/.test(lines[i].slice(bullet.length))) { end = i; break; }
    }
  }
  while (end > start + 1 && end > 0 && !lines[end - 1].trim()) end--;
  const block = bullet !== null && !/^\s*[-*]\s/.test(add) ? `${bullet}- ${add}` : add;
  // A blank line after a heading (and before text added at the end of a file without a final newline).
  const prev = end > 0 ? lines[end - 1] : '';
  // Plain text directly under a list item would be read as a continuation of that item
  // (the text is trimmed, so "  except on Fridays" arrives unindented): it starts a paragraph of its own.
  let item = end - 1;
  while (item >= 0 && lines[item].trim() && !/^\s*(?:[-*+]|\d+[.)])\s/.test(lines[item])) item--;
  const glued = !/^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|```|~~~|\||>|<!--)/.test(block) && item >= 0 && item < end && !!lines[item].trim() && /^\s*(?:[-*+]|\d+[.)])\s/.test(lines[item]);
  const insert = /^#{1,6}\s/.test(prev) || glued || (start < 0 && lines[lines.length - 1] !== '') ? ['', block] : [block];
  lines.splice(end, 0, ...insert);
  return lines.join(eol);
}

function patchItem(db, batch, item, settings, payload) {
  const t = resolvePatchTarget(db, item, settings, payload);
  if (!t) return { status: 'rejected', reason: `patch target not found: ${item.target || '(none)'}` };
  if (t.error) return { status: 'rejected', reason: t.error };
  const before = readKnowledgeFile(t.file);
  if (before === null) return { status: 'rejected', reason: `file not found: ${t.file}` };

  if (item.factText) {
    const dup = findSimilar(statements(before), item.factText);
    if (dup) return { status: 'duplicate', target: t.file, existing: dup.text, reason: 'that is already saved there; patch that line instead' };
  }
  if (item.globalFact) {
    const dup = findSimilar(statements(before), item.globalFact);
    if (dup) return { status: 'duplicate', target: t.file, existing: dup.text, reason: 'your global CLAUDE.md already says this; patch that line instead' };
  }

  let after = before;
  const edit = editOf(item);
  if (edit) {
    // The same rules as changes composed by the editor (changesets.applyEdits).
    const r = applyEdits(before, [edit]);
    if (r.rejected.length) return { status: 'rejected', reason: `${r.rejected[0].reason} (${t.file})` };
    after = r.after;
  }
  if (item.description) {
    if (t.kind === 'skill' && item.description.length > settings.limits.skillDescriptionChars) {
      return { status: 'rejected', reason: `description has ${item.description.length} chars; the limit is ${settings.limits.skillDescriptionChars}` };
    }
    after = setDescription(after, item.description);
  }
  if (after === before) return { status: 'rejected', reason: 'patch changes nothing (give "old"/"new" or "description")' };
  if (containsSecret(addedText(before, after))) return { status: 'rejected', reason: 'patch would add something that looks like a secret' };
  return commitText(db, batch, t, after, item);
}

/** The text edit a patch item makes ({ append, section } or { old, new }), if any. */
function editOf(item) {
  if (item.append !== undefined) return { append: item.append, section: item.section || '', corrects: !!item.corrects };
  if (item.old !== undefined) return { old: item.old, new: item.new ?? '', corrects: !!item.corrects };
  return null;
}

/**
 * Whether a patch rewrites what its target says (rather than only adding to it): a
 * changed description, or an edit that is not a pure
 * insertion. Such a patch is a correction and waits for the user like any other.
 */
function rewritesText(db, item, settings, payload) {
  if (item.op !== 'patch') return false;
  const t = resolvePatchTarget(db, item, settings, payload);
  if (!t || t.error) return false;
  const before = readKnowledgeFile(t.file);
  if (before === null) return false;
  if (item.description) {
    // A description is one line: any change to it changes what it says.
    const { data } = parseFrontmatter(before);
    const one = (x) => String(x).replace(/\s+/g, ' ').trim();
    if (data.description && one(data.description) !== one(item.description)) return true;
  }
  const edit = editOf(item);
  if (!edit) return false;
  const r = applyEdits(before, [edit]);
  return r.applied.some((e) => e.rewrites);
}

/** Write new content to a patchable file through the ledger and record it as a learning. */
function commitText(db, batch, t, after, item) {
  const existing = learningForPath(db, t.file);
  const id = existing?.id || newId();
  batch.write(t.file, after, { learningId: id, op: 'patch' });
  if (t.kind === 'memory' && item.description) {
    const indexFile = path.join(path.dirname(t.file), 'MEMORY.md');
    const indexText = readOrNull(indexFile);
    const fileName = path.basename(t.file);
    if (indexText && indexText.includes(`](${fileName})`)) {
      const title = /\[([^\]]*)\]\(/.exec(indexText.split(/\r?\n/).find((l) => l.includes(`](${fileName})`)) || '')?.[1] || fileName;
      batch.write(indexFile, withIndexLine(indexText, indexLine(title, fileName, item.description), fileName), { learningId: id, op: 'patch' });
    }
  }
  // A stand-in memory that was just refined: the change waiting for the real file follows it.
  if (t.kind === 'memory' && existing) syncInterim(db, id, t.file);
  const { data } = parseFrontmatter(after);
  upsertLearning(db, {
    id, kind: t.kind, scope: existing?.scope || (t.kind === 'memory' ? 'project' : 'global'), memory_type: data.metadata?.type,
    name: data.name || path.basename(t.kind === 'skill' ? path.dirname(t.file) : t.file, '.md'),
    title: existing?.title || item.title || data.name || path.basename(t.file), path: t.file,
    confidence: item.confidence, trigger: item.trigger, session: existing ? existing.origin_session : 'native',
  });
  return { status: 'patched', id, kind: t.kind, path: t.file, title: existing?.title || data.name || path.basename(t.file) };
}

/**
 * Whether an item must wait for approval. Actors:
 *   manual     the user decided on this very item (inbox, dashboard): always written
 *   requested  Claude says the user asked for it in the session: skips the autonomy
 *              setting, never the rules below (the label is Claude's own, so it cannot
 *              be what lets a change to a CLAUDE.md, a rule file or existing text through)
 *   inloop | background  proposed by Claude or the reviewer
 */
export function needsApproval(item, actor, autonomy) {
  if (actor === 'manual') return false;
  // `full` (v0.26): the user chose to approve nothing. Corrections, changes to files a
  // person wrote and the reviewer's new skills are written too; the ledger undoes them.
  // What is held for where it came from (an item citing no user turn, a learning
  // backfill) arrives here as `queue`, so it still waits.
  if (autonomy === 'full') return false;
  // Corrections of existing knowledge, and changes to rule files or CLAUDE.md (written
  // by people, versioned with the project), always wait for the user. One exception, in
  // `auto` only: a memory Ouroboros created and nobody edited since (`ownUntouched`, set
  // by code) may be refined without asking; the ledger undoes it.
  if (item.corrects && !(item.ownUntouched && autonomy === 'auto')) return true;
  // (a rule file or a skill Ouroboros created is its own: `ownFile`)
  // Since v0.24 a skill a person wrote is such a file too: until then a line could be
  // added to it without asking, tracked project skills included. What waits is active
  // meanwhile as a project memory (`learnMeanwhile`), so approval decides where the
  // rule lives, not whether Claude knows it.
  if (!item.ownFile && item.op === 'patch' && item.target && path.isAbsolute(String(item.target)) && PERSON_WRITTEN.includes(knowledgeKind(item.target))) return true;
  // A support file is a change to its skill. One that replaces a file, or that later
  // sessions may run, is looked at first even in a skill Ouroboros created.
  if (item.op === 'write_file') return autonomy !== 'auto' || !item.ownFile || !!item.replaces || !/\.md$/i.test(item.file);
  // A new procedure written by the end-of-session reviewer: a small model, a digest of
  // the session (which carries tool errors and what the assistant made of tool output)
  // and nobody watching. A skill is instructions later sessions follow, so it gets a look
  // first, whatever the autonomy. Skills Claude saves in session, with the conversation
  // and the user in front of it, follow the autonomy setting.
  if (backgroundSkill(item, actor)) return true;
  if (actor === 'requested') return false;
  if (autonomy === 'auto') return false;
  if (autonomy === 'queue') return true;
  // hybrid: confident facts go in; skills and tentative items wait.
  return (item.kind === 'skill' && !item.oneFact) || item.confidence < 0.7;
}

/** Kinds of file a person writes: a change to one waits for them, unless Ouroboros created the file. */
const PERSON_WRITTEN = ['rules', 'instructions', 'skill'];

function backgroundSkill(item, actor) {
  // One sentence about a topic is a fact, not a procedure: it follows the autonomy setting.
  return actor === 'background' && item.op !== 'patch' && item.kind === 'skill' && !item.oneFact;
}

/** Why a proposal waits, for the line the session shows. */
function waitReason(item, actor, autonomy) {
  if (backgroundSkill(item, actor)) return 'waiting for approval: a skill proposed by the end-of-session review is always confirmed (/ouroboros:inbox or the dashboard)';
  if (item.corrects) return 'waiting for approval: it rewrites existing text (/ouroboros:inbox or the dashboard)';
  if (needsApproval(item, 'requested', 'auto')) return 'waiting for approval: changes to a file you wrote (a CLAUDE.md, a rule file, one of your skills) are always confirmed (/ouroboros:inbox or the dashboard)';
  return `waiting for approval (autonomy: ${autonomy}; /ouroboros:inbox or the dashboard)`;
}

/**
 * Write the whole new text of knowledge files whose edits were validated, all of them or
 * none, in one transaction and one ledger batch, so one undo reverts them together.
 * `files`: [{ file, after, expectBefore, description, support }]; `support` marks a file that
 * takes text moved out of the SKILL.md just before it in the list, and may not exist yet.
 */
export function writeTexts(db, { files, title, why = null, confidence = 0.6, trigger = 'session_end', actor = 'background', sessionId = null }) {
  const kinds = files.map((f) => knowledgeKind(f.file));
  if (!files.length || kinds.some((k) => !PATCHABLE.has(k))) return { status: 'rejected', reason: 'only memory, skill, rule and CLAUDE.md files can be changed' };
  const batch = new Batch(db, { actor, sessionId, title, why });
  try {
    db.exec('BEGIN IMMEDIATE');
    const refuse = (status, reason) => { batch.rollback(); db.exec('ROLLBACK'); return { status, reason }; };
    let result = null;
    for (const [i, { file, after, expectBefore, description, support }] of files.entries()) {
      // Read under the write lock: another writer may have changed the file meanwhile.
      if (support) {
        const now = readOrNull(file);
        if (!result || !normalize(file).startsWith(`${normalize(path.dirname(result.path))}/references/`)) return refuse('rejected', `not a reference file of the skill: ${file}`);
        if (now !== expectBefore) return refuse('stale', 'the file changed while the change was being prepared');
        batch.write(file, after, { learningId: result.id, op: 'patch' });
        continue;
      }
      const before = readKnowledgeFile(file);
      if (before === null) return refuse('rejected', `file not found: ${file}`);
      if (expectBefore !== undefined && before !== expectBefore) return refuse('stale', 'the file changed while the change was being prepared');
      if (after === before) return refuse('rejected', 'changes nothing');
      if (containsSecret(addedText(before, after))) return refuse('rejected', 'would add something that looks like a secret');
      // A new description also replaces the memory's line in MEMORY.md, in the same batch.
      const r = commitText(db, batch, { file, kind: kinds[i] }, after, { title, confidence, trigger, description });
      result ||= r;
    }
    batch.commit();
    db.exec('COMMIT');
    return { ...result, batch: batch.id };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    batch.rollback();
    logError(db, 'curator:writeText', err);
    return { status: 'error', reason: String(err.message) };
  }
}

/** `writeTexts` for one file: how a changeset is written. */
export function writeText(db, { file, after, expectBefore, description, ...rest }) {
  return writeTexts(db, { files: [{ file, after, expectBefore, description }], ...rest });
}

/** Run one normalized item in its own transaction; a dry run undoes files and rows. */
function runItem(db, item, settings, payload, actor, { dryRun = false } = {}) {
  const batch = new Batch(db, { actor, sessionId: payload.session_id, title: item.title || item.text || item.description, why: item.why || item.evidence });
  try {
    db.exec('BEGIN IMMEDIATE');
    let result;
    if (item.op === 'patch') result = patchItem(db, batch, item, settings, payload);
    else if (item.op === 'write_file') result = writeSupportFile(db, batch, item, settings);
    else if (item.kind === 'rule') result = createRule(db, batch, item);
    else if (item.kind === 'skill') result = createSkill(db, batch, item, settings, payload);
    else result = createMemory(db, batch, item, settings, payload);
    if (dryRun) {
      db.exec('ROLLBACK');
      batch.rollback();
      return result;
    }
    batch.commit();
    db.exec('COMMIT');
    // The ledger batch of what was written (undo, and the stand-ins it retires: `retireInterim`).
    return ['created', 'patched'].includes(result.status) ? { ...result, batch: batch.id } : result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    batch.rollback();
    logError(db, 'curator', err);
    return { status: 'error', reason: String(err.message) };
  }
}

/**
 * Queue a proposal for approval. A similar proposal already waiting is replaced by
 * the newer one (newer sessions know better), keeping the higher confidence. When the
 * proposal already has a candidate row (`candidateId`, from the evaluation), that row
 * becomes the queued one.
 */
function enqueue(db, rawItem, payload, actor) {
  const { candidateId, ...item } = rawItem;
  const keyText = (i) => [i.title, i.description, i.text].filter(Boolean).join(' ');
  const stored = JSON.stringify({ item: { ...item, projectDir: undefined, project_dir: item.projectDir }, cwd: payload.cwd, memory_dir: payload.memory_dir, trigger: payload.trigger, actor });
  const waiting = db.prepare("SELECT id, payload FROM candidates WHERE outcome = 'queued' AND changeset_id IS NULL AND kind = ? AND id != ?").all(item.kind, candidateId ?? -1).map((w) => {
    let queuedItem = {};
    try { queuedItem = JSON.parse(w.payload || '{}').item || {}; } catch { /* ignore */ }
    return { id: w.id, op: queuedItem.op, text: keyText(queuedItem) };
  });
  const dup = item.op === 'create' ? findSimilar(waiting.filter((w) => w.op !== 'patch'), keyText(item)) : null;
  if (dup) {
    // The memories standing in for the waiting proposal stay registered with it.
    const was = candidatePayload(db, dup.id);
    const kept = was.interim ? JSON.stringify({ ...JSON.parse(stored), interim: was.interim, interims: was.interims }) : stored;
    db.prepare(`
      UPDATE candidates SET title = ?, summary = ?, evidence = ?, confidence = MAX(COALESCE(confidence, 0), ?), payload = ?, cwd = ?, session_id = ?, ts = ?
      WHERE id = ?`).run(
      String(item.title || item.text || '').slice(0, 200), String(item.text || item.body || item.description || '').slice(0, 1500),
      String(item.evidence || '').slice(0, 800), item.confidence, kept, payload.cwd || null, payload.session_id || actor, Date.now(), dup.id);
    if (candidateId) db.prepare("UPDATE candidates SET outcome = 'merged', note = ?, decided_at = ? WHERE id = ? AND outcome IN ('pending', 'queued')").run(`merged into #${dup.id}: a similar proposal was already waiting`, Date.now(), candidateId);
    return { id: dup.id, replaced: true };
  }
  if (candidateId) {
    // Only a row nobody has decided: a rejection or an approval that landed while this
    // proposal was being prepared stays what it is.
    const r = db.prepare(`
      UPDATE candidates SET kind = ?, scope = ?, memory_type = ?, title = ?, summary = ?, confidence = ?, outcome = 'queued', payload = ?, cwd = COALESCE(cwd, ?)
      WHERE id = ? AND outcome IN ('pending', 'queued')`).run(item.kind, item.scope, item.memory_type ?? null,
      String(item.title || item.text || '').slice(0, 200), String(item.text || item.body || item.description || '').slice(0, 1500),
      item.confidence, stored, payload.cwd || null, candidateId);
    if (!r.changes) return { id: candidateId, replaced: false, decided: true };
    return { id: candidateId, replaced: false };
  }
  const r = db.prepare(`
    INSERT INTO candidates (review_id, session_id, project, kind, scope, memory_type, title, summary, evidence, confidence, outcome, payload, cwd, ts)
    VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
  `).run(payload.session_id || actor, projectIdFor(item.projectDir), item.kind, item.scope, item.memory_type ?? null,
    String(item.title || item.text || item.target || '').slice(0, 200), String(item.text || item.body || item.new || item.description || '').slice(0, 1500),
    String(item.evidence || '').slice(0, 800), item.confidence, stored, payload.cwd || null, Date.now());
  return { id: Number(r.lastInsertRowid), replaced: false };
}

/** Apply a batch of proposals. Each item succeeds or fails on its own. */
export function apply(db, payload, { actor = 'manual', autonomy = 'auto', ownerCheck = false, promote = true } = {}) {
  ensureSettingsFile();
  const settings = loadSettings();
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const results = [];
  for (const raw of items) {
    const normalized = normalizeItem(raw, payload || {});
    const item = promote ? promoteToGlobal(db, normalized, payload || {}) : normalized;
    if (containsSecret(item.title, item.description, item.body, item.text, item.new, item.append, item.factText, item.globalFact)) {
      results.push({ status: 'rejected', title: item.title, reason: 'looks like it contains a secret (token, key or password); never store secrets' });
      continue;
    }
    // A patch names its file in one way from here on: a learning id or a skill's name
    // resolves to the same file as its path, and must meet the same approval rules.
    // (and a skill reached through its own repository, to the path it is loaded from).
    if (item.op === 'patch' && item.target && (!path.isAbsolute(String(item.target)) || knowledgeKind(item.target) === 'skill')) {
      const t = resolvePatchTarget(db, item, settings, payload || {});
      if (t?.file) item.target = path.resolve(t.file);
    }
    if (item.op === 'write_file') {
      const t = resolveSupportFile(item, settings);
      item.ownFile = !t.error && createdByOuroboros(db, t.skill);
      item.replaces = !t.error && fs.existsSync(t.file);
    }
    // Only code says a rule file or a skill is Ouroboros's own (one it created).
    if (item.op === 'patch' && item.target && path.isAbsolute(String(item.target))) {
      item.ownFile = ['rules', 'skill'].includes(knowledgeKind(item.target)) && createdByOuroboros(db, item.target);
      item.ownUntouched = ownUntouched(db, item.target);
    }
    // In session nothing screens a new item against the files that own its topic, so the
    // curator looks: when one speaks about the same thing, Claude reads it and patches it
    // (or says it checked). The end-of-session path has the screen for this.
    if (ownerCheck && !raw.owner_checked && !item.invalid && (item.op === 'create' || item.globalFact || item.factText)) {
      // The statement itself, without the body: a long body would ask for more shared words than any passage has.
      const said = [...new Set([item.title, item.factText || item.globalFact || item.description].filter(Boolean))].join(' ');
      const owners = findOwners(said, item.projectDir, { exclude: [item.target, item.homeFile], topic: item.factText ? item.topic || item.name : item.kind === 'skill' ? item.name : '' });
      if (owners.length) {
        results.push({
          status: 'has_owner', title: item.title, owners: owners.map((o) => ({ file: o.file, kind: o.kind, heading: o.heading, excerpt: o.excerpt })),
          reason: `${owners.map((o) => o.file).join(', ')} already ${owners.length > 1 ? 'speak' : 'speaks'} about this; read it and patch it instead, or resubmit with "owner_checked": true if it belongs elsewhere`,
        });
        continue;
      }
    }
    // Saved before and deleted outside Ouroboros: Claude says why it is saved again.
    if (ownerCheck && !raw.removed_checked) {
      const gone = removedBefore(db, item);
      if (gone) {
        results.push({
          status: 'was_removed', title: item.title, removed: { id: gone.id, title: gone.title, path: gone.path },
          reason: `"${gone.title}" was saved before and its file (${gone.path}) was deleted outside Ouroboros, by the user or by Claude Code. Save it again only if the user asks for it now or this adds something new: resubmit with "removed_checked": true`,
        });
        continue;
      }
    }
    // A patch that rewrites existing text is a correction, whatever the proposer said.
    if (!item.corrects && rewritesText(db, item, settings, payload || {})) item.corrects = true;
    if (item.corrects && item.op === 'patch' && !item.ownUntouched) {
      const t = resolvePatchTarget(db, item, settings, payload || {});
      if (t?.file) item.ownUntouched = ownUntouched(db, t.file);
    }
    if (needsApproval(item, actor, autonomy)) {
      // Dry run first: only proposals that would actually be written are queued
      // (duplicates of saved items, rejections and over-budget answers come back as is).
      const pre = runItem(db, item, settings, payload || {}, actor, { dryRun: true });
      if (pre.status !== 'created' && pre.status !== 'patched') {
        results.push({ title: item.title, ...pre });
        continue;
      }
      if (item.op === 'patch' && !item.description && path.isAbsolute(String(item.target || ''))) {
        // The same global fact already waiting (another session proposed it): keep one.
        const pending = item.globalFact ? pendingChangeset(db, item.target) : null;
        const same = pending && findSimilar(claimsOf(db, pending.id).map((c) => ({ id: c.id, text: String(c.claim || c.summary || '').replace(/^[-*]s+/, '') })), item.globalFact);
        if (same) {
          db.prepare('UPDATE candidates SET confidence = MAX(COALESCE(confidence, 0), ?), session_id = ?, ts = ? WHERE id = ?').run(item.confidence, payload?.session_id || actor, Date.now(), same.id);
          const meanwhile = item.promoted ? keepPromotedHere(db, same.id, normalized, payload || {}, actor, autonomy) : null;
          results.push({
            status: 'queued', title: item.title, candidateId: same.id, changesetId: pending.id, replaced: true,
            reason: `merged with a similar proposal already waiting for approval${meanwhile ? '. Active now as a project memory until you decide' : ''}`,
            ...(meanwhile ? { meanwhile: meanwhile.path } : {}),
          });
          continue;
        }
        // A change to an existing file joins that file's pending changeset.
        const q = queueEdit(db, item, payload || {}, actor);
        // Learn now, promote on approval: an addition to a project's CLAUDE.md or rule
        // file is active at once as a project memory while the change waits.
        const added = item.corrects ? '' : item.append !== undefined ? String(item.append) : addedText(String(item.old ?? ''), String(item.new ?? ''));
        const meanwhile = item.promoted ? keepPromotedHere(db, q.id, normalized, payload || {}, actor, autonomy) : added.trim() ? learnMeanwhile(db, {
          candidateId: q.id, file: item.target, title: item.title, claim: added, evidence: item.why || item.evidence,
          cwd: item.projectDir, confidence: item.confidence, sessionId: payload?.session_id, actor, autonomy,
        }) : null;
        results.push({
          status: 'queued', title: item.title || path.basename(item.target), candidateId: q.id, changesetId: q.changesetId, recompose: q.recompose || undefined,
          reason: `${q.recompose ? 'waiting for approval; composed together with the change already waiting for this file' : waitReason(item, actor, autonomy)}${meanwhile ? '. Active now as a project memory until you decide' : ''}`,
          ...(meanwhile ? { meanwhile: meanwhile.path } : {}),
        });
        continue;
      }
      const q = enqueue(db, item, payload || {}, actor);
      if (q.decided) {
        results.push({ status: 'decided', title: item.title || item.text, candidateId: q.id, reason: 'this proposal was decided meanwhile; nothing was queued' });
        continue;
      }
      // A rule promoted to the global CLAUDE.md is active in this project while it waits.
      const meanwhile = item.promoted ? keepPromotedHere(db, q.id, normalized, payload || {}, actor, autonomy) : null;
      results.push({
        status: 'queued', title: item.title || item.text, candidateId: q.id, replaced: q.replaced,
        reason: `${q.replaced ? 'merged with a similar proposal already waiting for approval' : waitReason(item, actor, autonomy)}${meanwhile ? '. Active now as a project memory until you decide' : ''}`,
        ...(meanwhile ? { meanwhile: meanwhile.path } : {}),
      });
      continue;
    }
    results.push({ title: item.title, ...runItem(db, item, settings, payload || {}, actor), ...(item.promoted ? { note: `saved as a global fact: project ${item.promoted} already has a similar memory` } : {}) });
  }
  if (results.some((r) => r.status === 'created' || r.status === 'patched')) setMetaOnce(db, 'learning_enabled_at', Date.now());
  return results;
}

// ---------- learn now, promote on approval ----------

function candidatePayload(db, id) {
  try { return JSON.parse(db.prepare('SELECT payload FROM candidates WHERE id = ?').get(id)?.payload || '{}'); } catch { return {}; }
}

/** The project memory standing in for a candidate that waits to enter a CLAUDE.md or rule file, if any. */
export function interimOf(db, candidateId) {
  const id = candidatePayload(db, candidateId).interim;
  return id ? db.prepare("SELECT * FROM learnings WHERE id = ? AND status = 'active'").get(id) || null : null;
}

/**
 * A rule about one project usually belongs in that project's CLAUDE.md, a rule file or
 * a skill, and additions to those always wait for the user (people wrote them, the team
 * shares them). Waiting used to mean Claude did not know the rule until someone opened the
 * inbox: the user repeated corrections that were sitting there. So the rule is saved at
 * once as a project memory (the same autonomy rules as any new memory), and the waiting
 * change becomes a question about where it lives: approving writes the line and
 * retires the memory; rejecting keeps the memory. Only for additions to a project's
 * file: corrections change what a file says, and the global CLAUDE.md has no project
 * memory to stand in for it.
 */
export function learnMeanwhile(db, { candidateId, file, title, claim, evidence, cwd, confidence = 0.6, sessionId, actor = 'background', autonomy = 'auto' }) {
  const target = path.resolve(String(file || ''));
  const kind = knowledgeKind(target);
  if (!cwd || !PERSON_WRITTEN.includes(kind)) return null;
  // The user's global CLAUDE.md and rules hold what is true everywhere: no project's
  // memory can stand in for them. A personal skill's addition is at least known in the
  // project where it came up.
  if (kind !== 'skill' && normalize(target).startsWith(`${normalize(path.resolve(claudeDir()))}/`)) return null;
  // One stand-in per waiting change, ever: if it was archived, or deleted by the user, it is not written again.
  if (candidatePayload(db, candidateId).interim) return null;
  const conf = Math.min(0.9, Math.max(0.3, Number(confidence) || 0.6));
  if (needsApproval({ op: 'create', kind: 'memory', confidence: conf }, actor === 'manual' ? 'inloop' : actor, autonomy)) return null;
  const text = String(claim || '').replace(/^\s*[-*]\s+/, '').trim();
  if (text.length < 8) return null;
  const one = text.replace(/\s+/g, ' ');
  const [r] = apply(db, { cwd, session_id: sessionId, trigger: 'session_end', items: [{
    op: 'create', kind: 'memory', scope: 'project', memory_type: 'feedback', project_dir: cwd,
    title: String(title || one).slice(0, 120), description: one.length > 200 ? `${one.slice(0, 197)}…` : one,
    body: `${text}\n\n**Why:** ${String(evidence || 'stated in a session').replace(/\s+/g, ' ').slice(0, 300)}\n**How to apply:** follow it in this project. It is also proposed as a line for ${fileDisplayName(target)}; this note is retired when that change is approved.`,
    confidence: conf, why: evidence,
  }] }, { actor: actor === 'manual' ? 'inloop' : actor, autonomy, promote: false });
  if (r?.status !== 'created') return null;
  db.prepare('UPDATE candidates SET payload = ? WHERE id = ?').run(JSON.stringify({ ...candidatePayload(db, candidateId), interim: r.id }), candidateId);
  return { id: r.id, path: r.path };
}

/** What a stand-in memory says now: its body up to the "Why" line (it may have been refined since). */
export function interimText(file) {
  const text = readOrNull(file);
  if (text === null) return null;
  const body = parseFrontmatter(text).body.split(/\n\s*\*\*Why:\*\*/)[0].trim();
  return body || null;
}

/**
 * A write landed on a memory that stands in for a waiting change (it was refined: an
 * exception, a correction). The waiting claim takes the memory's current text, and its
 * change is composed again, so approving it later never writes the older wording.
 */
export function syncInterim(db, learningId, file) {
  if (!learningId) return 0;
  const said = interimText(file);
  if (!said) return 0;
  let n = 0;
  // Only changes to a file (changesets): a promoted global fact waits as its stored item,
  // which this cannot recompose, and its card must keep showing what approval writes.
  for (const c of db.prepare("SELECT id, changeset_id, claim, payload FROM candidates WHERE outcome = 'queued' AND changeset_id IS NOT NULL AND payload LIKE ?").all(`%"interim":"${learningId}"%`)) {
    if (String(c.claim || '').trim() === said) continue;
    db.prepare('UPDATE candidates SET claim = ?, summary = ? WHERE id = ?').run(said.slice(0, 2000), said.slice(0, 1500), c.id);
    if (c.changeset_id) db.prepare("UPDATE changesets SET status = 'stale', note = ? WHERE id = ? AND status = 'pending'").run('the memory standing in for one of its learnings was refined; composing again', c.changeset_id);
    n++;
  }
  return n;
}

/**
 * Retire the stand-in memory of a candidate (its line was written, or the claim turned out
 * wrong). The ones retired are remembered on the candidate (`retired`), each with the
 * ledger batch that wrote the line (`batch`, none when the claim was dropped), so that
 * undoing that very write brings them back (`restoreRetired`): otherwise the rule is in
 * neither place.
 */
export function retireInterim(db, candidateId, batch = null) {
  const retired = [];
  // A promoted rule can have one stand-in per project that learned it while it waited.
  for (const id of candidatePayload(db, candidateId).interims || []) {
    if (db.prepare("SELECT 1 FROM learnings WHERE id = ? AND status = 'active'").get(id) && forget(db, { match: id }).status === 'archived') retired.push(id);
  }
  const l = interimOf(db, candidateId);
  if (l && forget(db, { match: l.id }).status === 'archived') retired.push(l.id);
  if (retired.length) {
    const p = candidatePayload(db, candidateId);
    db.prepare('UPDATE candidates SET payload = ? WHERE id = ?').run(JSON.stringify({ ...p, retired: [...(p.retired || []), ...retired.map((id) => ({ id, batch }))] }), candidateId);
  }
  return retired.length ? retired[retired.length - 1] : null;
}

/**
 * Bring back the stand-in memories that the write of `batch` retired. Only those: two
 * approved changes to the same file share its learning, and undoing the second must not
 * bring back the first one's stand-in, whose line is still in the file. (Entries recorded
 * before v0.25 carry no batch: they belong to their candidate's changeset.)
 */
function restoreRetired(db, { batch }) {
  const rows = db.prepare(`SELECT c.id, c.payload, cs.batch AS cs_batch FROM candidates c LEFT JOIN changesets cs ON cs.id = c.changeset_id
    WHERE c.payload LIKE '%"retired":[%'`).all();
  const restored = [];
  for (const c of rows) {
    const p = candidatePayload(db, c.id);
    const left = [];
    let touched = false;
    for (const e of p.retired || []) {
      const { id, batch: by } = typeof e === 'string' ? { id: e, batch: c.cs_batch } : e;
      if (!by || by !== batch) { left.push(e); continue; }
      touched = true;
      // The archive batch is the learning's latest write unless something touched it since.
      const l = db.prepare('SELECT status FROM learnings WHERE id = ?').get(id);
      if (l?.status === 'archived' && undo(db, { id }).status === 'undone') restored.push(id);
      else left.push(e);
    }
    if (touched) db.prepare('UPDATE candidates SET payload = ? WHERE id = ?').run(JSON.stringify({ ...p, retired: left }), c.id);
  }
  return restored;
}

/**
 * A rule a second project learns is promoted to a line for the global CLAUDE.md
 * (`promoteToGlobal`), and that line waits for the user. Until v0.25 nothing was active
 * in the second project meanwhile: the rule worked where it was first learned and was
 * unknown where it was learned again. Now the project memory is saved as well, under the
 * same autonomy rules as any new memory, and stands in for the waiting change as for a
 * project's CLAUDE.md (`learnMeanwhile`): approving retires it, rejecting keeps it.
 */
function keepPromotedHere(db, candidateId, original, payload, actor, autonomy) {
  if (needsApproval(original, actor, autonomy)) return null;
  const [r] = apply(db, { ...payload, items: [{ ...original, project_dir: original.projectDir }] }, { actor, autonomy, promote: false });
  if (r?.status !== 'created') return null;
  const p = candidatePayload(db, candidateId);
  const next = p.interim ? { ...p, interims: [...(p.interims || []), r.id] } : { ...p, interim: r.id };
  db.prepare('UPDATE candidates SET payload = ? WHERE id = ?').run(JSON.stringify(next), candidateId);
  return { id: r.id, path: r.path };
}

// ---------- approval queue and confirmation ----------

export function decideQueued(db, candidateId, approve) {
  const c = db.prepare("SELECT * FROM candidates WHERE id = ? AND outcome = 'queued'").get(candidateId);
  if (!c) return { status: 'not_found', reason: 'no queued proposal with that id' };
  if (c.changeset_id) {
    // Part of a change to a file: approving approves the whole change; rejecting removes
    // this learning, and the rest of the change is composed again without it.
    if (approve) return applyChangeset(db, c.changeset_id, { actor: 'manual' });
    db.prepare("UPDATE candidates SET outcome = 'rejected_by_user', decided_at = ? WHERE id = ?").run(Date.now(), candidateId);
    const left = claimsOf(db, c.changeset_id).length;
    if (!left) rejectChangeset(db, c.changeset_id);
    else db.prepare("UPDATE changesets SET status = 'stale', note = ? WHERE id = ? AND status = 'pending'").run('a learning was removed; composing again', c.changeset_id);
    return { status: 'rejected_by_user', title: c.title, recompose: left > 0 };
  }
  if (!approve) {
    db.prepare("UPDATE candidates SET outcome = 'rejected_by_user', decided_at = ? WHERE id = ?").run(Date.now(), candidateId);
    return { status: 'rejected_by_user', title: c.title };
  }
  const p = JSON.parse(c.payload || '{}');
  // An approval writes what the card showed: a project memory is not turned into a line
  // for the global CLAUDE.md here because another project saved something similar
  // meanwhile (until v0.25 it was, and the user's "yes" created that file).
  const [result] = apply(db, { cwd: p.cwd, memory_dir: p.memory_dir, trigger: p.trigger, session_id: c.session_id, items: [p.item] }, { actor: 'manual', promote: false });
  const written = result.status === 'created' || result.status === 'patched';
  // The same thing was saved meanwhile: the approval is settled (it was already saved), so
  // the entry leaves the inbox instead of being retried by every "Approve all".
  if (result.status === 'duplicate') {
    const where = result.target ? ` (${result.target})` : '';
    db.prepare("UPDATE candidates SET outcome = 'approved_duplicate', decided_at = ?, note = ? WHERE id = ?")
      .run(Date.now(), `approved, but it was already saved${where}`, candidateId);
    return { ...result, reason: `it was already saved${where}, so nothing new was written; the entry left the inbox` };
  }
  // An approval that wrote nothing else (the memory index is full, an error) decides
  // nothing: the entry keeps waiting, with the reason in the answer.
  if (!written) {
    const why = result.status === 'over_budget' ? `${result.reason}; it is still in the inbox: approve it again once there is room`
      : result.status === 'error' ? `${result.reason || 'unknown error'}; it is still in the inbox: approve it again later`
        : `${result.reason || `nothing was written (${result.status})`}; it is still in the inbox`;
    return { ...result, reason: why };
  }
  db.prepare('UPDATE candidates SET outcome = ?, learning_id = ?, decided_at = ? WHERE id = ?')
    .run(result.status, result.id || null, Date.now(), candidateId);
  // A promoted rule had a project memory standing in for it: the line is in place now.
  retireInterim(db, candidateId, result.batch);
  return result;
}

/**
 * Keep a learning (or stop keeping it): a kept learning is never archived automatically
 * (unused for a long time, or trimmed when a budget is full).
 */
export function pin(db, id, on = true) {
  const r = db.prepare("UPDATE learnings SET pinned = ?, updated_at = ? WHERE id = ? AND status = 'active'").run(on ? 1 : 0, Date.now(), id);
  return r.changes ? { status: on ? 'kept' : 'unkept', id } : { status: 'not_found', id };
}

/** The user vouches for a learning: +0.2 confidence (max 0.9). */
export function confirm(db, id) {
  const r = db.prepare("UPDATE learnings SET confidence = MIN(0.9, COALESCE(confidence, 0.5) + 0.2), updated_at = ? WHERE id = ? AND status = 'active'")
    .run(Date.now(), id);
  return r.changes ? { status: 'confirmed', id } : { status: 'not_found', id };
}

// ---------- undo / forget ----------

/**
 * Undo one ledger batch: the latest write of a learning (`id`), a given `batch`, or the
 * latest write overall (`last`). When the file changed after the write, only the lines
 * that write changed are reverted (if they are still there, unchanged), so later edits by
 * the user or other learnings survive.
 */
export function undo(db, { id, last, batch } = {}) {
  const batchRow = batch
    ? db.prepare('SELECT batch FROM writes WHERE batch = ? AND reverted_at IS NULL LIMIT 1').get(batch)
    : id
      ? db.prepare('SELECT batch FROM writes WHERE learning_id = ? AND reverted_at IS NULL ORDER BY id DESC LIMIT 1').get(id)
      : last ? db.prepare('SELECT batch FROM writes WHERE reverted_at IS NULL ORDER BY id DESC LIMIT 1').get() : null;
  if (!batchRow) return { status: 'nothing', reason: batch ? 'that change was already undone' : id ? `no write to undo for ${id}` : 'nothing to undo' };
  const writes = db.prepare('SELECT * FROM writes WHERE batch = ? ORDER BY id').all(batchRow.batch);

  // A file written more than once in the batch (MEMORY.md, a line per memory) goes back in one step.
  const byFile = new Map();
  for (const w of writes) byFile.set(w.file, byFile.has(w.file) ? { ...byFile.get(w.file), after: w.after } : w);
  const plan = [];
  for (const w of byFile.values()) {
    const current = readLinkOrFile(w.file);
    if (current === w.after) { plan.push({ file: w.file, content: w.before }); continue; }
    // The file this write created was deleted since: nothing of it is left to undo.
    if (current === null && w.before === null) continue;
    if (current === null) return { status: 'conflict', file: w.file, reason: 'the file no longer exists (it was deleted outside Ouroboros), so there is nothing to revert in it' };
    const linkish = [current, w.before, w.after].some((x) => x !== null && String(x).startsWith('@link:'));
    const reverted = current !== null && w.before !== null && w.after !== null && !linkish ? revertChange(current, w.before, w.after) : null;
    if (reverted === null) {
      return { status: 'conflict', file: w.file, reason: 'the lines this write changed were edited since; edit the file by hand or forget the learning instead' };
    }
    plan.push({ file: w.file, content: reverted });
  }
  for (const p of [...plan].reverse()) restore(p.file, p.content);
  const now = Date.now();
  db.prepare('UPDATE writes SET reverted_at = ? WHERE batch = ?').run(now, batchRow.batch);
  db.prepare("UPDATE changesets SET status = 'reverted', decided_at = ? WHERE batch = ?").run(now, batchRow.batch);
  db.prepare("UPDATE findings SET status = 'reverted', decided_at = ? WHERE batch = ?").run(now, batchRow.batch);
  // What the user undid is a signal for later evaluations (past rejections).
  db.prepare(`UPDATE candidates SET outcome = 'undone', decided_at = ? WHERE outcome = 'patched'
    AND changeset_id IN (SELECT id FROM changesets WHERE batch = ?)`).run(now, batchRow.batch);
  const ops = new Set(writes.map((w) => w.op));
  const learningId = writes.find((w) => w.learning_id)?.learning_id;
  // Each learning of the batch by what was done to it: a skill that absorbed memories is
  // reverted, and the memories are active again.
  const opsOf = (id) => new Set(writes.filter((w) => w.learning_id === id).map((w) => w.op));
  for (const id of new Set(writes.map((w) => w.learning_id).filter(Boolean))) {
    const status = opsOf(id).has('create') ? 'reverted' : opsOf(id).has('archive') ? 'active' : null;
    if (status) db.prepare('UPDATE learnings SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  }
  const l = learningId ? db.prepare('SELECT title, kind FROM learnings WHERE id = ?').get(learningId) : null;
  // Undoing the write that retired no stand-in itself, but one that did: the memories come back.
  const restored = learningId && opsOf(learningId).has('archive') ? [] : restoreRetired(db, { batch: batchRow.batch });
  return { status: 'undone', id: learningId, title: l?.title, kind: l?.kind, op: [...ops].join(','), files: writes.map((w) => w.file), ...(restored.length ? { restored } : {}) };
}

export function findLearnings(db, match) {
  const m = String(match || '').trim();
  if (!m) return [];
  const exact = db.prepare("SELECT * FROM learnings WHERE status = 'active' AND (id = ? OR name = ? OR lower(path) = lower(?))").all(m, m, m);
  if (exact.length) return exact;
  return db.prepare("SELECT * FROM learnings WHERE status = 'active' AND (lower(title) LIKE ? OR lower(name) LIKE ?) ORDER BY updated_at DESC LIMIT 10")
    .all(`%${m.toLowerCase()}%`, `%${m.toLowerCase()}%`);
}

export function forget(db, { match }) {
  const found = findLearnings(db, match);
  if (found.length !== 1) {
    return found.length
      ? { status: 'ambiguous', matches: found.map((l) => ({ id: l.id, kind: l.kind, title: l.title, path: l.path })) }
      : { status: 'not_found', reason: `no active learning matches "${match}"` };
  }
  const l = found[0];
  // A file Ouroboros did not create (a skill, rule or CLAUDE.md it only added to) is the
  // user's: archiving would remove all of it. Its changes are undone one by one instead.
  if (l.kind === 'profile') {
    return { status: 'refused', id: l.id, title: l.title, reason: 'profile facts were retired (global facts now live in ~/.claude/CLAUDE.md); edit that file instead' };
  }
  if (l.origin_session === 'native') {
    return { status: 'refused', id: l.id, title: l.title, reason: `Ouroboros did not create ${l.path}; it only changed it. Undo those changes instead (dashboard: Knowledge, Learned).` };
  }
  if (!fs.existsSync(l.path)) {
    // Already deleted outside Ouroboros: there is nothing to archive, only the record to bring in step.
    markRemoved(db, l);
    return { status: 'removed', id: l.id, kind: l.kind, title: l.title, reason: 'its file was already deleted outside Ouroboros; it is now marked as removed' };
  }
  const batch = new Batch(db, { actor: 'manual', title: `Archived: ${l.title}` });
  const archiveDir = path.join(ouroborosDir(), 'archive');
  try {
    db.exec('BEGIN IMMEDIATE');
    if (l.kind === 'rules') {
      const content = readOrNull(l.path);
      if (content === null) throw new Error(`file not found: ${l.path}`);
      batch.write(path.join(archiveDir, `${today()}-${l.id}-${path.basename(l.path)}`), content, { learningId: l.id, op: 'archive' });
      batch.write(l.path, null, { learningId: l.id, op: 'archive' });
    } else if (l.kind === 'memory') {
      archiveMemory(db, batch, l);
    } else {
      const dir = path.dirname(l.path);
      // Support files Ouroboros wrote go with the skill; any other file is the user's.
      const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f !== 'SKILL.md' && !fs.statSync(path.join(dir, f)).isDirectory());
      const others = files.filter((f) => !db.prepare('SELECT 1 FROM writes WHERE learning_id = ? AND lower(file) = lower(?) AND before IS NULL AND reverted_at IS NULL').get(l.id, path.join(dir, f)));
      if (others.length) throw new Error(`skill folder has other files (${others.join(', ')}); remove it by hand`);
      for (const f of files) {
        batch.write(path.join(archiveDir, `${today()}-${l.id}-${path.basename(dir)}-${f.replace(/[\\/]/g, '-')}`), readOrNull(path.join(dir, f)), { learningId: l.id, op: 'archive' });
        batch.write(path.join(dir, f), null, { learningId: l.id, op: 'archive' });
        try { if (!fs.readdirSync(path.dirname(path.join(dir, f))).length) fs.rmdirSync(path.dirname(path.join(dir, f))); } catch { /* keep */ }
      }
      const content = readOrNull(l.path);
      batch.write(path.join(archiveDir, `${today()}-${l.id}-${path.basename(dir)}-SKILL.md`), content, { learningId: l.id, op: 'archive' });
      batch.write(l.path, null, { learningId: l.id, op: 'archive' });
      const link = db.prepare("SELECT file FROM writes WHERE learning_id = ? AND after LIKE '@link:%' AND reverted_at IS NULL").get(l.id);
      if (link && readLinkOrFile(link.file)) batch.write(link.file, null, { learningId: l.id, op: 'archive' });
    }
    batch.commit();
    db.prepare("UPDATE learnings SET status = 'archived', updated_at = ? WHERE id = ?").run(Date.now(), l.id);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    batch.rollback();
    return { status: 'error', reason: String(err.message) };
  }
  return { status: 'archived', id: l.id, kind: l.kind, title: l.title };
}

// ---------- files deleted outside Ouroboros ----------

/** How long a deletion counts against saving the same thing again. */
const REMOVED_MEMORY_DAYS = 180;

/**
 * Whether a file lives in a git working tree. There a missing file is not evidence that
 * anyone threw it out: a project skill committed on one branch is simply not there on
 * another. Such a learning still leaves the counts while its file is gone, and comes
 * back with it, but its absence is not announced and not held against saving it again.
 */
export function inWorkingTree(file) {
  return !!gitRoot(path.dirname(String(file || '')));
}

/**
 * Mark a learning whose file is gone, and take its line out of MEMORY.md when the file
 * was a memory Ouroboros created (a line that points at nothing is loaded in every
 * session). Returns false when another process already did it.
 */
function markRemoved(db, l, now = Date.now()) {
  const r = db.prepare("UPDATE learnings SET status = 'removed', updated_at = ? WHERE id = ? AND status = 'active'").run(now, l.id);
  if (!r.changes) return false;
  if (l.kind !== 'memory' || l.origin_session === 'native') return true;
  const indexFile = path.join(path.dirname(l.path), 'MEMORY.md');
  const fileName = path.basename(l.path);
  const idx = readOrNull(indexFile);
  if (idx === null || !idx.includes(`](${fileName})`)) return true;
  const eol = idx.includes('\r\n') ? '\r\n' : '\n';
  const batch = new Batch(db, { actor: 'background', title: `Index line of a deleted memory removed: ${l.title}`, why: `${l.path} was deleted outside Ouroboros` });
  try {
    batch.write(indexFile, idx.split(/\r?\n/).filter((line) => !line.includes(`](${fileName})`)).join(eol), { learningId: l.id, op: 'cleanup' });
    batch.commit();
  } catch (err) {
    batch.rollback();
    logError(db, 'curator:reconcile', err);
  }
  return true;
}

/**
 * Bring the records in step with the files. The ledger knows what Ouroboros wrote, but
 * the files are the user's: they delete a memory by hand, and Claude Code tidies its own
 * memory directory. A learning whose file is gone was shown as learned forever, counted
 * against the budgets, failed to archive every day, and nothing stopped the next review
 * from saving the same thing again. Now it becomes `removed`: out of every count, and,
 * when Ouroboros created it outside a git working tree (`inWorkingTree`), a recent
 * rejection the reviews see (triage.rejectionDocs, `removedBefore`). A file that comes back (a restored backup, a drive mounted again)
 * makes it active again. Returns { removed, restored }.
 */
export function reconcile(db, now = Date.now()) {
  const removed = [];
  const restored = [];
  for (const l of db.prepare("SELECT * FROM learnings WHERE status = 'active' AND kind IN ('memory', 'skill', 'rules', 'instructions')").all()) {
    if (!l.path || fs.existsSync(l.path)) continue;
    if (markRemoved(db, l, now)) removed.push(l);
  }
  for (const l of db.prepare("SELECT * FROM learnings WHERE status = 'removed'").all()) {
    if (removed.some((r) => r.id === l.id)) continue;
    const text = readOrNull(l.path);
    if (text === null) continue;
    // The same file, not a new one saved under its name: nothing else claims the path,
    // and a file Ouroboros created still carries its id.
    if (db.prepare("SELECT 1 FROM learnings WHERE status = 'active' AND lower(path) = lower(?)").get(l.path)) continue;
    if (l.origin_session !== 'native' && !text.includes(l.id)) continue;
    db.prepare("UPDATE learnings SET status = 'active', updated_at = ? WHERE id = ? AND status = 'removed'").run(now, l.id);
    restored.push(l);
  }
  // Said once, in the next session of the project (anywhere for what is not a project's).
  const own = removed.filter((l) => l.origin_session !== 'native' && !inWorkingTree(l.path));
  for (const project of new Set(own.map((l) => (l.scope === 'project' ? l.project || null : null)))) {
    const titles = own.filter((l) => (l.scope === 'project' ? l.project || null : null) === project).map((l) => l.title);
    db.prepare('INSERT INTO notices (ts, session_id, project, text) VALUES (?, ?, ?, ?)').run(now, 'maintenance', project,
      `🗑 deleted outside Ouroboros, now marked as removed: ${titles.slice(0, 5).join('; ')}${titles.length > 5 ? ` (+${titles.length - 5})` : ''}. Not saved again unless you ask or something new comes up.`);
  }
  return { removed, restored };
}

/**
 * A learning Ouroboros created and whose file was deleted since, that says what a new
 * item says: the user (or Claude Code, tidying) took it out, so saving it again needs a
 * reason. Same project or valid everywhere, within REMOVED_MEMORY_DAYS.
 */
export function removedBefore(db, item, now = Date.now()) {
  if (item.op !== 'create') return null;
  const probe = `${slug(item.name || item.title || item.factText || '')} ${item.title || ''} ${item.factText || ''}`.trim();
  if (probe.length < 8) return null;
  const project = projectIdFor(item.projectDir);
  const rows = db.prepare(`
    SELECT id, name, title, path, updated_at FROM learnings
    WHERE status = 'removed' AND origin_session IS NOT 'native' AND updated_at >= ? AND (scope = 'global' OR project IS NULL OR project = ?)`)
    .all(now - REMOVED_MEMORY_DAYS * 86_400_000, project).filter((r) => !inWorkingTree(r.path));
  return findSimilar(rows.map((r) => ({ ...r, text: `${r.name} ${r.title}` })), probe);
}

// ---------- inventory for the learn skill ----------

export function inventoryText(db, { cwd, memoryDir }) {
  const settings = loadSettings();
  const out = [];
  const globalFile = path.join(claudeDir(), 'CLAUDE.md');
  const globalText = readOrNull(globalFile);
  const headings = String(globalText || '').split(/\r?\n/).filter((l) => /^#{1,6}\s/.test(l));
  out.push(`## Global instructions in ${globalFile} (a fact valid on every project is an addition here, with "section")`);
  out.push(...(globalText === null ? ['(no file yet)'] : headings.length ? headings.map((h) => `- ${h}`) : ['(no sections)']));
  const dir = memoryDirFor({ memoryDir, cwd });
  const mems = listMemoriesIn(dir);
  const index = mems.find((m) => m.index);
  const entries = index ? countIndexEntries(readOrNull(index.file)) : 0;
  out.push('', `## Project memories in ${dir} (${entries}/${settings.limits.memoryIndexLines} index entries)`);
  const list = mems.filter((m) => !m.index);
  out.push(...(list.length ? list.map((m) => `- ${path.basename(m.file)} [${m.type || '?'}${m.origin === 'ouroboros' ? ', learned' : ''}]: ${m.description}`) : ['(none)']));
  const learnedSkills = db.prepare("SELECT COUNT(*) n FROM learnings WHERE kind = 'skill' AND status = 'active' AND origin_session IS NOT 'native'").get().n;
  const route = routeFor(settings, cwd);
  const skills = skillsInScope({ projectDir: cwd }, settings);
  out.push('', `## Skills (${learnedSkills} learned)${route ? ` — project skills route to ${route.skillsDir}` : ''}`);
  out.push(...(skills.length ? skills.map((s) => `- ${s.name}${s.origin === 'ouroboros' ? ' [learned]' : ''}: ${String(s.description).slice(0, 160)}`) : ['(none)']));
  return out.join('\n');
}

export function summarize(results) {
  const icon = { created: '📝 learned', patched: '📝 updated', queued: '⏳ queued', duplicate: '↺ duplicate', has_owner: '↪ has an owner', was_removed: '↺ deleted before', rejected: '✗ rejected', over_budget: '⚠ over budget', error: '✗ error' };
  return results.map((r) => `${icon[r.status] || r.status}: ${r.title || ''}${r.reason ? ` — ${r.reason}` : ''}${r.warning ? ` (${r.warning})` : ''}${r.path ? ` → ${r.path}` : ''}`).join('\n');
}

/**
 * The `memory_dir` of a payload Claude wrote, kept only when it is the directory
 * `memoryDirFor` computes for the payload's own project. Anything else is ignored in
 * favour of the computed one (a memory attributed to one project cannot be written into
 * another project's memory folder, which was accepted until v0.25 when it looked like a
 * `memory` folder under `<claude dir>/projects/`). Until v0.25 it was also taken as given, and
 * `curator.mjs apply` (which the `learn` skill pre-approves) wrote a "memory" into
 * `~/.claude/rules` or a project's `.claude/rules` with no approval, in every autonomy
 * mode. Returns { memoryDir, ignored }.
 */
export function checkedMemoryDir(payload) {
  const given = typeof payload?.memory_dir === 'string' ? payload.memory_dir.trim() : '';
  if (!given) return { memoryDir: undefined, ignored: null };
  const dir = normalize(path.resolve(expandHome(given))).replace(/\/+$/, '');
  const computed = normalize(memoryDirFor({ cwd: payload.cwd || process.cwd() })).replace(/\/+$/, '');
  return dir === computed ? { memoryDir: given, ignored: null } : { memoryDir: undefined, ignored: given };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i++; }
  }
  return args;
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.data) process.env.CLAUDE_PLUGIN_DATA = args.data;
  const db = openDb();
  try {
    const cmd = args._[0];
    if (cmd === 'apply') {
      const raw = args.file ? fs.readFileSync(args.file, 'utf8') : await readStdin();
      let payload;
      try { payload = JSON.parse(raw.replace(/^﻿/, '')); } catch (err) {
        console.log(`✗ invalid JSON: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      // The actor in the payload is Claude's own label. "manual" (the user asked for this
      // in the session) is a request, not a decision: only the inbox and the dashboard,
      // which call `apply` in-process, act as the user.
      const actor = ['inloop', 'background'].includes(payload.actor) ? payload.actor : 'requested';
      // The memory directory is Claude's word too: only an auto-memory directory is kept
      // (and only a clean payload is stored with what waits for approval).
      const { memoryDir, ignored } = checkedMemoryDir(payload);
      payload.memory_dir = memoryDir;
      if (ignored) console.log(`⚠ memory_dir ignored: ${ignored} is not a Claude Code auto-memory directory; memories go to ${memoryDirFor({ cwd: payload.cwd || process.cwd() })}`);
      // A candidate row is the evaluation's own (in-process): an id from a payload would
      // overwrite whatever proposal waits under that number.
      if (Array.isArray(payload.items)) payload.items = payload.items.map((it) => (it && typeof it === 'object' && !Array.isArray(it) ? (({ candidateId, ...rest }) => rest)(it) : it));
      const results = apply(db, payload, { actor, autonomy: options().autonomy, ownerCheck: true }).map((r) => (ignored ? { ...r, memory_dir_ignored: ignored } : r));
      // What the review noticed but could not settle yet waits for the session's next
      // review; what it settled (saved now, or shown to be a one-off) is closed.
      const sid = /^[\w-]{8,}$/.test(String(payload.session_id || '')) ? payload.session_id : null;
      const closed = closeObservations(db, sid, Array.isArray(payload.resolve) ? payload.resolve : []);
      const opened = addObservations(db, sid, payload.open);
      if (opened || closed) console.log(`◌ left open for the next review: ${opened}${closed ? `; settled: ${closed}` : ''}`);
      // A queued edit that did not fit with the change already waiting for its file sends
      // both back to the editor: start the evaluation queue in the background.
      if (results.some((r) => r.recompose)) {
        const { spawnWorker } = await import('./hook.mjs');
        spawnWorker(['--drain']);
      }
      console.log(summarize(results));
      console.log(JSON.stringify(results.map(({ items, ...r }) => r)));
    } else if (cmd === 'undo') {
      console.log(JSON.stringify(undo(db, { id: args.id, last: args.last || !args.id }), null, 2));
    } else if (cmd === 'forget') {
      console.log(JSON.stringify(forget(db, { match: args.match || args._[1] }), null, 2));
    } else if (cmd === 'inventory') {
      console.log(inventoryText(db, { cwd: args.cwd || process.cwd(), memoryDir: args['memory-dir'] }));
      const state = typeof args.session === 'string' ? sessionStateText(db, args.session, { audience: 'claude' }) : '';
      if (state) console.log(`\n## This session so far\n${state}`);
    } else if (cmd === 'enabled-at') {
      console.log(getMeta(db, 'learning_enabled_at') ?? '');
    } else {
      console.log('usage: curator.mjs apply|undo|forget|inventory [options]');
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
