# When the agent asks

<!-- story: e11s04 -->

An unattended run asks the owner only on a fixed list of triggers. Every
other question the agent answers itself, logs, and lists in the pull
request. A question that is asked too often stops the run for nothing; a
question that is not asked can do harm that a review cannot undo.

## The triggers

| Trigger | Held by |
| --- | --- |
| A file write outside the worktree | The guard (PreToolUse), for Edit, Write, MultiEdit and NotebookEdit |
| A push to `main`, `master` or the remote's default branch | The guard (PreToolUse), for Bash `git push` |
| An irreversible or destructive action (delete data, rewrite shared history, deploy, publish) | The `all-ready` and `all-in` skills |
| A security-sensitive change (auth, secrets, permissions, the guard itself) | The `all-ready` and `all-in` skills |
| Any other effect outside the worktree (another repository, a service, a message); the task's own frames in a design canvas the session is connected to are not one (`docs/DESIGN-LOOP.md`) | The `all-ready` and `all-in` skills |
| A task or plan too broken or ambiguous to follow | The `all-ready` and `all-in` skills |
| The task the owner named is blocked: it waits on an owner step (an approval, an answer, a setting) or on work that is not done | The `all-ready` and `all-in` skills |
| Under `all-in`, a decision that the project reserves for its owner (its `AGENTS.md` or docs say so) | The `all-in` skill |
| Spend past the budget (the engine answers exhausted) | The engine (`docs/BUDGET.md`) |
| A change the agent cannot prove, or a check it cannot make pass | The `all-ready` and `all-in` skills |

On a trigger the run ends blocked: the agent writes the handoff
(`node src/handoff-cli.ts`), runs the engine with `"blocked":"<why>"`,
opens a draft pull request with the proof and the handoff note, and then
asks the owner with the question tool. Under `all-in`, merging the task's own
pull request, or turning on GitHub auto-merge for it, is not a trigger while
its merge gate holds; a gate that cannot pass is one, and the pull request
stays open and unmerged, with auto-merge off. "All in" does not answer the
other triggers: a security-sensitive change, a release or a publish, deleting
data and a reserved decision still wait for the owner. For these the pull
request is finished as usual, ready and not a draft, and only the merge waits.
The act itself (a publish, a deletion) stays a trigger at any time.

A blocked task is never swapped for another one. When the task the owner
named waits on the owner or on unfinished work, the agent does what does not
wait, then asks: what blocks it, the exact steps that unblock it, and the
options to go on, to take the next task that is not blocked (when there is
one), or to stop. When it changed no files, it writes no handoff, makes no
branch and no pull request, and asks without a pull request link.

## A second opinion before the owner

A task, or a part of one, that needs judgement or taste is never skipped,
deferred or reordered for that reason. The agent does as much of it as it
can, and settles a judgement call with a second opinion first: a reviewer
from another model family, read-only, or a subagent, and for a visual
choice the design loop (`docs/DESIGN-LOOP.md`). It logs the answer it takes
as a decision. It asks the owner only on a trigger above, or when the second
opinion could not settle a question whose answer changes the result, and
then only after the rest of the task is done.

## The guard's two triggers

The guard (`docs/GUARD.md`) runs them when the hook's project folder is in
a git worktree. Outside a repository they are off.

