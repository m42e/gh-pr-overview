import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { localScopes } from "../local-scopes.mjs";
import { analyzeChanges } from "./changes.mjs";
import { git } from "./git.mjs";

export async function findWorkingTreeChanges(scope, cwd, registry) {
  const { from, to } = localScopes[scope] ?? {};
  if (!from) throw new Error(`Unknown local change scope: ${scope}. Use ${Object.keys(localScopes).join(", ")}.`);
  const output = (repo, ...args) => git(repo, ...args).toString("utf8").trim();
  if (output({ cwd }, "rev-parse", "--is-inside-work-tree") !== "true") {
    throw new Error("Local changes need a Git working tree.");
  }
  const [objects, index] = output({ cwd }, "rev-parse", "--git-path", "objects", "--git-path", "index").split("\n");
  // Snapshot trees go to a scratch object store; the repository's own objects are only read, as alternates.
  const scratch = mkdtempSync(join(tmpdir(), "change-overview-"));
  try {
    mkdirSync(join(scratch, "objects"));
    const alternates = [resolve(cwd, objects), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean);
    // `write-tree` caches trees in the index it reads, so even the staged snapshot works on a copy.
    // Its entries' file stats let `git add` skip unchanged files; the copy's own mtime must stay that of the
    // original, or files edited in the second they were staged would no longer look racy and be skipped too.
    const indexCopy = join(scratch, "index");
    if (existsSync(resolve(cwd, index))) cpSync(resolve(cwd, index), indexCopy, { preserveTimestamps: true });
    const repo = {
      cwd,
      env: {
        ...process.env,
        GIT_INDEX_FILE: indexCopy,
        GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(delimiter),
      },
    };
    const snapshots = {
      HEAD() {
        try {
          return output(repo, "rev-parse", "--verify", "--quiet", "HEAD^{tree}");
        } catch {
          return output(repo, "hash-object", "-t", "tree", "--stdin");
        }
      },
      index() {
        if (output(repo, "ls-files", "--unmerged", "--", ":/")) {
          throw new Error("The index has unresolved merge conflicts. Resolve them, or compare all local changes instead.");
        }
        return output(repo, "write-tree");
      },
      // Scopes snapshot the index before the working tree, so staging into the copy comes last.
      worktree() {
        git(repo, "add", "--all", "--", ":/");
        return output(repo, "write-tree");
      },
    };
    return await analyzeChanges(repo, snapshots[from](), snapshots[to](), registry);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
