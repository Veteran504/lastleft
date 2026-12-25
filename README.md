# lastleft

Your AI usage runs out in the middle of a task. The agent can't write a handoff any more, and the next session starts blind, or trusts a summary that is no longer true.

`lastleft` builds the handoff **without AI**, from git and the session the agent already saved on your disk. Every statement in it has a source. When you resume, **every statement is checked again**, and what changed comes first.

```
$ lastleft resume

## Changed since then: look at these again first

- S8 slug.js: edited by the agent 2026-12-24 06:37; modified, not committed
  Changed since: its content is different from the handoff; 0 of 1 lines from the agent's last edit are there now
- S10 The last known test run passed 2026-12-24 06:37 (exit code 0): `npm test`
  Changed since: unslug.js, unslug.test.js, slug.js changed after it ran, so this result may no longer be true; run it again

## What was asked, word for word
...

## Can't be checked: treat as claims, not facts

- S3 The agent's last stated next step:
  > Next I'll write unslug.test.js with a test that checks every dash becomes a space.
...
```

That is from a real trial, shortened. A Claude Code session was stopped halfway through a four-step task, and one file was broken afterwards. A fresh session got only this briefing, repaired the file and finished the task.

## Install

You need [Node.js](https://nodejs.org) 22.13 or later, and git if you want the git facts. There are no other dependencies.

```sh
npm install -g github:Veteran504/lastleft
```

Or run it without installing: `npx github:Veteran504/lastleft rescue`

## Use

**When a session has stopped**, in the project's folder:

```sh
lastleft rescue
```

This writes `.lastleft/HANDOFF.md` (to read) and `.lastleft/handoff.json` (to check). The folder is kept out of git through `.git/info/exclude`, so your `.gitignore` isn't touched.

**When you start again**, in any app:

```sh
lastleft resume
```

Paste the briefing into the new session, or tell the new agent: *"Run `lastleft resume` and carry on from there."*

**To have both done for you in Claude Code**, once per project:

```sh
lastleft setup            # or: lastleft setup --user, for all your projects
```

From then on, when you start Claude Code and the last session in that folder was cut off (by the usage limit, an error, a closed window), the new session gets the checked briefing by itself. You can simply type "carry on". The same happens after `lastleft save`, until that session goes on. If the last session simply ended, nothing happens. `lastleft setup --show` prints what it would add to your settings, and `--remove` takes it out again.

**While you still have usage**, you or the agent can add what no log can show:

```sh
lastleft save --goal "Move login to the new API" --dead-end "Cookies are blocked in the iframe" --next "Finish refreshToken()"
```

**To look at every statement:**

```sh
lastleft check            # nothing is run
lastleft check --rerun    # shows the recorded test command, then runs it again
```

`--rerun` runs only the tests, in their folder. Whatever else was on that command line (`git push`, a script that edits files) is left out. If it isn't certain that only tests would run, it says so and runs nothing.

| Command | Does |
|---|---|
| `rescue` | Makes a handoff from git and the latest saved session of this folder |
| `save` | The same for the session you are in, plus your notes |
| `check` | Marks each statement **confirmed**, **changed since** or **can't be checked**, with the evidence |
| `resume` | Checks, then prints a briefing of at most 9,000 characters (`--full` for all of it) |
| `setup` | Adds (or removes) the hook that does both when Claude Code starts |

`--session <id>` picks another session (`rescue` lists the last few), `--json` prints JSON, and `lastleft --help` lists the rest. `check` ends with exit code 0 when nothing changed, 1 when something did and 2 when it could not run.

## What a handoff holds

- **What you asked**, word for word.
- **What you decided** along the way: answers in the agent's question boxes, the question before a short "yes" or "the second one", a plan you agreed to.
- **What was done:** the files the session changed, the state of git, the last result of the tests, and the commands that failed and never succeeded later. A command that ran in the background gets its result from the app's later report.
- **What was open:** the end of the agent's last message, its to-do list, a question still waiting for you, and its own summary if the app had shortened ("compacted") a long session.
- **Your notes** from `lastleft save`.

When the next session is cut off too, `rescue` carries the task on: the first session's requests, decisions and notes stay in the new handoff, marked as such.

## What it checks

| Statement | Confirmed when |
|---|---|
| A file was edited | nothing changed it after the session stopped, and its content has the same fingerprint as at the handoff |
| No other file changed | git (or the folder) shows no other difference since |
| The tests passed or failed | no project file changed after that run |
| A command failed and never succeeded later | no project file changed after it |
| Branch, last commit, half-finished merge or rebase | git still says so, and it was already so when the session stopped |
| You asked for something, you answered a question of the agent, a command was run | the record in the session log is still there, unchanged |
| The next step, a plan, the agent's own summary, your notes | never: these are opinions, and are marked that way |

It doesn't guess. `npm test | tail` hides the exit code of the tests, so unless the output has a summary line the result is called unknown. The next step is a quote from the end of the agent's last message, not a summary.

## Supported apps

| App | Reads | Tried with |
|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` | real sessions on Windows |
| OpenCode 2.x | `opencode.db`, tables `session_v2`, `session_message`, `session_part` | real sessions on Windows |
| OpenCode 1.x | `opencode.db`, tables `session`, `message`, `part` | made-up data only |
| Anything else | git alone | |

Both formats are undocumented and can change. If one can't be read, you still get a handoff from git, and it says what is missing.

Tried for real on Windows:

- stop, rescue, break a file, resume, and finish in a fresh session: from Claude Code to Claude Code, from Claude Code to OpenCode, and from OpenCode to OpenCode, where the first session was killed in the middle of a step;
- with `setup`: a new Claude Code session (`claude -p`) was told only "Please carry on", and finished the work, the broken file included;
- a task cut off twice: the third session was told only "carry on", and still wrote the README in German, a wish from the first request, two sessions earlier.

The automated tests run on Windows, macOS and Linux with made-up sessions.

## Privacy

- No network, no AI, no telemetry.
- Session data is opened read-only. To see whether a session is still open elsewhere, `lastleft hook` also reads the small `~/.claude/sessions/<number>.json` files, never the key files beside them.
- `setup` changes one settings file and keeps a copy of the first version beside it (`.before-lastleft`), out of git, until you remove the hook.
- OpenCode's database also holds sign-in details, so `lastleft` may only read the six tables named above. On Node versions that support it, SQLite itself refuses all others.
- Likely passwords and keys are replaced by `[hidden]`. This works by pattern and does miss some, so read a handoff before you share it.
- The handoff contains your own words and command output. It stays in `.lastleft/`.

## Limits

- `setup` works for Claude Code only, and for the folder you start it in (or, with `--user`, everywhere). It looks back at most 7 days and stays silent while another window is at work in the project. When there is something to tell, starting a session takes a few seconds longer. The briefing is kept under 9,000 characters. Scripts that call `claude -p` in the same folder can get it too: set `LASTLEFT_QUIET=1` for those.
- Files that git ignores (`node_modules`, `.env`, build output) aren't watched, so a test result can be "confirmed" although one of those changed. Without git, `node_modules` and Python's cache folders aren't watched either.
- A changed file is only a reason to look again. Saving a file without changing it after a test run also counts, because the log can't tell the difference. The other way round, a file copied in with an old date after the tests isn't noticed.
- It lists up to 5 requests (always the first and the last), 4 rounds of answers, 60 files, 5 failed commands and 8 other commands, and says how many it left out. It looks for sessions that were started in the project's folder or below it; for one started elsewhere, use `--session`. Work done by subagents is seen through git, not through their logs.
- `--rerun` refuses when the tests are in a loop or a subshell, depend on a variable, or have a flag that rewrites snapshots. OpenCode doesn't record which shell it used, so on Windows its commands run in PowerShell unless they are clearly written for a Unix shell.
- Agreed plans were tried with made-up sessions only.
- If you rewound a Claude Code conversation, requests from the abandoned part can still be listed. Messages you have undone in OpenCode are left out, and the handoff says so.

## Similar tools

Several good projects are close to this one:

- [vhandoff](https://github.com/talenguyen/vhandoff) also checks a Claude Code or Codex session against git when you resume, also from hooks, and before each compaction. Choose it if you use Codex.
- [sukamenev/baton](https://github.com/sukamenev/baton) hands the whole session log to another agent, for eight agents and across computers. Choose it to keep the full history.
- [Kaseban/baton](https://github.com/Kaseban/baton) converts a session from one app's format to another's.
- [blader/baton](https://github.com/blader/baton) is a skill with which the agent writes a careful handoff itself, before it stops.
- [Saidran](https://github.com/vincentsch/saidran) and [handoff-verify](https://github.com/1solomonwakhungu/handoff-verify) check an agent's claims about its own work.
- [Loom](https://github.com/nickthelegend/loom) gives several agents one shared memory.

`lastleft` differs in keeping a small handoff file whose statements can each be checked again later, in tying test results to the files they ran on, and in reading OpenCode as well as Claude Code.

## Develop

```sh
git clone https://github.com/Veteran504/lastleft.git
cd lastleft
npm test
```

Readers for other apps are welcome: see `src/readers/index.js` for the functions one needs. Please never put real session content in a test.

MIT licence.
