import { execFileSync } from "node:child_process";

export function git({ cwd, env }, ...args) {
  return execFileSync("git", ["--no-pager", ...args], { cwd, env, maxBuffer: 64 * 1024 * 1024 });
}
