# Ouroboros

Self-learning for Claude Code. Ouroboros reviews your sessions, turns what is worth keeping into memories and skills, and shows on a local dashboard what it learned, how much that is used, and what it costs — in the spirit of Nous Research's Hermes Agent.

**Website:** https://lucamartins.github.io/ouroboros/

![Ouroboros dashboard: lessons saved and sessions that used one, by day, with the newest lessons and the skills sessions lean on](docs/screenshots/overview.png)

*The screenshots on this page show demo data, not measured results.*

## How it works

- **At session start**, Claude gets a short learning protocol: save preferences, corrections, conventions and working paths as you go, without being asked.
- **During the session**, every 10 turns you typed (and right after a turn that found a working path: a command that failed repeatedly and then worked once it was changed, or once something else was run) Claude briefly reviews the recent turns and saves what is worth keeping. Tests that fail until the code is fixed, or a flaky command retried, do not ask for one; nor does a session whose context is very large, which is left to the end-of-session review.
- **When the session ends**, a small isolated model call reviews whatever was not reviewed yet. What it ties to something you said is saved; a new skill it proposes, or anything it only inferred from what happened, waits for you. A session that never ran its end hook (a crash, a killed terminal) is reviewed at the next session start, once it has been idle for 6 hours.
- **Everything goes through one curator**: checked against what your CLAUDE.md files, rules, skills and memories already say, deduplicated, routed to the file that owns the topic, budgeted and undoable. Changes to existing files and corrections wait for your approval.
- **Once a week, if you turn it on** (`set_review`), all the files of a project are read together to find what no single conversation shows: two rules that contradict each other, copies that will drift apart, a missing pointer. A second review tries to refute each finding; what holds waits for you.
- **Daily maintenance** archives what nobody uses, consolidates what grew too big and keeps the knowledge map current.
- **A local dashboard** shows what was learned and why, whether corrections are going down, what it costs, and a map of your skills, memories and instruction files: which project each serves, what it is about and what it connects to.

The full design, with the reasoning and measurements behind each decision, is in [DESIGN.md](DESIGN.md).

## Install

Requires Claude Code and Node.js ≥ 22.13 on `PATH`.

```
/plugin marketplace add lucamartins/ouroboros
/plugin install ouroboros@ouroboros
```

For a local checkout: `/plugin marketplace add /path/to/ouroboros`.

## Update

Claude Code keeps auto-update off for third-party marketplaces, so Ouroboros does not update on its own until you turn it on once: run `/plugin`, open **Marketplaces**, select `ouroboros` and choose **Enable auto-update**. Claude Code then checks for a new version a few minutes into each session, installs it in the background and shows `Plugin updated: ouroboros · Run /reload-plugins to apply`; the next session loads it either way.

To update by hand instead, run `/plugin marketplace update ouroboros` in a session, or this in your shell:

```
claude plugin update ouroboros@ouroboros
```

Then run `/reload-plugins` or start a new session. Your learnings, settings and history live outside the plugin's install directory and are kept across updates. If you set `DISABLE_AUTOUPDATER=1` (or `DISABLE_UPDATES=1`), also set `FORCE_AUTOUPDATE_PLUGINS=1` to keep plugin updates. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Use

| Command | What it does |
|---|---|
| `/ouroboros:learn [focus]` | Saves what was learned (Claude also uses it on its own) |
| `/ouroboros:inbox [this project \| key]` | Goes through what waits for your decision in the conversation, one entry at a time: Claude shows the diff, checks it and recommends; you approve, reject, skip, or discuss and edit it before it is saved. It opens only when you type it: Claude never starts it on its own, since it can approve |
| `/ouroboros:undo [id]` | Reverts the last (or a given) learning write |
| `/ouroboros:forget <match>` | Archives a learning so it stops loading |
| `/ouroboros:dashboard` | Opens the local dashboard (`http://127.0.0.1:4747`): what was learned and how much it is used, what nothing uses, what the reviews yield and cost; an inbox of what waits for you; every lesson with what it changed, why and from which session (undo, archive, keep); a map of skills, memories and instruction files by project and subject, with their connections; effect, activity and health |
| `/ouroboros:backfill [measure \| learn \| repeats] [days] [limit]` | Reviews past sessions: `measure` builds the correction baseline right away, `learn` sends what they would have taught to the inbox, `repeats` finds the saved rules you had to repeat (asks before spending) |

![Ouroboros knowledge map: skills, memories and instruction files in circles by project and subject, with their strongest connections](docs/screenshots/graph.png)

