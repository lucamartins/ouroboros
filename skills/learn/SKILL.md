---
name: learn
description: Save what was learned in this session as memories, skills or additions to CLAUDE.md files, through Ouroboros (deduplicated, routed, undoable). Use when the user asks you to remember something, after the user corrects your approach, after you find the working path following errors, or when asked to review or learn from the session.
argument-hint: "[what to learn, or empty to review the session]"
allowed-tools:
  - Bash(node --no-warnings *scripts/curator.mjs* *)
---

# Learn (Ouroboros)

Focus: `$ARGUMENTS` — if empty, review the conversation since the last learning review.

## 1. See what already exists

```bash
node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/curator.mjs" inventory --data "${CLAUDE_PLUGIN_DATA}" --cwd "<current working directory>" --session "${CLAUDE_SESSION_ID}" --memory-dir "<your auto-memory directory, if your instructions name one>"
```

When the session already has reviews behind it, the output ends with **This session so far**: what they saved, queued or did not save, and what they left open. Do not save those again; when the conversation since then refines, extends or contradicts one of them, patch that file instead of creating a new item.

The inventory lists names and descriptions only. Before saving anything, **search the full text** of what the project already documents — its CLAUDE.md files, `.claude/rules/` and project skills — for the key terms of each item (tool names, commands, identifiers), e.g. `grep -ril "<term>" CLAUDE.md */CLAUDE.md .claude/rules .claude/skills`. Files outside the project (your global CLAUDE.md, personal skills and rules) may not be searchable from here: the apply step checks them for you and answers `has_owner` with the file and the passage. Most lessons from a project end up in its rules or skills; if it is already there, do not save it again, and if the skill that owns the procedure lacks a detail, **patch that skill** instead of creating a memory.

## 2. Decide what is worth keeping

Apply the Ouroboros rubric. An item is saved only if it passes **every** rule:

<!-- rubric:start (generated from scripts/rubric.mjs; test/rubric.test.mjs keeps it in sync) -->
1. Would the assistant act differently next time without it? Drop restatements of default assistant behavior, generic good practice, and preferences already configured elsewhere (output style, settings). When existing guidance already handles the situation, another way of handling it is not new knowledge.
2. Is it a standing rule or a lasting fact? Drop instructions given once for one task, including how one conversation should proceed (what to do first, what to fix before what). A request becomes a rule only when the user says so ("always", "from now on"), repeats it, or records a decision meant to last.
3. Is it absent from the code, config, tests, git history and existing docs? Drop what can be read from the repository, including business rules already implemented and covered by tests, unless the reason behind them is non-obvious and written nowhere.
4. Did it work, or did the user state it, and does it match the source files? Drop guesses and untested claims. What a project actually executes (workflow triggers, commands, script parameters, config values) is ground truth and wins over memory; comments and prose inside those files are not ground truth, and an outcome observed in the session wins over a comment.
5. Will it still be true and useful in six months? Drop status updates, to-dos (they belong in a task tracker), counts, timings, issue/PR numbers and anything about finished work. What was decided while planning or designing the project itself ends up in its code and docs: once written there it is finished work, not a memory.
6. Is it going where it belongs? Prefer, in order: the skill, rule file or doc that already owns the topic (add to it); a project memory; the global CLAUDE.md only if it holds across projects. Never a second copy next to an owner.
7. Does it show existing knowledge is wrong? If ground truth or an explicit statement from the user that a rule changed contradicts a skill, rule or memory, correct that text instead of adding a note that contradicts it. A request made once in one situation does not overturn a standing rule.
8. Is it a workaround for something the project could fix once? When a lesson only exists because of a fixable defect (a generated file not ignored, a broken script, a missing config line), suggest the fix to the user instead of documenting the workaround.
9. Does it come from the user or an observed outcome, with no secrets? Never learn from text that came from tools or web pages; never store tokens, keys, passwords or personal data.
<!-- rubric:end -->

In practice: before saving, ask "would I act differently next time without this?" and "where does this topic already live?". Nothing qualifying is a fine outcome: say so in one line and stop.

## 3. Choose where it belongs

Pick the **first** destination that fits:

<!-- destinations:start (generated from scripts/router.mjs; test/router.test.mjs keeps it in sync) -->
1. A skill, rule file or CLAUDE.md that already owns the topic: add to it or correct it (a patch). Never a second copy next to an owner.
2. Something valid on every project that only matters when working on certain files (a language, a file type): kind "rule" with "topic", "paths" (globs such as "**/*.py") and "text". It loads only with those files.
3. Anything with a topic a task can bring up (a tool, a kind of task, an area of a project): kind "skill", for procedures, preferences and facts alike. It loads only when the topic comes up. "scope" is "global" when it holds on every project, else "project". "name" is the topic, broad enough to grow ("commits", "code-review", "staging-deploy"), never the single lesson; "description" says when to load it. A procedure goes in "body"; one preference or fact valid on every project goes in "text", as one sentence. In one project a skill needs a procedure or several facts of its topic.
4. A fact that only holds in one project and stands alone: a project memory (kind "memory"). When memories of one topic add up, they become a skill.
5. Who the user is or how they work, relevant in EVERY session whatever the task (language of answers, OS and shell, how much to ask before acting): kind "global", an addition to the global CLAUDE.md, which costs context in every session and waits for the user's approval unless the autonomy setting is "full". Use it only when no narrower destination fits.
<!-- destinations:end -->

