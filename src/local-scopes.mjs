// Each scope compares two snapshots, like `git diff --staged`, `git diff`, and `git diff HEAD`, plus untracked files.
export const localScopes = {
  staged: { from: "HEAD", to: "index", label: "Staged changes", empty: "No staged changes." },
  unstaged: { from: "index", to: "worktree", label: "Unstaged changes", empty: "No unstaged changes." },
  all: { from: "HEAD", to: "worktree", label: "Uncommitted changes", empty: "No uncommitted changes." },
};
