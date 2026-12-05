// story: e07s01, e09s04
// The Stop hook's reuse of a prior pass (backlog follow-up of PR #95): a stop
// on a tree that already passed the exact command does not run the command
// again. The rule is the PR proof's ready (pr-proof.ts), so the two cannot
// drift: the last run of the exact command string is done, no stop state but
// done follows it, and it saw the tree as it is now. On top of that the pass
// must carry the same run key: a hash of the canonical directory and the
// security-relevant, toolchain-affecting environment variables it ran in.
// Both the Stop hook and the engine CLI write this key on their ledger lines,
// so the Stop hook reuses an identical-tree pass that `weftwork engine` just
// ran while ignoring volatile shell/session variables (SHLVL, OLDPWD,
// CLAUDE_*, T3_*, etc.). The agent can still start the hook or engine CLI
// itself with a PATH or runtime override that puts a fake check first (review
// round 1, r1m1); its security-relevant environment then differs, so its key
// does too and the Stop hook runs the command itself. Any doubt (no ledger, a
// read or fingerprint error, a cut tail without the run) gives null, and the
// engine runs the command.
//
// SECURITY: this reads the ledger, which the agent can write (T3). A forged
// line with the right fingerprint and key, or a CLI call with the host's exact
// security-relevant environment rebuilt on purpose, allows a stop without a
// run, so the stop is as strong as the guard that protects the ledger
// (docs/GUARD.md), the same as the PR proof (docs/PR-PROOF.md). The key is a
// SHA-256, so the ledger does not store environment values (T8).
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GateRequest } from './gate.ts';
import { ledgerReadCap, readLedgerTail, type LedgerEntry } from './ledger.ts';
import { prProof } from '../proof/pr-proof.ts';
import { fingerprintTree } from './tree.ts';

/** Exact environment variables that affect command resolution, toolchains,
 * dynamic loading, or execution semantics. Volatile shell/session vars
 * (SHLVL, OLDPWD, PWD, CLAUDE_*, T3_*, TERM, TMPDIR, etc.) are excluded. */
const relevantEnvExact = new Set([
  'PATH',
  'PATHEXT',
  'ENV',
  'BASH_ENV',
  'CDPATH',
  'IFS',
  'FPATH',
  'ZDOTDIR',
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'VIRTUAL_ENV',
  'GOPATH',
  'GOROOT',
  'GOBIN',
  'GOFLAGS',
  'GOENV',
  'GOMODCACHE',
  'GOCACHE',
  'GOOS',
  'GOARCH',
  'GOTOOLCHAIN',
  'CLASSPATH',
  '_JAVA_OPTIONS',
  'M2_HOME',
  'CC',
  'CXX',
  'CFLAGS',
  'CXXFLAGS',
  'CPPFLAGS',
  'LDFLAGS',
  'MAKEFLAGS',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_EXEC_PATH',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CI',
]);

/** Prefixes of security-relevant or toolchain-selecting environment variables. */
const relevantEnvPrefixes = [
  'LD_',
  'DYLD_',
  'NODE_',
  'NPM_CONFIG_',
  'npm_config_',
  'PNPM_',
  'YARN_',
  'BUN_',
  'DENO_',
  'NVM_',
  'FNM_',
  'VOLTA_',
  'RUST',
  'CARGO_',
  'DOTNET_',
  'MSBUILD',
  'NUGET_',
  'GODOT',
  'MISE_',
  'ASDF_',
  'NIX_',
  'PYTHON',
  'PIP_',
  'UV_',
  'POETRY_',
  'PYENV_',
  'PYTEST_',
  'CONDA_',
  'CGO_',
  'JAVA_',
  'JDK_',
  'GRADLE_',
  'MAVEN_',
  'SBT_',
  'RUBY',
  'GEM_',
  'BUNDLE_',
  'RBENV_',
  'PERL',
  'PHP',
  'MIX_',
  'ERL_',
  'ZIG_',
  'CMAKE_',
  'PKG_CONFIG_',
  'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_',
  'VITEST_',
  'JEST_',
  'PLAYWRIGHT_',
];

/** Shell-session counters/labels that match a prefix above but vary across
 * interactive shells and hook subshells without changing command behaviour. */
const volatileEnvExact = new Set(['MISE_SHELL', 'CONDA_SHLVL']);

function isRelevantEnv(name: string): boolean {
  if (volatileEnvExact.has(name)) return false;
  if (relevantEnvExact.has(name)) return true;
  return relevantEnvPrefixes.some((prefix) => name.startsWith(prefix));
}

function canonicalDir(dir: string): string {
  const resolved = resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** The reuse key of a run: canonical `dir` and the security-relevant subset of
 * `env`, in sorted order. */
export function runKey(dir: string, env: NodeJS.ProcessEnv): string {
  const vars = Object.entries(env)
    .filter((pair): pair is [string, string] => pair[1] !== undefined && isRelevantEnv(pair[0]))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify([canonicalDir(dir), vars])).digest('hex');
}

/** The prior pass of the request's command, with run key `key`, on the
 * tree as it is now, or null when there is none or anything is in doubt.
 * Never rejects. */
export async function reusablePass(path: string | null, request: GateRequest, key: string): Promise<LedgerEntry | null> {
  if (path === null) return null;
  const tree = await fingerprintTree(request.cwd);
  if (!tree.ok) return null;
  const read = await readLedgerTail(path, ledgerReadCap);
  if (!read.ok) return null;
  const { command } = request;
  const proof = prProof({ entries: read.entries, states: read.states, command, fingerprint: tree.fingerprint });
  const last = read.entries.findLast((entry) => entry.command === command);
  return proof.ready && last?.hookKey === key ? last : null;
}
