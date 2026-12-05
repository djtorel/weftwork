# Self-cleaning garbage collection (`weftwork gc`)

weftwork keeps untracked screenshots, design records and temp folders so agents
can prove and review UI changes without committing binaries. Left unchecked,
those folders and merged git worktrees grow into gigabytes. `weftwork gc`
cleans them automatically using Node's `fs.rm` (never shell `rm -rf`).

```bash
weftwork gc                       # clean stale design, UI, temp and scratch
weftwork gc --dry-run             # preview without deleting anything
weftwork gc --worktrees           # also preview clean merged linked worktrees
weftwork gc --worktrees --apply   # remove clean merged linked worktrees
weftwork gc --worktrees --caches-only --apply  # clean target/, .svelte-kit, node_modules/.cache only
```

## What it cleans

| Target | Rule | Safety invariant |
| --- | --- | --- |
| `<common git dir>/weftwork/design/<branch>` | Prunes branches merged into the default branch or deleted locally, then branches older than `gc.design_keep_days` (14), then oldest branches past `gc.design_max_mb` (200 MB) | Never deletes `LESSONS.md`, never prunes the current branch, and always rebuilds `README.md` |
| `<git dir>/weftwork/ui/{before,after}` | Cleans phases whose branch is deleted, merged, switched, already filed in `history.jsonl`, or older than `gc.ui_keep_days` (7) | Never removes fresh, unfiled screenshots of the current branch |
| `os.tmpdir()/weftwork-*` | Cleans engine and skill temp folders older than `gc.temp_keep_hours` (24) | Skips symlinks and entries owned by another user; fresh in-flight temp folders stay |
| `gc.scratch_dirs` | Cleans project-declared scratch/cache directories | Strictly bounded to untracked repo paths (no `.git`, no `..`, no git-tracked files) or subdirectories strictly inside `os.tmpdir()` or `$XDG_CACHE_HOME`/`~/.cache`, with no symlink escape |
| Linked git worktrees (`--worktrees`) | Dry-run by default; with `--apply` or `gc.prune_merged_worktrees: true`, cleans `target/`, `.svelte-kit` and `node_modules/.cache` inside clean merged linked worktrees and removes them via `git worktree remove` + `git worktree prune` | Never removes the main worktree, the current worktree, locked, bare, detached, dirty or unmerged worktrees |

## Automatic sweep

`weftwork history` (when recording a task during `pr-it`) runs a safe,
non-destructive GC sweep automatically: merged/expired design folders, stale UI
screenshots (including the just-filed branch), stale `weftwork-*` temp folders
and configured `gc.scratch_dirs`. It touches linked worktrees only when the
owner explicitly sets `gc.prune_merged_worktrees: true`.

## The setting

A `gc` mapping in `weftwork.yaml` or `~/.config/weftwork/config.yaml` (the
repository file wins key by key). The guard blocks the agent from editing
either file (`docs/GUARD.md`).

```yaml
---
gc:
  design_keep_days: 14
  design_max_mb: 200
  ui_keep_days: 7
  temp_keep_hours: 24
  scratch_dirs:
    - target/tmp
    - .svelte-kit
  prune_merged_worktrees: false
```

| Key | What it is | Range | Built-in |
| --- | --- | --- | --- |
| `design_keep_days` | Days to keep active non-current branch design folders | 0 to 3650 | 14 |
| `design_max_mb` | Maximum MiB of retained design branch folders (oldest pruned first) | 0 to 100000 | 200 |
| `ui_keep_days` | Days to keep unfiled `ui/{before,after}` folders | 0 to 3650 | 7 |
| `temp_keep_hours` | Hours before `os.tmpdir()/weftwork-*` temp dirs are swept | 0 to 8760 | 24 |
| `scratch_dirs` | Optional list of safe repo-relative (untracked) or temp/cache scratch paths to clean | 0 to 50 paths | `[]` |
| `prune_merged_worktrees` | Opt-in to prune clean, merged linked worktrees without `--apply` and during auto-GC | `true` or `false` | `false` |

Exit 0 when done, 1 when GC fails (not a git repo, bad setting or unsafe
`scratch_dirs`), 2 for bad options; `--json` outputs one JSON line.