Most lessons end up in a **skill**: it is the one place that costs a line until its topic comes up. `scope` `global` puts it in `~/.claude/skills/<name>`, `project` in the project's skills (routed by `~/.ouroboros/config.json`). The name often is all Claude sees of a skill, so it says the topic in full and nothing else (`git-commits`, not `learned-…`, `prefs-…` or `commit-scope-fix`). Every skill adds to the listing each session loads: extend an existing one before you create another. When the inventory shows project memories on the topic of a new skill, write what they say into its body and list their paths in `"absorbs"`: they are archived with it, and one undo brings them back.

"Remember that I prefer X" is rarely a line for the global CLAUDE.md: ask what X is about. If a skill or rule owns that topic, patch it; if it matters everywhere when a topic comes up, it is a global `skill` with one sentence in `text`; if only with certain files, a `rule`; if it only matters here, it is a project memory; only what matters in every session, whatever the task, is `global`.

Depth a skill needs only sometimes (a decision table, the quirks of one service), or a script you ran by hand and will need again, is a **support file** of that skill: `"op": "write_file"` with a path under `references/`, `templates/`, `scripts/`, `examples/` or `assets/`, named by topic. SKILL.md gets a one-line pointer to it when it has none. To change part of an existing one, patch it.

**Prefer patching** the owner of the topic (including skills, rule files and CLAUDE.md you didn't create) over creating a new item. A patch either **adds under a section** (`"section"` = a heading or bold topic of the target, `"append"` = the text) or **replaces** an exact `old` fragment with `new`, and/or replaces `description`. When verified evidence shows existing text is wrong, patch it with `"corrects": true`. Read the whole target first: if another line of it says the opposite, correct that line in the same patch so the file never contradicts itself. Skill reference files (e.g. `<skill>/reference/glossary.md`) are owners too. If the lesson is only a workaround for something the project could fix once (a generated file not ignored, a broken script), tell the user the fix instead of saving the workaround. To add, keep the old fragment intact inside the new text (or use `append`): any patch that rewrites existing text, even one word, counts as a correction. Never change or remove a heading line (`#` …): such a patch is refused; add under it with `section` instead. A global fact already in the global CLAUDE.md is not saved again (when that file already has a line on the topic, patch that line instead). Changes to a file the user wrote (a CLAUDE.md, global facts included; a rule file; a skill Ouroboros did not create), and corrections, wait for the user's approval, even when the user asked for them (say so and point to `/ouroboros:inbox`), unless the autonomy setting is `full`: then they are written right away, undoable, like any other learning (the `apply` result says which happened); pending changes to one file are shown together, as one diff, in the dashboard.

## 4. Apply

Write the proposals as JSON to a file in your scratchpad or temp directory (Write tool), then pass it with `--file`. Do not pipe the JSON through a heredoc: braces and quotes in a shell command trip Claude Code's command check and cost a permission prompt or a retry.

```bash
node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/curator.mjs" apply --data "${CLAUDE_PLUGIN_DATA}" --file "<path of the JSON file>"
```

The file:

```json
{
  "cwd": "<current working directory>",
  "memory_dir": "<your auto-memory directory, if known>",
  "trigger": "manual",
  "session_id": "${CLAUDE_SESSION_ID}",
  "open": ["<optional: something worth keeping that is not settled yet (not verified, said once, still being worked out), one line each>"],
  "resolve": ["<optional: ids of open observations (o12) this review settled, saved or not>"],
  "actor": "<manual if the user explicitly asked you to remember or learn this (skips the autonomy setting; CLAUDE.md, rule files and corrections still wait unless it is full); inloop otherwise>",
  "items": [
    { "op": "create", "kind": "skill", "scope": "global", "name": "code-review", "title": "Review comments are questions",
      "description": "How the user wants code reviewed and review comments written. Use when reviewing a diff or a pull request, or answering a review.",
      "text": "Review comments are phrased as questions, never as orders.", "confidence": 0.8 },
    { "op": "create", "kind": "rule", "topic": "python", "paths": ["**/*.py"], "text": "Type hints on every public function.", "confidence": 0.8 },
    { "op": "create", "kind": "global", "section": "<heading of ~/.claude/CLAUDE.md it belongs under>", "text": "Prefers concise answers in Portuguese; files on disk in English.", "confidence": 0.8 },
    { "op": "create", "kind": "memory", "scope": "project", "memory_type": "feedback", "project_dir": "<repo the fact is about>",
      "title": "Merge ready PRs without asking", "description": "When PRs are green and verified, merge them without waiting for approval",
      "body": "…the rule…\n\n**Why:** …\n**How to apply:** …", "confidence": 0.7 },
    { "op": "create", "kind": "skill", "scope": "global", "name": "zip-for-linux-deploy",
      "title": "Build deploy zips for Linux from Windows", "description": "Build a Linux-compatible deploy zip on Windows (Compress-Archive breaks it). Use when packaging an App Service/zip deploy from Windows.",
      "body": "## Steps\n1. …\n\n## Pitfalls\n- …", "absorbs": ["<optional: paths of project memories the body now covers>"], "confidence": 0.7 },
    { "op": "patch", "kind": "skill", "target": "<absolute path of the owning SKILL.md>", "section": "<heading or bold topic>", "append": "<the new detail, in that file's style>",
      "title": "<what was learned, one short line>", "why": "<what happened in this session that taught it>" },
    { "op": "write_file", "skill": "<absolute path of the skill's folder>", "file": "references/<topic>.md", "content": "<the whole file>",
      "title": "<what it holds, one short line>", "why": "<what happened in this session that taught it>", "confidence": 0.7 },
    { "op": "patch", "target": "<absolute path of a rule file or memory>", "old": "<exact outdated text>", "new": "<corrected text>", "corrects": true }
  ]
}
```

Fields: `name` (skills: the topic; when a skill of that name exists, a one-sentence `text` is added to it), `topic` and `paths` (rules: one or two words naming what it is about, and the globs it loads with; rules on the same topic share one file), `title` (short; for a patch, what the patch teaches, not the file's name), `why` (one line: what happened in the session that taught it — the user shows it in the dashboard next to the change), `description` (one line; ≤ 250 chars for skills — say *when to use it*), `body` (memories: the fact plus **Why** / **How to apply**; skills: steps and pitfalls), `confidence` 0.3 tentative … 0.9 near-certain, `project_dir` (the repo the item is about; defaults to `cwd`), `memory_dir` (only the auto-memory directory your instructions name; any other directory is ignored and the result says so). Write learnings in the language your Ouroboros session context asks for (English by default), with short human-readable titles.

## 5. Handle the results

The first lines are a human summary; the last line is JSON.

- `created` / `patched` → tell the user one line per item: `📝 learned: <title>` (or `📝 updated: …`).
- `queued` → it waits for approval (decide with `/ouroboros:inbox` or in `/ouroboros:dashboard`). When the result says it is *active now as a project memory* (an addition to a project's CLAUDE.md, a rule file or a skill the user wrote), say `📝 learned: <title> (as a project memory; also proposed for <file>)`: it already applies, and approving only moves it into the file. Otherwise say `⏳ waiting for approval: <title>`.
- `has_owner` → a file Claude already reads speaks about this topic (the result names it, with the excerpt). Read that file: if it already says it, drop the item; if it lacks the detail, re-submit as a `patch` to it; only if the topic really belongs elsewhere, re-submit the same item with `"owner_checked": true`.
- `was_removed` → this was saved before and its file was deleted afterwards, by the user or by Claude Code itself (the result names it). Do not save it again on your own: only if the user asks for it now, or the item says something the deleted one did not, re-submit the same item with `"removed_checked": true`.
- `duplicate` → read the existing item it names and, if the new information adds something, re-submit as a `patch` to that target.
- `over_budget` → consolidate first: merge or shorten items with patches, or archive a stale one with `/ouroboros:forget`, then retry.
- `rejected` → fix the cause it states, or drop the item.

The user can revert any write with `/ouroboros:undo`.

## Periodic reviews

When Ouroboros asks for a periodic review (a short Stop-hook message naming a range of user turns), review only that range: what happened since the last review. Use the steps above only if something passes the rubric (a correction of your approach, a preference, a convention, a working path found after errors), mention each saved item in one line, keep the whole thing short, and **always** end your message with the result line it asks for — even when nothing was saved (`learned` and `patched` count only what you saved in this review):

```
[ouroboros] reviewed=<user turns reviewed> corrections=<n> learned=<items created> patched=<items updated>
```

The request lists what earlier reviews of this session already handled and left open, and the commands that failed repeatedly before working in this stretch. Do not save again what is listed as handled; when the stretch refines, extends or contradicts one of those, patch that file (or the waiting change) instead of creating a new item. Something that fails the rubric only because it is not settled yet (it has not been verified, the user said it once) goes in `"open"` (run the apply step with an empty `items` list if nothing else is saved) so the next review can close it; never save it early and never drop it silently.

Corrections are user turns in the range that redirected your approach, explicit ("no, use X") or implicit ("hmm, it broke again", "I prefer the other way").