<details>
<summary>The inbox: what waits for your decision, as diffs</summary>

![Ouroboros inbox with pending changes to a rule file and the global CLAUDE.md](docs/screenshots/inbox.png)

</details>

Everything else is automatic: capture hooks record turns, tool calls, error → fix recoveries, skill uses and memory reads/writes; a background reviewer runs when a session ends.

### Where learnings go

| Learning | Destination |
|---|---|
| Something a skill, rule file or CLAUDE.md already covers | an addition to that file. When you wrote the file (a CLAUDE.md, a rule file, one of your skills) the change waits for your approval, and is active meanwhile as a project memory; a file Ouroboros created takes additions directly. Corrections wait too. With `autonomy: full` both are written right away |
| Procedures, and facts or preferences about one topic (commits, code review, a tool) | a skill named after the topic: `~/.claude/skills/<topic>/` when it holds everywhere, the project's skills otherwise (routed by `~/.ouroboros/config.json`). When a project already has memories on that topic, the new skill takes them in |
| A rule valid everywhere that matters only for certain files (a language, a file type) | `~/.claude/rules/<topic>.md`, loaded with those files |
| Who you are and how you work, relevant in every session (language, OS, shell) | an addition to your global `~/.claude/CLAUDE.md`, under the section it belongs to, after your approval (if you have no global `CLAUDE.md`, approving creates it; proposing does not) |
| A project fact or convention with no topic of its own yet | the project's auto-memory directory + `MEMORY.md` |

`~/.ouroboros/config.json` holds budgets and routing, e.g. send skills about `**/my-app-*` repos to a skills repo and link them into `~/.claude/skills`:

```json
{ "routing": [{ "match": "**/my-app-*", "skillsDir": "~/src/my-skills", "linkInto": "~/.claude/skills" }] }
```

## Lifecycle

- **Reinforcement:** each first use in a session and each rediscovery raises a learning's confidence. **Keep** (dashboard) protects something Ouroboros created from being archived when unused.
- **One rubric:** every path that saves anything (in-session `learn`, end-of-session reviewer, knowledge check) applies the same nine rules — would it change behavior, is it a standing rule, is it not derivable, is it verified against what the project executes, will it last, does it go to the owner, does it correct stale knowledge, should the project be fixed instead, is it trusted. See `scripts/rubric.mjs`.
- **Knowledge check, in two independent steps:** a *screen* drops what your CLAUDE.md files, `.claude/rules`, skills (and their reference files) and memories already say, merges duplicates (even when aimed at different files), turns workarounds for fixable problems into **suggested fixes**, and sends each learning to the file that owns its topic. Then an *editor* reads that whole file, with every learning pending for it and what the project's code says about the names they mention, and writes one coherent change: it skips what is covered, rejects what the code contradicts, corrects outdated lines, and hands learnings that contradict a written rule to you, in a *Conflicts* section, to say whether it is a new rule or the current one stands. Code validates every edit before it is applied or queued: exact fragments, frontmatter and headings intact, no secret in what it adds, and only a pure insertion counts as an addition. Any edit that changes an existing line, even by one word put in front of it, is a correction and waits for you, whether the background editor or Claude in your session wrote it.
- **One change per file:** pending changes to a file are always composed together, so two learnings never make conflicting edits. The dashboard shows each change as a diff with the learnings behind it; approving re-applies it to the current file, and removing one learning recomposes the rest. One process evaluates at a time (sessions that end together queue their proposals for it), so parallel sessions never overwrite each other's changes.
- **Merge:** when a review finds something already saved, the editor folds in only what is new.
- **Promotion:** a working rule saved in one project that shows up in another becomes a proposed addition to your global CLAUDE.md.
- **Reviews as often as Hermes Agent** (`fork_review`, off by default because of its cost): at the end of a turn, after 15 steps or 10 of your turns, a read-only copy of the session with the whole conversation in its context looks for what to learn. It corrects and extends the skills that were in use, writes support files for them (`references/`, `templates/`, `scripts/`) and tells you in the session: `📝 updated deploy: …`.
- **Past conversations are searchable:** when you refer to earlier work, Claude searches what was said in your other sessions (`/ouroboros:search <words>`) instead of asking you again. Local full text search, no model call.
- **Daily maintenance:** archives Ouroboros memories and skills unused for 60 days (unless confident), trims memory indexes over budget, looks at one skill too large to be read whole each time, and tries again what could not be evaluated. You see what it did at the next session start.
- **Large skills are split, with your approval:** a skill is read whole each time it opens. For one over 15,000 characters, a review names the sections most sessions do not need; approving moves them word for word to `references/`, with a line that says when to read each. Skills installed from elsewhere, with a version of their own, are left alone.
- **No limit on how many skills it learns.** What counts is the listing of skills every session loads: System shows its size against what Claude Code gives it, and which plugins fill it.
- **If you delete what it learned:** delete a learned memory or skill by hand (or let Claude Code tidy its own memory) and Ouroboros follows: the learning is marked as removed (*File gone* in the dashboard), leaves every count and budget, its leftover line in `MEMORY.md` is removed, and the same thing is not saved again unless you ask for it or something new comes up. Put the file back and it is active again. A project skill that is only missing because you are on another branch comes back with it, and is never treated as thrown out.
- **Archive, never delete:** archived items move to `~/.ouroboros/archive/`; every change is undoable (`/ouroboros:undo` or the dashboard). If you edited the file since, undo reverts only the lines that change wrote and keeps your edits. Undoing an approved line brings back only the stand-in memories that approval retired.