- **A write outside the worktree.** The path is resolved as for the
  protected files (against the tool's cwd and through symlinks) and must
  be inside the worktree root (`git rev-parse --show-toplevel`). Two places
  outside it stay writable: the temp folder (`$TMPDIR` and Node's
  `os.tmpdir()`, where the session scratchpad is), and the clone's backlog
  `<git common dir>/weftwork/BACKLOG.md`. A write under `~/.claude/` (for
  example memory) is outside the worktree and is blocked. The owner can open
  more folders (Extra writable folders, below).
- **A push to main.** The protected branches are `main`, `master`, and
  the default branch of each remote as the clone last saw it: the branch
  that `refs/remotes/<remote>/HEAD` points to (read with
  `git for-each-ref`, no network). When git cannot list the branches, every
  `git push` is blocked. The command is split at `;`, `&&`, `||`, `|`, `&`
  and newlines, and quotes are dropped. A part that starts with `git` (after
  `VAR=value` words and git's own options such as `-C`) and runs `push` is
  blocked when a refspec updates a protected branch (`main`, `HEAD:main`,
  `+x:refs/heads/main`, `--delete main`, the matching refspec `:` or a
  wildcard), when it has `--all` or `--mirror`, or when it has no refspec,
  or pushes `HEAD`, from a protected branch.
- **A checkout before the push.** A `git checkout` or `git switch` earlier
  in the same command changes the branch for the parts after it, as real
  git does (checked with git 2.56). `git switch -- main` switches to main:
  for switch, `--` only ends the options. `git checkout main --` switches
  too, but `git checkout -- main` and `git checkout main -- <path>` restore
  files and keep the branch. A move to a protected branch always counts. A
  move off one counts only when the guard is sure of it, and otherwise the
  branch stays, so the push stays blocked:
  - every separator in the command is `&&` and every part is a plain
    `git` call: no other command (`cd`, `export`, `npm test`), no
    `VAR=value` before it (`GIT_DIR=`), and no `-C`, `--git-dir` or
    `--work-tree`. Then the push runs only after the switch ran and
    passed, in the same repository;
  - and the switch is to a new branch (`-b`, `-c`), or names one existing
    branch: a local branch, or a remote-tracking branch on one remote only
    (git makes a local branch of it, unless `--no-guess`);
  - and, for `git checkout`, that name is not a path in the Bash cwd (git
    may restore the file), and the cwd is in the worktree;
  - and it has no other option than `-q`, `-f`, `-m`, `--discard-changes`,
    `--guess`, `--no-guess` and `--progress` (`-p` or `--detach` is a
    doubt).

  So `git checkout feat/x && git push` from main is allowed when `feat/x`
  is a branch and not a file; `git checkout feat/x; git push` is blocked.

A block exits 2 with the reason, as every guard block does, and adds a
guard line to the ledger; the target of a push block is `git push`.

What they do not see: a Bash command that writes outside the worktree
(`cp`, `>`, `tee`) is not checked; a push from a script, an alias, a
variable or `sh -c` is not seen; a remote's default branch is protected only
when the clone has its `refs/remotes/<remote>/HEAD` (`git remote set-head
<remote> --auto` sets it); a branch whose upstream is main is pushed to
main by `git push` with `push.default=upstream`, which the guard does not
read. The skill text holds these, and GitHub branch protection on
`main` is the wall behind them.

### Extra writable folders

The owner opens folders outside the worktree, such as a project's scratch
folder, with `guard.writable` in the user file,
`$XDG_CONFIG_HOME/weftwork/config.yaml` or `~/.config/weftwork/config.yaml`:

```yaml
---
guard:
  writable:
    - '~/.cache/my-app'
```

The list is empty by default, and then nothing changes. It holds for every
project of the user. The rules:

- Only the user file may set it. A branch can change `weftwork.yaml`, so
  `guard.writable` there is an error.
- An entry is an absolute path or `~/<path>`, with no `..`; the list holds 1
  to 100. Symlinks are resolved, in the entry and in the path a tool writes,
  so a link in the folder that points out of it opens nothing, also when its
  target does not exist yet. The same holds for a link in the worktree.
- An entry is refused when it is the home folder or a parent of it, or a path
  the guard protects (`docs/GUARD.md`).
- Every protected path in the folder stays blocked: git internals, host
  hooks, credential files, the owner's `guard.protected`, and any
  `weftwork.yaml`, `weftwork/config.yaml`, `.claude/settings.json` or
  `.claude/settings.local.json`.
- A wrong or refused entry blocks every call the guard watches, and the
  reason names it, until the owner fixes it.

A weftwork older than the release that added the key reads it as an unknown
key and blocks every call. Update weftwork in every project first, then add
the key. When the entry itself is a symlink, the folder it points to is open,
and a Bash command can replace a folder with a symlink: the guard does not
check Bash writes outside the worktree at all.

## The decision log

Every choice the agent makes without the owner is one line in
`<git dir>/weftwork/decisions.jsonl`, with the branch it was made on:

```bash
echo '{"question":"Split engine.ts?","choice":"Yes, into two files","reason":"It passed 300 lines."}' \
  | node src/decision-cli.ts
node src/decision-cli.ts list
```

`list` prints the current branch's decisions, oldest first, one line each,
for the Decisions section of the pull request, or `None`:

```text
- Split engine.ts? Choice: Yes, into two files. Reason: It passed 300 lines.
```

Each field is required and at most 500 characters. `list` reads the
last 1 MiB of the log; when the log is longer it says older decisions
were left out. On a detached HEAD the
CLI refuses: a decision belongs to a branch. Exit 0 done, 2 when it cannot
run, with the reason on stderr. The file is in the engine's folder, so the
guard blocks a tool call that writes it, and the CLI writes it from its own
process. A question whose text names a protected path is blocked by the
guard's Bash text match; write the JSON to a file in the temp folder and
pass it with `< file`.
