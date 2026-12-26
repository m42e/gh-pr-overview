import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageJson = fileURLToPath(new URL("../../package.json", import.meta.url));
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
export const invocationDirectory = (script) => {
  const fromThisPackage = !process.env.npm_package_json || resolve(process.env.npm_package_json) === packageJson;
  return (fromThisPackage && process.env.npm_lifecycle_event === script && process.env.INIT_CWD) || process.cwd();
};
