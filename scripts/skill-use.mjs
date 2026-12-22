// Which skills own a file, and whether this conversation has loaded them. A saved rule
// only helps when it is read: this is what the PreToolUse reminder uses (option
// `skill_reminders`, prototype).
import { listSkills } from './inventory.mjs';
import { repoRoot, skillNameFromPath } from './paths.mjs';
import { globMatch, loadSettings } from './settings.mjs';

const asList = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',').map((s) => s.trim()) : []).filter((p) => typeof p === 'string' && p);

/**
 * Skills that own `file`: the `skillPaths` rules of ~/.ouroboros/config.json
 * ([{ "match": "<glob>", "skill": "<name>" }], absolute paths) and installed skills whose
 * frontmatter has `paths` (globs relative to the project). A rule naming a skill that is
 * not installed is ignored, so a reminder never points at nothing.
 */
export function skillsFor(file, cwd, { skills = listSkills(cwd ? [repoRoot(cwd) || cwd] : []), rules = loadSettings().skillPaths } = {}) {
  const installed = new Set(skills.map((s) => s.name));
  const root = (cwd && (repoRoot(cwd) || cwd)) || '';
  const owners = asRules(rules).filter((r) => installed.has(r.skill) && globMatch(r.match, file)).map((r) => r.skill);
  for (const s of skills) {
    if (root && asList(s.paths).some((p) => globMatch(`${root}/${p.replace(/^\.?\//, '')}`, file))) owners.push(s.name);
  }
  return [...new Set(owners)];
}

const asRules = (rules) => (Array.isArray(rules) ? rules : []).filter((r) => r && typeof r.match === 'string' && typeof r.skill === 'string');

/** Skills this conversation (or this subagent: it has its own context) loaded or was already reminded of. */
export function skillsSeen(db, sessionId, agentId = null) {
  const rows = db.prepare(`SELECT kind, target FROM events WHERE session_id = ? AND agent_id IS ?
    AND kind IN ('skill_used', 'skill_read', 'skill_reminded')`).all(sessionId, agentId);
  return new Set(rows.map((r) => (r.kind === 'skill_read' ? skillNameFromPath(r.target) : String(r.target).split(':').pop())));
}

export function reminderText(names) {
  const many = names.length > 1;
  return `Ouroboros: ${names.map((n) => `\`${n}\``).join(', ')} ${many ? 'are the skills that cover' : 'is the skill that covers'} this file and ${many ? 'are' : 'it is'} not loaded in this conversation. Load ${many ? 'them' : 'it'} with the Skill tool now, before the next edit, and correct this edit if it breaks a rule in ${many ? 'them' : 'it'}.`;
}