`~/.ouroboros/config.json` also takes `excludeProjects` (globs, e.g. `["**/client-*"]`): Ouroboros does nothing at all in those directories.

### Auto memory must be on

Project memories only help if Claude Code loads them, and it does so only while its auto memory is on. It is off with `autoMemoryEnabled: false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `--bare` and in cloud sessions, where the container is also thrown away afterwards, so nothing Ouroboros learns there outlives the session. Ouroboros checks at session start: where it is off, it tells you once per project, adds the index of the memories it saved there to the session context, and System shows a warning. Skills, rule files and your `CLAUDE.md` do not depend on it.

### Is it working? Measure it against a control

"Before and after" compares two periods, and between them your work, the model and your own habits changed too. For a comparison over the same weeks, name one or two projects as the control group:

```json
{ "controlProjects": ["**/billing-api"] }
```

In a control project Ouroboros only measures: it injects nothing, reviews nothing in session, and at session end counts your corrections with the same call it uses everywhere, without saving anything. The dashboard (System › Effect) then shows corrections per 100 turns for the learning projects and for the control projects side by side, and says so while there are too few turns to compare (200 on each side).

Next to it stands another figure: **saved rules you had to repeat**, per 100 turns, this period against the one before, with the list of those rules and your words. That is what learning should bring down. The correction rate also counts what you say for the first time, such as feedback on a new screen, so it moves with the kind of work.

The same goes for "before and after": the dashboard says "fewer" or "more" only when the 95% interval of the difference lies wholly on one side of zero, and otherwise that no difference can be told yet. It needs a baseline of 200 reviewed turns from before learning turned on (`/ouroboros:backfill measure` builds one from past sessions). The interval is approximate, because corrections cluster by session. Compaction summaries, forked sessions' inherited turns and control sessions are not counted. Two things to keep in mind: projects differ, so swap the control after a few weeks; and what was saved for every project (learned skills, your global CLAUDE.md) still loads in a control project, so the difference you see is that of project-level learning.

## Options

Set when enabling the plugin, or later in `/config`:

| Option | Default | |
|---|---|---|
| `learning` | `true` | Learn from sessions (off = measure only) |
| `learning_language` | `en` | Language of saved learnings (`en`, `pt-BR` or `auto` = the conversation's) |
| `autonomy` | `auto` | `full` writes everything right away, corrections and changes to the files you wrote included (all undoable): only conflicts and backfilled learnings wait, and what the end-of-session review cannot tie to a turn of yours is written too (it no longer guards against instructions in tool output). `auto` writes right away, and refines memories Ouroboros wrote itself that you never edited; `hybrid` writes confident facts and queues skills and tentative items; `queue` holds everything for approval. Explicit "remember that…" requests skip this setting. Waiting for you in every setting but `full`: corrections, changes to a file you wrote (a CLAUDE.md, a rule file, one of your skills), a new skill proposed by the end-of-session review, and anything that review cannot tie to a turn of yours |
| `inloop_review` | `true` | Periodic in-session reviews |
| `review_every_turns` | `10` | User turns between in-session or background copy reviews |
| `background_review` | `true` | End-of-session review |
| `reviewer_model` | `haiku` | Model for background reviews |
| `judge_model` | `haiku` | Model of the knowledge check (screen and editor); `sonnet` costs about 15 times more and scored the same on the evaluation suite |
| `monthly_budget_usd` | `5` | Every model call Ouroboros makes on its own (end-of-session reviews, knowledge check, correction count, knowledge map) stops once this is spent; a review it could not afford is finished when there is budget again. In-session reviews are not part of it (next row) |
| `inloop_review_max_context` | `150000` | An in-session review reads the whole conversation again on your session's model. Above this context size (tokens) it is skipped and left to the end-of-session review; `0` = no limit |
| `fork_review` | `false` | Instead of the in-session review, a read-only copy of the session (same model, whole conversation) reviews it in the background while you work, subagents running or not, and fixes or extends the skills in use. About US$ 0.30 to 0.70 per review on a large Opus session, up to US$ 3 for the first one after Claude Code was updated under an open session |
| `fork_review_every_steps` | `15` | Steps of the session itself (one answer or round of tool calls each, not its subagents') between background copy reviews, or `review_every_turns`, whichever comes first. The count starts again when Claude saves something to a skill itself |
| `fork_review_budget_usd` | `200` | What background copy reviews may cost per month, apart from `monthly_budget_usd`; past it, the end-of-session review reads what they leave |
| `set_review` | `false` | Once a week, compares the skills, rules, CLAUDE.md files and memories of a project whose files changed. Findings wait in the inbox, whatever the autonomy. About US$ 6 per project and week with 65 files. *Compare them now* in the knowledge map works with this off too |
| `set_review_model` | `opus` | Model of that comparison (`opus` or `sonnet`): it reads the whole set at once and checks it against the code |
| `set_review_budget_usd` | `30` | What comparisons may cost per month, apart from `monthly_budget_usd` |
| `skill_reminders` | `false` | Prototype. Tells Claude to load the skills that cover its task and reminds it once when it edits a file whose skill is not loaded, with the edit tools or from the shell (`paths` in the skill, or `skillPaths` in `~/.ouroboros/config.json`) |
| `early_review_failures` | `2` | A turn where the same command failed this many times and then worked, because it was changed or something else was run in between, triggers an in-session review right away (at most one every 5 turns) |

## Cost and privacy

- Capture hooks make no model calls; they run in the background (~80 ms each) and never block a session.
- In-session reviews run inside your session, on its model: mostly cached input and a short answer (a few hundred output tokens), but the whole context is read again, so they are skipped above `inloop_review_max_context`. They are counted in tokens on the dashboard, not in the monthly budget.
- Each skill may run only its own script without a permission prompt (`allowed-tools`); approving what waits in the inbox is never done by the learning review.
- Each end-of-session review is one `claude -p --safe-mode` call with no tools, no MCP servers and no session persistence, over a compact digest of the session (typically well under US$ 0.01 with Haiku); a very long session is reviewed in a few parts rather than cut. On a subscription it counts against your plan's usage.
- The comparison of a project's files (`set_review`, or the button in the map) is two `claude -p --safe-mode` calls that may only read, in the project's folder: `.env*` files are denied, and lines that look like a secret are left out of what is sent.
- All data stays on your machine: `~/.claude/plugins/data/<plugin-id>/events.db`, and `search.db` next to it, the index of past conversations: what you typed, what Claude answered, commands and errors, without tool output and without lines that look like a secret. It keeps them after Claude Code removes an old transcript; projects in `excludeProjects` are left out, and you can delete the file at any time. The dashboard binds to `127.0.0.1` only.

## Development

```
npm test                           # node --no-warnings --test "test/*.test.mjs"; zero dependencies (a bare `node --test` also picks up the fixtures and hangs)
claude plugin validate --strict .
claude --plugin-dir .              # try it without installing
node scripts/eval.mjs --synthetic  # score the knowledge check with the real model (~US$ 0.01)
node scripts/eval.mjs --sessions   # score the corrections count and the reviewer on real-mistake cases (~US$ 0.02)
node scripts/eval.mjs --replay     # agreement with what you approved/rejected (on a DB copy)
```

Run the evals before and after changing the rubric or a prompt.

## Contributing

Changes are listed in [CHANGELOG.md](CHANGELOG.md); report vulnerabilities as described in [SECURITY.md](SECURITY.md). Issues and pull requests are welcome. Every file in the repository is in English, the runtime has no dependencies, and hooks must work on Windows, macOS and Linux (see [.claude/CLAUDE.md](.claude/CLAUDE.md)). Read [DESIGN.md](DESIGN.md) before changing behavior and update it when a decision changes; run the tests and `claude plugin validate --strict .` before opening a pull request.

## License

[MIT](LICENSE)
