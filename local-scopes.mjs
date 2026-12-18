// Each scope compares two snapshots, like `git diff --staged`, `git diff`, and `git diff HEAD`, plus untracked files.
export const localScopes = {
  staged: { from: "HEAD", to: "index", label: "Staged changes", empty: "No staged changes." },
  unstaged: { from: "index", to: "worktree", label: "Unstaged changes", empty: "No unstaged changes." },
  all: { from: "HEAD", to: "worktree", label: "Uncommitted changes", empty: "No uncommitted changes." },
};

const scopeFlags = { local: "all", staged: "staged", unstaged: "unstaged" };
export const localScopeOptions = Object.fromEntries(Object.keys(scopeFlags).map((flag) => [flag, { type: "boolean" }]));

export const localScopeHelp = `  --local     Staged, unstaged, and untracked changes compared with HEAD
  --staged    Staged changes compared with HEAD
  --unstaged  Unstaged and untracked changes compared with the index`;

export function selectedLocalScope(values) {
  const selected = Object.keys(scopeFlags).filter((flag) => values[flag]);
  if (selected.length > 1) throw new Error("Use only one of --local, --staged, and --unstaged.");
  return scopeFlags[selected[0]];
}

// `npm run` starts scripts in the package directory; INIT_CWD keeps the directory it was called from.
export const invocationDirectory = () =>
  (process.env.npm_lifecycle_event && process.env.INIT_CWD) || process.cwd();
