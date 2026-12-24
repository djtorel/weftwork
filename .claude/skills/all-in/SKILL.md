---
name: all-in
description: Trigger this if the user says 'all in', even as a closing "All in." after the task. Takes the task to a pull request and gets it merged when the merge gate passes, asking first only about what the owner keeps (security, releases, deleting data, reserved decisions). Saying it is the owner's go-ahead to merge this one pull request.
---

# All In

The user is not watching this thread. Take the task all the way: to a pull
request that is ready, then merged. Your updates go unread until you stop, so
do not end your turn while work or checks are pending.

Do every step of the `all-ready` skill (`.claude/skills/all-ready/SKILL.md`),
with its grant, its Ready list, its rule on when to update the branch and its
asking rules. The steps below take the place of its steps 8 to 10. Read it
first.

The user also grants you permission to merge this task's pull request once,
when the merge gate below holds, or to turn on GitHub auto-merge for this one
pull request so that GitHub merges it. This is the owner's go-ahead that the
rules ask for before a merge. It does not cover `--admin`, a merge that skips
a required check, pushing to `main`, changing a repository setting, a deploy,
a publish, deleting data, or anything outside this repository.

## Ask before the merge

"All in" does not answer these. When one applies, finish the PR as
`all-ready` does, ready and not a draft, with auto-merge off. Only the merge
waits: ask (below), and merge on a yes. The change:

- is security-sensitive: auth, secrets, permissions, the guard;
- is a release or a publish, a Release PR included;
- deletes data;
- makes a decision that the project reserves for its owner, as its
  `AGENTS.md` or docs say (for example a language's design decisions).

## Merge gate

Merge only when all of these hold on the PR's latest commit:

- Every item on the `all-ready` Ready list holds.
- Nothing under Ask before the merge applies, or the owner said yes to it.
- No must-fix is still disputed. A dispute is for the owner to settle: stop
  and ask (below).
- The PR's base is the default branch (`gh pr view <number> --json
  baseRefName`, `gh repo view --json defaultBranchRef`). A stacked PR would
  merge into its parent branch: leave it open until its base is the default
  branch.
- No human review requests changes, and no review bot is still running.
- The head commit is the one your proof ran on: `gh pr view <number> --json
  headRefOid` matches `git rev-parse HEAD`, and the tree is clean.
- Every required check is green, no check is still running, and `gh pr view
  <number> --json mergeStateStatus` says `CLEAN`. With auto-merge, GitHub
  waits for CI instead of you, and only for the required checks.
- The project's CI ran on this commit and passed: its job is listed in
  `gh pr checks <number>`. An empty list means that CI has not started, not
  that it is green. Only a project with no CI at all goes without; say so in
  the report.

## Steps

After `all-ready`'s step 7:

1. **Choose who merges.** GitHub does (step 2) when all of these hold. In any
   other case, or in doubt, you do (step 3).
   - The repository allows it: `gh api "repos/{owner}/{repo}" --jq
     .allow_auto_merge` says `true`.
   - The project's CI is a required check: `gh pr checks <number> --required`
     lists the job that runs its tests. Just after a push the list can be
     empty: look again once the checks have started. With no required check,
     `--auto` merges at once, before CI has finished.
   - Only you push to the branch: no other person, and no bot that commits
     fixes to it. GitHub would merge their commit without your proof.
   - `mergeStateStatus` is `BLOCKED`, so there is something to wait for. On
     `CLEAN` and `UNSTABLE`, `gh` merges at once, even with `--auto`.
2. **Let GitHub merge.** When the whole gate holds except for CI, with the
   proof, the review and the PR text finished, check once more that `main`
   has not changed the same code. What lands on `main` after that is a risk
   the owner accepted. Then turn it on:
   `gh pr merge <number> --auto --squash --match-head-commit "$(git rev-parse HEAD)"`.
   Look every 15 seconds until the state is `MERGED` or `CLOSED`:
   `gh pr view <number> --json state,headRefOid,mergeStateStatus,autoMergeRequest,latestReviews,statusCheckRollup`.
   - GitHub checks the pinned commit only when you turn auto-merge on, and
     leaves it on when you push. So before every push, turn it off,
     `gh pr merge <number> --disable-auto`, and check that the PR is still
     `OPEN` with `autoMergeRequest` null. Turn it on again, from step 1, only
     when the new commit has its proof, its review and its PR text.
   - A failed required check, a requested change, or a `DIRTY` or `BEHIND`
     branch is yours to fix: turn auto-merge off, fix it, prove it, push, and
     go back to step 1.
   - A head commit that is not yours: turn auto-merge off at once, read the
     commit, prove it, and use step 3.
   - Open with `autoMergeRequest` null, and you did not turn it off: when a
     person did (the PR's timeline says who), stop and ask. When GitHub did,
     go back to step 1.
   - `CLOSED` and not merged: stop, and report who closed it.
   - Still open with every required check green: read why (a missing
     approval, an open review thread). What you cannot fix is a gate that
     cannot pass (below).
   - A failed check that is not required does not stop GitHub: say so in the
     report, and add a follow-up to the backlog.
3. **Or merge it yourself.** Wait for CI as in `all-ready`'s step 8. Check
   each line of the gate and keep the output. Then squash-merge exactly the
   commit you proved:
   `gh pr merge <number> --squash --match-head-commit "$(git rev-parse HEAD)"`.
4. **Check that it merged.** `gh pr view <number> --json
   state,mergeCommit,headRefOid`: the state is `MERGED` and the head is the
   commit you proved; if it is not, say so first in the report. Do
   `all-ready`'s step 9 (the backlog), and run `node src/gc-cli.ts` to sweep
   stale design records, UI screenshots, temp folders and configured scratch
   dirs (`docs/GC.md`).
5. **Report** in your final message: the PR link, the merge commit or why it
   is not merged, your proof, the review outcome, each decision you made
   alone, and what remains unverified.

## Asking the user

Ask on every trigger in `all-ready`, except a merge of this PR when the gate
holds, and on each line of Ask before the merge. For those lines the PR stays
ready, in place of the blocked run and the draft that `all-ready` ends a
trigger with. A gate that cannot pass is a
trigger: turn auto-merge off, leave the PR open and unmerged, say which line
fails, and ask with the question tool. An open PR with auto-merge off is one
that waits for the owner, so never stop with it on. A timeout, an error or no
reply from a check, a reviewer or GitHub is not a pass.
