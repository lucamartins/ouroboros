# Changelog

All notable changes to Ouroboros. Versions follow [semantic versioning](https://semver.org/) (pre-1.0: a minor version may change behavior). The reasoning behind each change is in [DESIGN.md](DESIGN.md).

## 0.34.0 — 2026-12-27

Skills become the main home of what is learned (DESIGN.md §7.5, §6.9).

- Preferences and procedures about a topic now share one skill, instead of a separate `learned-prefs-…` skill for preferences. What matters only for certain files is still a rule.
- **Learned skills and rules lose the `learned-` prefix** and are named after their topic. Yours are renamed at the next session start, with their history, their pointers and their undo; a notice lists them. A name you already use is left alone.
- When a project's memories on a topic add up, the new skill takes them in and archives them, in one undoable step.
- No more limit of 30 learned skills: none is refused or archived because of how many there are. Unused ones are still archived after 60 days. `limits.learnedSkills` is ignored.
- **Large skills are split, with your approval.** For a skill over 15,000 characters, a daily review proposes which sections to move to `references/`. The text is moved word for word, and one undo puts it back.
- System shows the listing of skills each session loads against what Claude Code gives it, in a 200K and a 1M context, and which plugins fill it. Past it, Claude Code drops the descriptions of the skills used least.
- Fixed: skills of plugins that name their own skill folders were missing from the inventory.
- Fixed: undoing a change that wrote the same file more than once was refused as a conflict.

## 0.33.0 — 2026-12-26

A project's files are compared with each other (DESIGN.md §6.8).

- New option `set_review` (off by default because of its cost): once a week, for a project whose files changed, one review reads all its skills, rules, CLAUDE.md files and memories together, with your global CLAUDE.md, and looks for what only shows side by side: contradictions, copies that will drift apart, missing pointers, descriptions that open the wrong skill. A second review tries to refute each finding.
- Nothing is changed on its own, whatever the autonomy: findings wait in the inbox with a quote from each file, what goes wrong today and the exact change. Approving one changes every file it names, or none; one undo reverts them all.
- *Compare them now* on a project in the knowledge map runs it at any time, option on or off.
- It has its own model (`set_review_model`, Opus) and monthly budget (`set_review_budget_usd`, US$ 30), shown in System.
- A skill description already longer than 300 characters can be edited up to Claude Code's limit of 1,024.

## 0.32.0 — 2026-12-26

A saved rule gets a pointer in the skill that was in use (DESIGN.md §6.6).

- The background copy (`fork_review`) now asks, for each lesson and each rule you had to repeat, which loaded skill the work was running through. When the rule belongs to a skill that was not loaded, it stays there and the loaded skill gets one line pointing to it, at the step where it is needed.
- On 13 past moments judged blind by two judges, it answered 6 of 9 repeated rules, against 4 before, with no wrong proposal. Giving the review the knowledge map as well did no better, so the review does not get it.

## 0.31.0 — 2026-12-26

The knowledge graph becomes a map: what each item is about and which project it serves, instead of where its file happens to be (DESIGN.md §9.4).

- A skill in your user folder that serves one project is now shown with that project. Claude reads each skill, memory, CLAUDE.md and rule file once and says its subject, its project and why; names do not decide. The links and the use can overrule it (then the item stays with what works everywhere, listed as *Unclear place*), and you can move any item from its panel. Only the map changes: no file is moved.
- The map is updated once a day with what is new or changed, or on request. On a setup with 79 items the first one cost US$ 0.16 with Sonnet and about 0.01 with Haiku; it counts in `monthly_budget_usd`. It is off when `learning` or `background_review` is off.
- New drawing: a circle per project, in it one per subject, in it the items. Circles no longer overlap or grow around empty space, repositories inside a project with a CLAUDE.md join it, and only the strongest connection of each item is drawn until you point at it. Click a project or a subject to zoom into it.
- Fixed: a project showed its whole path as its name when a temporary or deleted copy had the same folder name.

## 0.30.0 — 2026-12-26

A new dashboard: it opens on what Claude learned and whether it is used, in a new look, light and dark (DESIGN.md §9.1, §9.2).

- **Home** replaces the Overview: a ring with a spoke per day (lessons saved outside, sessions that used one inside), how many sessions worked with something Ouroboros taught, the newest lessons with their reason, and the skills sessions lean on with what each gained.
- New: **not used for 30 days**, the skills and memories nothing opened, with Archive for those Ouroboros created; and **what the reviews yield**, by kind of review: how many ran, the lessons they saved, what they cost, and the cost per lesson.
- A session counts as using a lesson when it loads any skill or memory Ouroboros wrote to, your own skills included, after it wrote there. Before, only what it had created counted.
- **Learned** is a page of its own, by day; a lesson written to several files says its title and reason once. Old links keep working.
- The before/after figures, their interval, the control group and the trend moved to System › Effect, unchanged.
- The page uses Geist, shipped with the plugin; nothing is loaded from the network.

## 0.29.0 — 2026-12-26

Learning as often and as actively as Hermes Agent, after comparing the two on the same machine (DESIGN.md §6.6, §6.7).

- `fork_review` runs at Hermes's pace: at the end of a turn, after 15 steps (`fork_review_every_steps`, which replaces `fork_review_every_tools`) or `review_every_turns` typed turns, counted again from zero when Claude saved something itself. It has a monthly budget of its own (`fork_review_budget_usd`, 200), so it cannot stop the end-of-session reviews.
- The copy has a new prompt that tells it to act on every signal, to fix first the skill that was in use, and what a good skill looks like. On six real sessions, judged without knowing which was which, it made 21 good proposals and 7 weak ones, against 10 and 0 from the old one, none wrong; the prompt was then tightened against what made the 7 weak.
- Skills can grow **support files**: `references/`, `templates/`, `scripts/`, `examples/` and `assets/` of a skill, with a pointer added to its SKILL.md. Below `full` autonomy they wait for you, except new notes in a skill Ouroboros created.
- What a background copy learned is shown **in the session**, at the end of the next turn or with your next message, and Claude is told to read again a skill that changed after it was loaded.
- `/ouroboros:search`: full text search over your past conversations, with no model call. Claude is told to use it before asking you to repeat something.
- Fixed: a correction to a skill kept in a repository of its own (linked into `~/.claude/skills`) was refused when it named the file by its real path, and nothing said so. It is now written under the path Claude Code loads, and a review keeps the reason of every proposal it could not save.
- A session open since before a Claude Code update is reviewed too: only its first copy pays for a cold cache.
- Fixed: a learning for a `section` the file does not have yet was added at its end without the heading.
- Files of installed plugins are no longer patched: the plugin's next update would undo it.
- The Overview compares two periods only when about as many rules were saved in both, and the check no longer takes first-time feedback for a repeated rule because a general rule could be stretched over it. Repeats found by the 0.28 check are discarded: `/ouroboros:backfill repeats` counts them again.

## 0.28.0 — 2026-12-25

Four days of real use of 0.27 showed that neither prototype was reaching the work, and that the correction rate cannot judge learning (DESIGN.md §6.6, §9.2). No new mechanism.

- The Overview leads with **saved rules you had to repeat**, per 100 turns, this period against the one before, and lists them with your words and the file. At session end one more model call sets the corrections found against the rules saved before the session began (about US$ 0.04 with Sonnet; none when there is nothing to compare). It replaces a word comparison that was blind when you write in one language and the rules are saved in another. The correction rate stays below it: it also counts what you say for the first time. `/ouroboros:backfill repeats` checks past sessions.
- The suggestion to reword a rule comes when that rule was repeated in two sessions, and names it; two different rules of the same skill no longer add up.
- `skill_reminders` also sees files written from the shell (Bash and PowerShell: redirections, heredocs, `sed -i`, `cp`, `Set-Content`, short scripts), and says which file it is about. What cannot be resolved from the command's text gets no reminder.
- `fork_review` no longer waits for background subagents to finish: a session that orchestrates them almost never stopped without one running, so it was never reviewed. Its cadence counts the session's own tool calls and the turns you typed. A session that runs an older Claude Code than the one installed is skipped, because the copy could not use its prompt cache.
- System shows what the background copies yield and cost.

## 0.27.0 — 2026-12-21

Two prototypes, both off by default (DESIGN.md §6.6).

- `fork_review`: a read-only copy of your session, on the same model and with the conversation in its context, reviews it in the background while you work, instead of the in-session review. It runs every `fork_review_every_tools` tool calls (100) or `review_every_turns` turns, opens the skills and files it wants to correct, and proposes changes that go through the usual checks, your autonomy setting and undo. It counts in the monthly budget: US$ 0.23 to 0.40 per review measured on large Opus sessions with a warm prompt cache, several times more without it. The end-of-session review stays: after a compaction the copy no longer sees the whole session.
- `skill_reminders`: tells Claude to load the skills that cover its task, and reminds it once when it edits a file whose skill is not loaded. It never blocks. Say which skill owns which files with `skillPaths` in `~/.ouroboros/config.json`, or with `paths` in the skill.

## 0.26.0 — 2026-11-23

- New autonomy setting `full`: Ouroboros approves nothing on your behalf. Corrections, changes to your CLAUDE.md files, rule files and skills, and new skills from the end-of-session review are written right away, through the same checks, and each can be undone (`/ouroboros:undo` or the dashboard). A conflict you settle as a new rule is written without a second approval. Learnings the end-of-session review cannot tie to something you said are written too: in `full` nothing guards against instructions hidden in tool output (a web page, a file) beyond the secret filter and undo. Still waiting for you in `full`: conflicts, backfilled learnings (unless you run the backfill with `--autonomy full`), and learnings whose owner file could not be told apart. Changes already waiting when you switch stay in the inbox. `auto` remains the default and is unchanged.

## 0.25.0 — 2026-11-12

A third review of the mechanisms, each problem reproduced (in a throwaway directory or in a live session with the real CLI) before it was fixed (DESIGN.md §7.7). The fixes were also checked in six live sessions on Claude Code 2.1.323 (auto memory off: the rule saved in one session was applied in the next; `/compact` and a fork were measured by their own turns only); the last code commit was not run live and is covered by the 242 tests.

- If Claude Code's auto memory is off (`autoMemoryEnabled: false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `--bare`, a cloud session), a project memory was saved, announced as learned and never loaded: the next session did not know the rule. Ouroboros now checks at session start, tells you once per project, adds the `MEMORY.md` lines of the memories it saved to the session context, and System shows a warning. Cloud sessions keep nothing between runs.
- The correction rate no longer counts what you did not type. The summary Claude Code writes after `/compact` was counted as a turn of yours (and could pass as your evidence); a forked session reviewed and measured its parent's turns again. Control sessions are out of the trend and the baseline, and no longer count toward the overhead.
- The Overview's verdict says how sure it is. Both sides need 200 reviewed turns (the baseline too), the sentence gives a 95% interval, and "fewer" or "more" appears only when the whole interval is on one side of zero; otherwise it says no difference can be told yet. With no baseline it says so and how to get one. The interval is approximate, because corrections cluster by session. The chart is a true 7-day average, per calendar day.
- A review that could not save (the `learn` skill was denied, the curator failed) no longer closes its stretch as "nothing to learn": the turns are covered by the next review or by the end-of-session one. An explicit "remember that" was lost this way.
- A session that never got a `SessionEnd` (a crash, a killed terminal) is reviewed and measured at the next session start once it has been idle for 6 hours (not older than 7 days).
- Approval writes what the card showed. Approving a project memory no longer turns it into a line for your global `CLAUDE.md`; an approval the curator refuses leaves the entry waiting instead of emptying the inbox; a memory directory named in a proposal is ignored unless it is the project's own (it could write into `~/.claude/rules`).
- A learning held for you stays held when another learning for the same file arrives. A file Ouroboros wrote that you edited once stays yours.
- The second project that teaches a rule has it active at once, while the line for the global `CLAUDE.md` waits; undoing an approved line brings the stand-in memories back.
- More edits wait for you: a line glued under a rule ("except on Fridays…"), a command added inside a code block and an item under "Never:" count as corrections. Headings cannot be rewritten; files with a BOM or CRLF line endings are handled; more secret shapes are stopped. The ones still accepted are stated in §7.7.
- The evaluation queue is bounded and re-checked: a model failure is retried at the next check and at most twice, then the learning waits for you with the reason; a rejection made while a model call runs stays; a proposal you restored is not dropped again; a conflict you settled as a new rule is not dropped; an owner that cannot be told apart creates nothing instead of a duplicate; "could not check" is no longer read as "not found".
- The inbox: approving a learning that is part of a change now says so instead of approving the whole change; `edit` that drops everything is refused before anything changes; `resolve` accepts only `new` or `keep`. The `inbox` skill opens only when you type `/ouroboros:inbox`.
- Dashboard: the page cannot be framed by another site, and no request can stop the server; the approval rate counts only your decisions; "sessions opening a learning" matches a skill to its own project and divides by the right sessions; the skill-listing meter is what one session loads; the average per review divides by billed calls; bulk decisions need the count you confirmed; the token is fetched again after a restart; System shows what in-session reviews yield (how many saved something, what each read).
- Found by the final review of the whole change (three rounds in all, the last with mutation runs) and fixed before release: undo of an approved change brings back only the stand-ins that write retired; a conflict you settled as a new rule and a proposal you restored are never dropped by the editor, they return to you with its reason; an evaluation that was running while you approved or rejected an entry leaves it as you decided; a project path whose sanitized name passes 200 characters now gets the memory folder Claude Code uses (cut plus a hash), and `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE` is honored; only the learn step's own failures make a review count as unsaved, never after an `apply` that returned; the inbox card of a route whose owner could not be resolved says so and that approving saves a separate item; approving something saved meanwhile is settled instead of waiting for ever, while a refusal over budget or an error keeps waiting with its reason and the dashboard shows it as not done; the `forkedFrom` marker can only skip a marked prefix; a `candidateId` in a CLI payload is ignored; the editor's prompt and the `learn` skill say heading lines cannot change.
- Withdrawn from the design: "utilization rate" and "cost per hit" (never built; both depend on "use", which is a lower bound) and an `is_reviewer` column that never existed.
- Smaller: files archived the same day no longer overwrite each other; a command is recorded without its shell operators; the `SessionEnd` hook no longer declares a timeout it could not have; options are read from the environment or the defaults, never from an old snapshot; the launcher leaves another install's server alone.
- 0.25.1: a custom auto-memory directory (`autoMemoryDirectory`) is fully supported. It is resolved as Claude Code resolves it (managed policy settings first, then local, project and user settings; a value Claude Code refuses, such as a relative path, means the default directory, not the next setting). Memories in a directory named in a project's local settings are recognized as memories: the knowledge check no longer takes them for sources of truth, reads are counted, and the dashboard and the graph list them under their project. A memory saved there is recorded under its project instead of the folder's parent name.
- 0.25.2: raising the monthly budget takes effect at once. The dashboard showed the old budget until the next session started; it now reads the value `/plugin` saved when that is newer. Sessions the old budget held back are all finished by one worker at the next session start, newest first, while there is budget (until now, three per session start), and sessions an older version skipped for the budget this month are reviewed too.

## 0.24.0 — 2026-11-10

- Measure whether it works against a control, not only against the past. List one or two projects under `controlProjects` in `~/.ouroboros/config.json`: Ouroboros only measures there (nothing injected, nothing saved), and the Overview shows corrections per 100 turns for learning and control projects over the same period.
- A skill you wrote changes only with your approval, like a CLAUDE.md or a rule file. Until now a line could be added to it in `auto` without asking. What waits is active meanwhile as a project memory, so Claude knows it from the next session either way. Skills Ouroboros created still take additions directly.
- Proposing a fact for your global `CLAUDE.md` no longer creates that file when you have none: approving does, and undo removes it again.
- The inbox skill passes its JSON as a file in every example (no heredoc).
- The README says its screenshots show demo data.

## 0.23.0 — 2026-11-10

A review of the mechanisms, each problem reproduced before it was fixed (DESIGN.md §7.6).

- The daily maintenance runs. It never did: archiving what goes unused, trimming full budgets and retrying what could not be evaluated only happened in the tests.
- A change to a CLAUDE.md always waits for you, also when its path is written with `~` (it was written directly).
- An addition is whole lines added to a file. Words put inside an existing line ("do not" in front of a rule, a clause after it) now count as a correction and wait for you, as does any change to a description.
- If you delete a memory or skill Ouroboros learned (or Claude Code removes it while tidying its memory), Ouroboros notices at the next session start: it is shown as *File gone*, leaves every count and budget, its leftover line in `MEMORY.md` is removed, and it is not saved again unless you ask or something new comes up. Put the file back and it is active again (a project skill missing only because you switched branch comes back the same way, without being treated as thrown out).
- A long session whose review stops halfway (a failed call, the budget) is finished later from where it stopped, instead of being marked as reviewed. A review that failed, or that the month's budget could not pay for, is tried again too.
- Fewer in-session reviews you did not need: tests that fail until the code is fixed, or a flaky command retried, no longer ask for one; the count of turns ignores prompts you did not type (scheduled tasks, subagents reporting back); and above 150k tokens of context (`inloop_review_max_context`) the stretch is left to the end-of-session review. The monthly budget's description now says what it covers: in-session reviews are not in it.
- A new skill proposed by the end-of-session review waits for your approval in every autonomy mode, as does anything that review cannot tie to a turn of yours. Skills Claude saves in session still follow the autonomy setting.
- Skills no longer pre-approve every `node` command, only their own script, and approving is no longer something the learning review's script can do.
- The secret check also catches passwords inside URLs, bearer tokens, more token formats and "the password is …"; it no longer refuses a reference such as `$TOKEN` or `process.env.X`.
- The correction rate is read by the same model call with learning on or off. Sessions measured before this version keep their counts (same rules, a slightly different prompt). Measuring a session with learning off now takes two small calls instead of one.

## 0.22.0 — 2026-11-10

- Learn now, promote on approval. A rule about a project that belongs in its CLAUDE.md or a rule file still waits for your approval before that file changes, but Claude knows it from the next session: it is saved at once as a project memory. Approving writes the line and retires the memory; rejecting keeps the memory. Until now such rules did nothing until you opened the inbox, and you could find yourself repeating a correction that was waiting there.
- If that memory is refined before you decide (an exception, a correction), the change waiting for the file is updated too.
- The session-start notice says what was learned once, and no longer repeats everything that is waiting after each review.
- Not for corrections of what a file says, the global CLAUDE.md, or the `queue` setting: those wait as before.
- 0.22.1: the correction count no longer includes you changing your own mind or adding an exception to what you said; a planning or design conversation no longer leaves "lessons" as memories; having to repeat something already saved is now detected from your own words, not only when the reviewer notices; the dashboard inbox shows when a waiting change is already active as a project memory. `node scripts/eval.mjs --sessions` measures the session-reading prompts on cases from real mistakes.
- 0.22.2: outside a git repository a project is keyed by its folder exactly as Claude Code names it (the key no longer gains a drive letter on Windows for a path given without one).
- 0.22.3: from the first real use. The periodic review request shown in the session is a few lines instead of a screenful; it lists only commands that failed repeatedly (not one failed `git show` or a file read retried), says each earlier learning once, and no longer interrupts while background agents are still running.

## 0.21.0 — 2026-11-10

- In `auto`, Ouroboros refines a memory it wrote itself without asking, as long as you never edited that file: a later turn or session that extends or corrects it updates it directly (undoable). A file you touched by hand, anything you wrote, and every CLAUDE.md or rule file of yours still wait for approval; `hybrid` and `queue` are unchanged.
- When a memory is refined, its one-line description and its line in `MEMORY.md` are updated with it, so the rule Claude actually reads is the current one.
- 0.21.1: found by simulating real use. An exception you add to a rule in a later session the same day is no longer called a conflict; a working path you confirmed is no longer dropped because a variable it names is not in the repo; a session continued one turn at a time (resume, headless calls) is reviewed instead of skipped forever; the session-start notice says what is waiting and says it once.

## 0.20.0 — 2026-11-10

- Fewer needless early reviews: a "recovery" is now a command that failed and then worked within the same turn, and retrying an edit until it applies no longer triggers one.
- An end-of-session learning must point at something real: a turn of yours that was reviewed, or a recorded failure-then-success. One that points at nothing waits for your approval instead of being written, whatever the autonomy.
- Robustness: a long knowledge check keeps its lock while it runs; on Windows the reviewer also works when Claude Code was installed with npm; capture events older than 400 days are deleted (use counts and the undo ledger are kept).
- `npm test` runs the suite (a bare `node --test` hangs on the fixtures).
- 0.20.1: found by running against the real model. The check that tells Claude "a file already covers this" found nothing on small setups and let a duplicate preference skill through; it now also recognizes a skill or rule file named after the topic. The `learn` and `inbox` skills pass their JSON as a file, which no longer trips Claude Code's command check.

## 0.19.0 — 2026-11-10

- Rules saved as memories (how you want Claude to work) are no longer archived for "not being used". Claude follows them from their line in the memory index without opening the file, so they looked unused exactly when they worked. Facts and pointers looked up on demand, and skills, still decay when nothing reads or invokes them.
- When you have to repeat something that is already saved, that is counted on the learning (shown in Knowledge › Learned), and from the second time one suggestion in the inbox asks to reword it. It never makes the learning more likely to be archived.
- "Sessions using a learning" is now "Sessions opening a learning", with what it can and cannot see.

## 0.18.0 — 2026-11-10

- A repository is one project everywhere. What a session in a worktree or a subfolder learned (the notice at the next session start, the inbox hint) now reaches every session of that repository; before, it waited for a session in that exact folder.
- From a worktree, project skills are written to the repository's main checkout, and changes go to its CLAUDE.md and rule files, not to the worktree's temporary copies.
- A change waiting for a file that no longer exists is closed with that reason instead of staying in the inbox as stale.

## 0.17.0 — 2026-11-10

- The correction rate is counted the same way before and after learning: one corrections-only reading of each whole session, with one definition and one model. Until now "after" mixed Claude's own count in the periodic review with the end-of-session reviewer reading only the last turns, so the comparison with the baseline did not hold. Counts made by the learning reviews are shown apart on the Overview.
- With learning on, each session end makes one more small model call for this (about the cost of a review, within the monthly budget). Rates shown for sessions before this version reflect only measure-mode reviews.

## 0.16.0 — 2026-11-10

- One answer to "where does this belong?" for every path: the file that already owns the topic, then a project memory, then a preference file, and the global CLAUDE.md only for what matters in every session.
- New destination for preferences valid on every project: one about a topic ("commits", "code review") goes to a personal skill for that topic, loaded when the topic comes up; one about certain files goes to a rule loaded with those files. Both are written without approval, so "remember that I prefer X" no longer lands by default in the global CLAUDE.md and its approval step.
- When Claude saves something in session and a skill, rule file or CLAUDE.md already speaks about it, the curator answers with that file so Claude patches it instead of creating a second copy.
- Your own rules in `~/.claude/rules` are now part of what the knowledge check reads.

## 0.15.0 — 2026-11-10

- Reviews of a session no longer start from nothing. Each one is told what the earlier reviews of that session saved, queued or did not save, so it refines an earlier learning instead of repeating it: Claude patches the file in session, and an end-of-session item marked as a refinement is folded into the file it refines.
- Something noticed but not settled yet (not verified, said once) can be left open by a review and is picked up by the next one, instead of being saved early or lost at the boundary between reviews.
- The end-of-session review of a tail sees the turns just before it as context, the end of the message the user is answering, and the failures the session worked through; a single last turn after an earlier review is reviewed instead of skipped.

## 0.14.0 — 2026-11-08

- Knowledge graph legible by default: reference files fold into their skill and open on selection, each project is a region, "similar" and project lines are off until asked for, unconnected items wait in the side panel, overlapping names wait for zoom, and the view survives redraws.
- 0.14.2: nothing is written on a label or a silence. A request Claude marks as yours ("remember that…") still skips the autonomy setting, but a correction or a change to a CLAUDE.md or rule file now waits in the inbox like any other; and a proposal the knowledge check returns no verdict for is checked once more and then waits for you, instead of being saved as new.
- 0.14.1: multi-line skill and memory descriptions (`>`, `|`, continued or quoted over several lines) are read in full, so previews show them; patching such a description replaces the whole value.

## 0.13.0 — 2026-11-08

- The knowledge graph is drawn with a vendored D3 subset (force layout, zoom, drag): the layout unfolds on screen, the camera glides to a selection, connections flow on focus, and what Ouroboros changed pulses. `prefers-reduced-motion` is respected. Still no install step and the same strict CSP.

## 0.12.0 — 2026-11-08

- Facts valid on every project are proposed as additions to the global `~/.claude/CLAUDE.md`, placed under the section they belong to and approved in the inbox. The separate `~/.ouroboros/user.md` profile is retired; a one-time migration turns its bullets into proposals.

## 0.11.0 — 2026-11-08

- Knowledge › Graph: skills, reference files, memories, CLAUDE.md and rule files with their links, mentions and shared use; broken `[[links]]` and unconnected items; filters and selection in the URL; an accessible side panel.
- 0.11.1: a local plugin's skills are listed from its folder.

## 0.10.0 — 2026-11-08

- The dashboard scales: server-side paging, filters and search on every list, the inbox grouped by project and then by file, bulk decisions per group, one project filter, and page state in the URL.

## 0.9.0 — 2026-11-08

- `/ouroboros:inbox`: go through pending entries in the conversation, one at a time, and approve, reject, skip, or discuss and edit them before anything is written.
- 0.9.1: each entry is a card with the user's own words from the session and the diff in the question.
- 0.9.2: word-level diffs; cards are copied verbatim, never hand-written.

## 0.8.0 — 2026-11-08

Mechanism review:
- Only a pure insertion counts as an addition; any rewrite is a correction and waits for the user, on both write paths.
- One evaluator at a time (a lease in the database); one pending change per file.
- The secret check runs on the added text; undo reverts only the lines its write changed.
- One memory-directory resolver (worktrees share their repository's memory); ancestor CLAUDE.md files are indexed; long sessions are reviewed in parts; the budget is checked before every model call; notices stay in their project.
- 0.8.1: the early in-session review fires after a recovery from repeated failures instead of after any long turn.
- 0.8.2: Knowledge › Learned shows one row per thing learned, with what it changed and why; Keep replaces Confirm.

## 0.7.0 — 2026-11-07

- Learning evaluation in four stages: screen, ground against the code, edit (one coherent change per owner file), validate in code. Pending changes to a file form one changeset, shown as a diff and re-applied to the current file on approval. Suggested fixes for workarounds; skill reference files as owners; `scripts/eval.mjs` (synthetic suite and replay).
- 0.7.1–0.7.3: the editor applies the rubric and sees other owners and sources of truth; conflicts with a written rule go to the user instead of being dropped.
- 0.7.4: the dashboard is organized around decisions.

## 0.6.0 — 2026-11-07

- One learning rubric (`scripts/rubric.mjs`) applied by every path that saves anything; triage routes each learning to the file that owns its topic.

## 0.5.0 — 2026-11-07

- Knowledge check: proposals are screened against existing CLAUDE.md files, rules, skills and memories before they are written or queued.

## 0.4.0 — 2026-11-07

- Lifecycle: reinforcement on use, daily decay and consolidation, merge on rediscovery, promotion to global facts, autonomy modes (`auto`, `hybrid`, `queue`), dashboard actions protected by a per-start token, `excludeProjects`, CI.
- 0.4.1: `/ouroboros:backfill learn` reviews past sessions into the approval queue.

## 0.3.0 — 2026-11-07

- Self-learning: periodic in-session reviews, end-of-session background review of the unreviewed tail, notices at the next session start, value and cost screens.

## 0.2.0 — 2026-11-07

- Manual learning: the curator (deduplication, routing, budgets, ledger), `/ouroboros:learn`, `/ouroboros:undo`, `/ouroboros:forget`, and the learning protocol injected at session start.

## 0.1.0 — 2026-11-07

- Measurement: capture hooks, a measure-only end-of-session reviewer, `/ouroboros:backfill`, and a read-only local dashboard.
