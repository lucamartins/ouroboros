// Which skills own a file, and whether this conversation has loaded them. A saved rule
// only helps when it is read: this is what the PreToolUse reminder uses (option
// `skill_reminders`, prototype).
import path from 'node:path';
import { listSkills } from './inventory.mjs';
import { repoRoot, skillNameFromPath } from './paths.mjs';
import { expandHome, globMatch, loadSettings } from './settings.mjs';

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

/** What a script calls to write a file (Python, Node, PowerShell). */
const WRITE_CALL_RE = /\bwrite_(?:text|bytes)\s*\(|\bopen\s*\([^)]*['"][wax]b?\+?['"]|\b(?:writeFile|appendFile)(?:Sync)?\s*\(|\bWriteAll(?:Text|Lines|Bytes)\b/;
const SHELL_WRITE_RE = />|\btee\b|\b(?:sed|perl)\b[^\n]*\s-\w*i|\b(?:cp|mv)\s|\b(?:Set-Content|Add-Content|Out-File|Copy-Item|Move-Item)\b/i;
const HEREDOC_RE = /<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2(?=\s|$)/g;
const WORD_RE = /"([^"]*)"|'([^']*)'|(\n|&&|\|\|?|;|\d*>&\d|&?\d*>>?|<|&)|([^\s;|&<>"']+)/g;

/** Cheap test, before anything is read: can this shell command write a file at all? */
export const mayWrite = (command) => typeof command === 'string' && (SHELL_WRITE_RE.test(command) || WRITE_CALL_RE.test(command));

/**
 * Files a shell command writes, as absolute paths: Claude often edits through the shell
 * (a heredoc, `sed -i`, a Python or Node script) and never calls Edit. Read from the text,
 * not run: `cd` and plain `NAME=value` assignments are followed, and a script that calls a
 * write function counts for every file path it quotes. An estimate, good enough for a
 * reminder: a path it cannot resolve (another variable, a substitution) is left out.
 */
export function filesWritten(command, cwd, platform = process.platform) {
  if (!mayWrite(command)) return [];
  const found = new Set();
  const vars = {};
  let dir = cwd || '.';
  const expand = (w) => w.replace(/\$\{?(\w+)\}?/g, (all, n) => vars[n] ?? all);
  const resolve = (w) => {
    let p = expandHome(expand(w));
    if (!p || /[$`*]/.test(p) || /^(?:\/dev\/|&|-)/.test(p)) return null;
    if (platform === 'win32') p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:');
    return path.resolve(dir, p);
  };
  const add = (w) => { const p = w && resolve(w); if (p) found.add(p); };
  const script = (text) => {
    if (!WRITE_CALL_RE.test(text)) return;
    for (const m of text.matchAll(/(['"`])([^'"`\n]*[\\/][^'"`\n]*\.\w{1,8})\1/g)) add(m[2].replace(/\\\\/g, '/'));
  };
  // Heredoc bodies are data, not shell: each is read when the statement that opens it ends.
  const bodies = [];
  const shell = command.replace(/\r\n/g, '\n').replace(HEREDOC_RE, (all, q, tag, rest, body) => { bodies.push(body); return ` \u0001${bodies.length - 1} ${rest}`; });

  let words = [];
  let target = false;
  const end = () => {
    const at = words.findIndex((w) => !/^\w+=/.test(w));
    for (const w of at < 0 ? words : words.slice(0, at)) { const i = w.indexOf('='); vars[w.slice(0, i)] = expand(w.slice(i + 1)); }
    const [cmd, ...args] = at < 0 ? [] : words.slice(at);
    const files = args.filter((a) => !a.startsWith('-') && !a.startsWith('\u0001'));
    if (/^(?:cd|pushd|Set-Location)$/i.test(cmd || '')) dir = (files[0] && resolve(files[0])) || dir;
    else if (cmd === 'tee') files.forEach(add);
    else if ((cmd === 'sed' || cmd === 'perl') && args.some((a) => /^-(?!-)\w*i|^--in-place/.test(a))) files.map(expand).filter((f) => /\.\w+$/.test(f) && !/\s/.test(f)).forEach(add);
    else if (/^(?:cp|mv|Copy-Item|Move-Item)$/i.test(cmd || '')) add(files.at(-1));
    else if (/^(?:Set-Content|Add-Content|Out-File)$/i.test(cmd || '')) {
      const named = args.findIndex((a) => /^-(?:Path|LiteralPath|FilePath)$/i.test(a));
      add(named >= 0 ? args[named + 1] : args.find((a, i) => !a.startsWith('-') && !/^-(?:Encoding|Value|InputObject|Width)$/i.test(args[i - 1] || '')));
    }
    for (const w of args) script(w.startsWith('\u0001') ? bodies[Number(w.slice(1))] || '' : w);
    words = [];
  };
  let last = -1;
  for (const m of shell.matchAll(WORD_RE)) {
    const op = m[3];
    if (op !== undefined) {
      if (/^&?\d*>>?$/.test(op)) target = true;
      else if (op !== '<' && !op.includes('>&')) { target = false; end(); }
      last = -1;
      continue;
    }
    const w = m[1] ?? m[2] ?? m[4];
    if (target) {
      // A target in pieces ("$DIR"/a.ts) is read whole.
      const rest = /^[^\s;|&<>"']*/.exec(shell.slice(m.index + m[0].length))[0];
      add(m[4] === undefined ? w + rest : w);
      target = false;
      last = -1;
    } else if (last === m.index && words.length) words[words.length - 1] += w;
    else words.push(w);
    last = m.index + m[0].length;
  }
  end();
  return [...found];
}

/** The files a tool call writes: the file of an edit tool, or what a shell command writes. */
export function filesOf(input) {
  const ti = input.tool_input || {};
  const file = ti.file_path || ti.notebook_path;
  if (file) return [path.resolve(input.cwd || '.', file)];
  return filesWritten(ti.command, input.cwd);
}

export function reminderText(names, file) {
  const many = names.length > 1;
  return `Ouroboros: ${names.map((n) => `\`${n}\``).join(', ')} ${many ? 'are the skills that cover' : 'is the skill that covers'} \`${file}\` and ${many ? 'are' : 'it is'} not loaded in this conversation. Load ${many ? 'them' : 'it'} with the Skill tool now, before the next edit, and correct what you wrote if it breaks a rule in ${many ? 'them' : 'it'}.`;
}
