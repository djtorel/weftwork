# The budget setting

<!-- story: e09s01, e09s02, e09s03, e09s04 -->

The engine has three stop rules and a handover reserve. You set them in a
plain YAML file, with the time limit of the Claude Code Stop hook's command
(The Stop hook's time limit, below).

| Key | What it limits | Answer when reached | Range | Built-in |
| --- | --- | --- | --- | --- |
| `max_failures` | Failed runs in a row of one command | `exhausted` (exit 5) | 1 to 1000 | 5 |
| `stall_after` | Failed runs in a row on the same tree, with the same reason and exit code | `stalled` (exit 4) | 2 to 1000 | 3 |
| `max_runs` | Runs of any command since the last `done` (the loop ceiling) | `exhausted` (exit 5) | 1 to 1000 | off |
| `reserve_runs` | Runs left under `max_runs` when the agent is told to write the handoff | `failed` (exit 1) with a `detail` | 0 to 1000 | 1 when `max_runs` is set |
| `stop_hook_timeout_seconds` | Seconds the Claude Code Stop hook lets the declared command run | `failed` (exit 2 on the hook), reason `timeout` | 60 to 86400 | 1800 |

The file keys are snake_case, as in every other setting. The engine's JSON
request and its `budget` answer name the same limits in camelCase:
`maxFailures`, `stallAfter` and `maxRuns`. Before 0.2.0 the file keys were
camelCase too; a file that still uses one is refused with an error that
names the new key.

## The files

| File | Where | Symlink |
| --- | --- | --- |
| Repository | `weftwork.yaml` at the repository root | Refused |
| User | `$XDG_CONFIG_HOME/weftwork/config.yaml`, or `$HOME/.config/weftwork/config.yaml` when `XDG_CONFIG_HOME` is unset, empty or not absolute | Followed |

Both files hold a top-level `budget` mapping:

```yaml
---
budget:
  max_failures: 3
  stall_after: 2
  max_runs: 40
  reserve_runs: 2
  stop_hook_timeout_seconds: 2400
```

The engine ignores other top-level keys here. The `review` key sets the
reviewers (`docs/REVIEW.md`), and `history` turns the local history on
(`docs/HISTORY.md`).

The engine reads both files on every run: from the engine CLI
(`node src/cli.ts`) and from the Claude Code Stop hook
(`node src/claude-hook-cli.ts`). Outside a git repository there is no
repository file, and the engine runs no command there either: it cannot
fingerprint the tree, so it answers `no-tree` (not done).

## Which value wins

1. The built-in value.
2. The user file overrides it.
3. The repository file overrides the user file, key by key.
4. A request value (the JSON `maxFailures`, `stallAfter` or `maxRuns` on
   the engine CLI) is used only when it is lower. An agent that writes
   the request cannot raise your limit. The loop ceiling has no built-in
   value, so when no file sets `max_runs`, any request `maxRuns` is lower
   and turns the loop ceiling on. A request can never turn it off.
5. The reserve is not a request key. Only the files set it, with
   `reserve_runs`, so the agent cannot turn the handover warning off
   through the request. A `reserveRuns` in the request JSON is ignored. A
   lower request `maxRuns` moves the reserve window with the ceiling; that
   only lets the agent stop sooner.

## A file that cannot be used

The engine does not run and logs nothing. It does not fall back to the
built-in values. The error names the file and, where there is one, the
key. The engine CLI exits 2. The hook lets the stop go ahead as not done
(`blocked`), with the error in its message to you. It does not block:
the agent cannot fix a setting file, because the guard protects both
files, so a block would only repeat at every stop. Claude Code's own cap
on repeated blocks resets each time the agent calls a tool, so it does
not end that loop. Not done is never done: the gate makes no false claim.

The engine refuses a file that:

- cannot be read, is not a regular file, or is larger than 64 KiB
  (65536 bytes)
- is not valid UTF-8, or not valid YAML (duplicate keys and more than one
  document count); the error is the first line of the YAML error, with its
  line and column where the YAML parser gives one (an unresolved alias has
  none), cut to 200 characters
- declares a YAML version other than 1.2 (`%YAML 1.0`, `1.1`, `2.0`), more
  than one `%YAML` line, or a directive other than `%YAML` and `%TAG`
- uses a tag the YAML parser cannot resolve (`!custom`, `!!seq` on a
  mapping, `!foo 2`, and a tag made with a `%TAG` handle too)
- has a top level that is not a plain mapping
- has a `budget` that is not a plain mapping (an empty `budget:`, a
  `!!set` and an `!!omap` too)
- has a key under `budget` other than `max_failures`, `stall_after`,
  `max_runs`, `reserve_runs` and `stop_hook_timeout_seconds` (a long key is
  cut to 200 characters in the error); a camelCase key from before 0.2.0, such as `maxRuns`, is refused
  with `budget.maxRuns was renamed to budget.max_runs; rename the key`
- has a value out of its range, or a value that is not an integer
  (an untagged `"2"` and `2.5` are refused; a plain YAML 1.2 number that is whole,
  such as `2.0` or `0x2`, counts as that number)

An empty file, or one with only comments, sets nothing.

## The loop ceiling

`max_failures` counts the failures of one exact command, so an agent that
changes the command, or passes another one, starts again from zero.
`max_runs` counts every run of any command since the last `done` run of any
command, or since the start of the ledger when there is none. Each `done`
opens a new loop.

- Before a run: when the count is `max_runs` or more, the engine answers
  `exhausted` (exit 5) and does not run the command, even one that would
  pass. The failure ceiling is checked first.
- After a run: when the run is not `done` and not `killed`, and the count
  is `max_runs` or more, the answer is `exhausted`. A run that passes is
  `done`, unless its ledger line cannot be written (see A loop that
  cannot be counted).
- The detail names the ceiling: `3 runs since the last done, the loop
  ceiling is 3`. The state line has the loop ceiling as its threshold. Its
  `runs` and `failStreak` fields count the one command of that call, not
  the loop; only the detail gives the loop count.
- A `blocked` answer and a refused call add no run. An `overridden` run
  is one run, as the failed run it is.

It is off by default. Turn it on with `max_runs` in a file.

### How the loop ceiling is reset

At the ceiling the engine refuses every call before it runs, even a command
that would pass, so no new `done` can open a new loop. The answer stays
`exhausted` until you change something:

- raise or remove `max_runs` in the setting file, or
- move the ledger aside, for example
  `mv .git/weftwork/ledger.jsonl .git/weftwork/ledger.old.jsonl`. The
  engine then starts a new, empty ledger.

The agent can also do the second one, since it can delete the ledger (T3,
under Limits of this setting).

### A loop that cannot be counted

The ledger is `.git/weftwork/ledger.jsonl`. A missing ledger is an empty
one. The count reads the last 1 MiB of the ledger. With `max_runs` set,
the engine answers `exhausted` when it cannot count the loop:

| Case | When it is checked | Detail starts with |
| --- | --- | --- |
| The ledger exists but cannot be read (a directory, no read permission, a FIFO) | Before the run (the command does not run) and after it | `the ledger cannot be read` |
| The run's ledger line cannot be written (a read-only ledger, a full disk) | After the run | `the run could not be written to the ledger` |
| The 1 MiB tail was cut and holds no `done` (very long commands, junk lines), and the runs in it are fewer than `max_runs` | Before the run (the command does not run) and after it | `the ledger tail was cut with no done in it` |

After a run, these cases apply only to a run that is not `done` and not
`killed`. A `killed` run answers `killed`.

Without `max_runs`, these cases change nothing: the stop rules are off for
a call whose ledger cannot be read, and the engine writes a note to
stderr. This is residual F5 in `docs/security/REVIEW.md`. Set `max_runs`
to close it.

`done` is never read from the ledger. It comes only from running the
command. A run that passes but whose ledger line cannot be written is not
done: its reason is `no-ledger`. Without `max_runs` it answers `failed`
(exit 1). With `max_runs` set it answers `exhausted` (exit 5), on purpose:
every later pass would also be `no-ledger`, so `failed` would make the
Claude Code hook block the stop again and again, and the loop would never
end.

Outside a git repository there is no ledger and no count. The engine runs
no command there: it answers `no-tree` (not done).

## The handover reserve

At the loop ceiling the answer is `exhausted`, and the Claude Code hook lets
the stop go ahead. The agent then has no turn left to write a handoff. The
reserve warns it first.

With `max_runs` set, after a run that answers `failed`, the engine counts the
runs since the last `done` (this run included) and the runs left before the
ceiling. When the runs left are more than 0 and no more than the reserve, the
answer has a `detail`:

```text
3 runs since the last done, 1 left before the loop ceiling of 4: write the handoff now with node "/path/to/weftwork/src/handoff-cli.ts" (JSON on stdin: next_skill, branch, note)
```

The path is the absolute path of `src/handoff-cli.ts` in the weftwork
checkout (`dist/handoff-cli.js` in the npm package), in double quotes, so it pastes from any directory and from a
checkout path with spaces. A checkout path with `$`, a backtick or `!` does
not paste as is, since the shell expands those inside double quotes. The
handoff CLI reads one JSON object on stdin with `next_skill`, `branch` and
`note` (docs/STATE.md). It writes the state file of the worktree it runs in,
`<git dir>/weftwork/state.yaml`, and creates the file when it is missing. The Claude Code
hook adds the detail as the last line of the reason with which it blocks the
stop. The exit code stays 1 on the engine CLI and 2 on the hook. The answer
is `failed`, not a new state, and it writes no state line.

- The reserve is `reserve_runs`, or 1 when no file sets it. The engine uses
  at most `max_runs - 1`, so `max_runs: 1` has no reserve, and a large
  `reserve_runs` warns from the first run of the loop. No mix of files is an
  error.
- `reserve_runs: 0` turns the warning off.
- Without `max_runs` there is no reserve, and no answer changes.
- Only a `failed` answer carries the warning. A run in the window that
  answers `killed`, or a failed run that takes the owner's override record
  (`overridden`), still counts and uses up that run's warning. With the
  default reserve of 1 the agent then gets no warning; set `reserve_runs: 2`
  or more for a second chance.
- The reserve applies only to the loop ceiling. The failure ceiling
  (`max_failures`) and the stall rule still end the loop with no warning.
- At the ceiling the answer is `exhausted`, as before. The engine does not
  check that the agent wrote the handoff.

## The Stop gate

<!-- story: stop-gate -->

The top-level `stop_gate` key says what the Claude Code Stop hook runs
when an agent stops. It is read from the same two files, and the
repository file wins over the user file.

| Value | At each stop |
| --- | --- |
| `off` (the default) | Nothing. The stop goes ahead without a message. |
| `full` | The command in the hook entry, usually the whole Preflight. |
| `fast: '<command>'` | That command, through the same done gate, in place of the entry's. |

```yaml
---
stop_gate:
  fast: 'scripts/preflight.sh --fast'
```

Before 0.9.0 the hook always ran the entry's command, at every stop of
every agent: a read-only reviewer, an orchestrator that only sent
messages, and an author who had just run the same check. On a large
project with many agents that ran the full suite many times per pull
request and overloaded the machine. The full check still runs before the
pull request, where it counts: the `all-ready` skill runs Preflight
through the engine, and the PR proof (`docs/PR-PROOF.md`) says draft
unless that pass is on the exact tree.

To keep the old behaviour, set `stop_gate: full`. To turn it on for every
project, set it in the user file. The guard keeps both files out of the
agent's reach, so an agent cannot change what checks it. A value that is
not one of the three is an unusable file, as above: the hook runs nothing
and lets the stop go ahead as not done, with the error. An off gate still
writes the call record, so the live check (`docs/GUARD.md`) still sees the
hook run.

## The run queue

<!-- story: run-queue -->

At most `parallel_runs` gate runs go at once on one machine, across every
project, worktree and agent: runs of the engine CLI and of the Stop hook.
A run that finds every slot taken says `waiting for a run slot` on stderr
and waits. When its turn comes it first looks for a pass of the same
command on the same tree (§ A reused pass), which another run may have got
while it waited, and runs nothing if it finds one.

| Value | Runs at once |
| --- | --- |
| Unset | 2 |
| An integer from 1 to 64 | That many |
| `off` | No limit |

```yaml
---
parallel_runs: 1
```

`parallel_runs` is a top-level key of the same two files; the repository
file wins over the user file. One limit holds for the whole machine: the
lowest of the run's own and those of the runs that hold a slot, so a
project set to 1 is not joined by a project that uses the default 2. A
waiting run reads the ledger again when its turn comes, so a ceiling that
another run reached meanwhile stops it before it runs. A cache folder that
cannot be used does not stop the run: it goes ahead without a slot, with a
note. In 863 recorded tasks up to 5 gate runs ran
at once on one machine, and on a large project parallel full suites pushed
the load average past 100, which made timing tests flaky and caused more
runs. The wait does not count in the run's time in the ledger; on the Stop
hook it counts against the hook's own deadline.

The slots are files under `$XDG_CACHE_HOME/weftwork/run-slots`
(`~/.cache/weftwork/run-slots` when it is unset), each published whole
with its owner record. A slot whose holder no
longer runs, or is more than a day old, is taken over, so a killed run does
not block the queue. A run inside a run takes no slot: the engine gives the
command `WEFTWORK_QUEUE=held`, so a Preflight that runs the engine again
does not wait for its own slot. `WEFTWORK_QUEUE=off` turns the queue off
for one command; this repository's `npm test` sets it, since its tests run
the engine many times. A short admission lock is held while a run looks at
the slots and takes one; a run that stalls for more than 10 s there loses
the lock and gives its slot back, and a stale slot is removed only while it
is still the one judged stale. The queue is for load, not a security
boundary: anyone who can write the cache folder can change it.

## A tree that changes during a run

<!-- story: tree-watch -->

A run whose working tree changes is not done (`tree-changed`): the gate
compares the tree before and after the command. Before 0.9.0 the command
still ran to its end first. In 863 recorded tasks, 28% of one project's
logged runs (4.4 h, about 267 s each) passed and were then thrown away
because the agent kept editing while they ran.

Now the engine looks at the tree every 10 s while the command runs, with
`git status` (tracked changes and untracked, not ignored, files) and each
listed file's size and change time. When the tree differs from the start
on two looks in a row, it stops the command and answers `tree-changed` at
once. A change to an ignored file (build output, `node_modules`) does not
stop it, and neither does a change seen on one look only.
Before it stops the command, the engine checks the full content
fingerprint: a touch, a staged file or bytes put back change the look but
not the content, so the run goes on. The look hashes no file itself
(`git status` may still read some tracked files to check them), so it stays
cheap on a large tree; the full fingerprint still decides the verdict. Each
`git status` has a 5 s limit; if git cannot answer, the run goes on
unwatched.

## The Stop hook's time limit

The Claude Code Stop hook runs the declared command for at most
`stop_hook_timeout_seconds`, 1800 s (30 minutes) when no file sets it.
Before 0.7.0 the limit was a fixed 600 s, which a long check such as
`make lint && make test` on a shared machine could not meet: the hook then
answered `not done (failed, timeout)` at every stop and never recorded a
pass to reuse. To change it, the owner sets the key in `weftwork.yaml` (or
in the user file) and writes the new timeout into the hook entry:

```bash
weftwork update --yes      # or: weftwork claude-install -- '<declared command>'
```

How it fits the host's timeout:

- Claude Code cancels a hook that runs past the entry's `timeout` and lets
  the stop go ahead with no decision (hooks docs, read 2026-11-26). The
  install therefore writes `timeout` as the limit plus 60 s (1860 for the
  default), as it wrote 660 for the old 600 s. The docs set no upper bound
  on a command hook's `timeout`; the 86400 s cap here only keeps the value
  sane.
- The hook stops waiting by itself 15 s before the host's timeout, so a hang
  it cannot abort still ends in its own block.
- An entry whose `timeout` is too short for the setting, such as the 660 an
  older weftwork wrote, still blocks: the hook reads its entries from
  `.claude/settings.json`, `.claude/settings.local.json` and the user
  settings, takes the lowest timeout, and lowers the limit to fit it (660
  gives 600 s, as before). When it finds no entry for its command (a hand
  edit, or a managed or plugin hook), it reads the timeout as 660 and keeps
  600 s. The timeout message names the file and the repair.
  `weftwork claude-install` writes the full entry and `weftwork update`
  raises only the timeout of each weftwork Stop entry that is too short;
  both edit only `.claude/settings.json`, so a short copy in another file is
  raised by hand. `weftwork claude-live` warns about each short entry, with
  the repair.
- The agent cannot raise its own limit. The hook takes no request from it,
  and the guard protects both setting files and `.claude/settings.json`
  (`docs/GUARD.md`). A `timeoutMs` in a request to the engine CLI is the
  CLI's own limit and does not change the hook's.
- A command that runs past the limit is killed with its process group, and
  the hook blocks: `The command ran past the 1800 s limit.
  budget.stop_hook_timeout_seconds in weftwork.yaml sets it`. The setting
  changes how long the command may run, not what counts as done: the done
  gate and the reused pass are as before.

## The budget report

Every engine answer, done or not, has a `budget` object. It is on even when
no stop rule is on, since an agent that cannot see the count guesses the
budget it has left too high (R15). It is a report: it never changes a
verdict.

```json
{"state":"failed", "...": "...", "budget":{"runs":2,"maxRuns":null,"failures":2,"maxFailures":5}}
```

| Field | What it counts |
| --- | --- |
| `runs` | Runs of any command since the last `done`: the count of the loop ceiling. A `done` answer opens a new loop, so it shows 0. |
| `maxRuns` | The loop ceiling in force, or `null` when it is off. |
| `failures` | Failed runs in a row of this command: the count of the failure ceiling. |
| `maxFailures` | The failure ceiling in force. |

The counts come from the same ledger read that decided the answer: before
the run for a refused call (`exhausted` before the run, `blocked`), so it
adds no run, and after the run otherwise. They count the lines in the 1 MiB
tail the engine reads, so a cut tail can show fewer. `runs` and `failures`
are `null` when the ledger cannot be read, and outside a git repository,
where there is no ledger. They are never 0 for a count that was not made.

### Tokens in Claude Code

The Claude Code hook adds the session's token use: input, output, cache
read and cache write, summed from the transcript file that the host names
in `transcript_path` of the Stop input. Each assistant message counts once,
since the host writes one message streamed in parts as several lines with
the same id. There are no dollars: a price table per model goes stale.
The PR proof shows the same counts when it is given the transcript path
(`docs/PR-PROOF.md`, Tokens).

The hook shows one line:

```text
budget: 2 runs in this loop (no ceiling), 2 failed in a row (ceiling 5), tokens 7 input, 222 output, 74918 cache read, 22705 cache write
```

| Answer | Where the line goes |
| --- | --- |
| `failed` (the stop is blocked) | The second line of the reason on stderr, which the agent reads. A handover detail stays the last line. |
| `done` | The `systemMessage` on stdout: `weftwork: done. budget: ...`, or `weftwork: done, reused the pass of <time> on this tree. budget: ...` for a reused pass |
| Any other state | The second line of the `systemMessage` warning. |

The `systemMessage` is shown to the user, not to the agent (Claude Code hooks
docs, JSON output, read 2026-11-15). After an allowed stop the agent has no
turn left, so the user is the reader.

The tokens are `not counted`, with the reason, when the Stop input has no
`transcript_path`, the path is not absolute, there is no file there, or the
file is not a regular file (a symlink is not followed), is larger than
64 MiB (67108864 bytes) or is not valid UTF-8. The answer is the same
either way. Lines that are not JSON, such as a last line the host has not
finished writing, are skipped. That last line can end inside a multi-byte
character; the file is then still read, and only that line is skipped. The host writes the transcript while the
session runs, so the last turn can be missing from the count.

### A reused pass

When the tree has not changed since the last pass of a command, neither
the Stop hook nor the engine CLI (`weftwork engine`) runs it again. The
answer is `done` with `reused the pass of <time> on this tree`. So the
`all-ready` steps that each run Preflight (before the review, in the
review, before the pull request) run it once while nothing changes in between.
Before 0.9.0 the engine CLI ran the command every time: in 863 recorded
tasks, 18.5% of all gate time (28 h) was a second pass on a tree that had
already passed. To run the command anyway, add `"fresh": true` to the
request. All of these must be true:

- The last run of the exact command string in the ledger is `done`.
- No stop state other than `done` follows that run (the PR proof's rule,
  `docs/PR-PROOF.md`).
- The run saw the tree as it is now: the fingerprint of the tracked and
  the untracked, not ignored, files is the same.
- The pass ran in the same canonical project directory and the same
  security-relevant environment (`PATH`, linker, runtime, toolchain and
  `HOME` variables). Both the Stop hook and the engine CLI write `hookKey`,
  a SHA-256 of the directory and that deterministic environment subset, so
  volatile shell/session variables (`SHLVL`, `OLDPWD`, `CLAUDE_*`, `T3_*`,
  etc.) do not force redundant runs and the Stop hook reuses an identical-tree
  pass that `weftwork engine` just ran. A call with a tampered `PATH`,
  runtime override or different directory has another key, so its pass is
  not reused.

Any doubt runs the command as before: no ledger, a ledger or a tree that
cannot be read, a changed file, another command, a later failure, or a
change to any security-relevant environment variable. The
stop rules still answer first: a ceiling that is reached answers
`exhausted`, not the reused pass.

A reused pass is not a run. It writes no line, so `runs` and `failures`
stay as the ledger has them, and the budget line counts from the ledger as
read before the check.

The fingerprint does not cover ignored files (such as `node_modules` or
build output), the git `HEAD`, or anything outside the tree. A change there
alone does not run the command again.

## Limits of this setting

- The guard blocks the agent's edits to `weftwork.yaml` and to the user
  file (`docs/GUARD.md`), so it cannot set `reserve_runs: 0` or raise
  `max_runs` there. Where the guard does not run (another host, or hooks
  turned off), it can.
- The agent can edit or delete the ledger. A forged `done` line, or a
  deleted ledger, opens a new loop, as erasing failures resets the
  failure ceiling (T3, e10). A forged pass line with the current
  fingerprint and `hookKey`, or a hook call with the host's exact
  environment rebuilt on purpose, also lets the Stop hook allow a stop
  without a run (A reused pass), so the stop is as strong as the guard that protects
  the ledger (`docs/GUARD.md`), as the PR proof is.
- Any `done` opens a new loop, whatever its command. On the engine CLI the
  agent writes the request, so it can send a command that passes, such as
  `true`, between failures and start the count again. This is the same
  limit as T1: on the CLI the agent picks the command, so the engine cannot
  judge whether it is a good check. Through the Claude Code hook you fix
  the command, so the agent cannot do this.
- Calls that run at the same time are checked at the same time. On the
  engine CLI, several calls made together just under the ceiling can all
  run before any of them is counted; each then answers `exhausted`. The
  Claude Code hook runs one call at a time, so it is not affected. On the
  CLI the agent picks the command anyway (T1).
- There is no `timeoutMs` key. The engine CLI's limit is the request's
  `timeoutMs`; the Stop hook's is `stop_hook_timeout_seconds` (The Stop
  hook's time limit). A file can only lower the limit of a hook entry
  whose `timeout` is shorter, never make the host wait longer than the
  entry says.
