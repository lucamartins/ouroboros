// Moving sections of a SKILL.md into its support files (split.mjs, §6.9), word for word:
// the heading stays with a pointer under it, and the section goes to `references/`. The
// text is moved by code, never rewritten by a model, so a split cannot lose a rule.
import path from 'node:path';

const REFERENCE_RE = /^references\/\w[\w.-]*\.md$/;

/** The headings of a markdown text with where each section ends: [{ heading, level, start, end, chars }] (lines, end excluded). */
export function sectionsOf(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let fence = null;
  let i = 0;
  if (/^\uFEFF?---[ \t]*$/.test(lines[0])) i = Math.max(1, lines.findIndex((l, n) => n > 0 && /^---[ \t]*$/.test(l)) + 1);
  for (; i < lines.length; i++) {
    const f = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    // A fence closes with the same character, at least as long.
    if (f && (!fence || (f[1][0] === fence[0] && f[1].length >= fence.length))) { fence = fence ? null : f[1]; continue; }
    const h = fence ? null : /^(#{1,6})\s+\S/.exec(lines[i]);
    if (h) out.push({ heading: lines[i].trimEnd(), level: h[1].length, start: i });
  }
  out.forEach((s, n) => {
    s.end = out.slice(n + 1).find((x) => x.level <= s.level)?.start ?? lines.length;
    s.chars = lines.slice(s.start, s.end).join('\n').trimEnd().length;
  });
  return out;
}

/** Links that worked from the skill's folder, rewritten for a file one folder below it. */
function relink(lines) {
  let fenced = false;
  return lines.map((l) => {
    if (/^\s*(?:`{3,}|~{3,})/.test(l)) fenced = !fenced;
    if (fenced) return l;
    return l.replace(/\]\((?![a-z][a-z0-9+.-]*:|[/\\<])([^)\s]+)/gi, (_, to) => `](${to.startsWith('#') ? `../SKILL.md${to}` : path.posix.join('..', to)}`);
  });
}

/**
 * `moves`: [{ move: '<heading line>', to: 'references/<topic>.md', pointer }]. Returns
 * { after, moved: Map(to → text to add to that file), parts: [{ heading, to, pointer, text }] }
 * or { error }. Several sections may go to one file.
 */
export function moveSections(text, moves) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const all = sectionsOf(text);
  const picked = [];
  for (const m of moves) {
    const heading = String(m?.move || '').trim();
    const found = all.filter((s) => s.heading === heading);
    if (found.length !== 1) return { error: `the section "${heading}" ${found.length ? `appears ${found.length} times` : 'is not in the file'}` };
    const [s] = found;
    if (s.level < 2) return { error: `"${heading}" is the title, not a section` };
    if (!REFERENCE_RE.test(String(m.to || ''))) return { error: `not a reference file of the skill: ${m.to || '(none)'}` };
    const said = String(m.pointer || '').replace(/\s+/g, ' ').trim();
    if (!said || said.length > 400 || /^#/.test(said)) return { error: `"${heading}" needs one line that says when to read ${m.to}` };
    if (!lines.slice(s.start + 1, s.end).join('').trim()) return { error: `the section "${heading}" is empty` };
    if (picked.some((p) => s.start < p.end && p.start < s.end)) return { error: `"${heading}" overlaps another section that is moved` };
    picked.push({ ...s, to: m.to, pointer: said.includes(m.to) ? said : `\`${m.to}\`: ${said}` });
  }
  if (!picked.length) return { error: 'no section to move' };
  picked.sort((a, b) => a.start - b.start);
  const moved = new Map();
  const parts = [];
  const out = [];
  let at = 0;
  for (const s of picked) {
    const body = relink(lines.slice(s.start, s.end)).join(eol).trimEnd();
    moved.set(s.to, moved.has(s.to) ? `${moved.get(s.to)}${eol}${eol}${body}` : body);
    parts.push({ heading: s.heading, to: s.to, pointer: s.pointer, text: body });
    out.push(...lines.slice(at, s.start), s.heading, '', s.pointer, ...(s.end < lines.length ? [''] : []));
    at = s.end;
  }
  out.push(...lines.slice(at));
  const after = out.join(eol);
  return { after: at >= lines.length ? `${after.trimEnd()}${eol}` : after, moved, parts };
}
