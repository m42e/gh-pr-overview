import { execFileSync } from "node:child_process";

export const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function git({ cwd, env }, ...args) {
  return execFileSync("git", ["--no-pager", ...args], { cwd, env, maxBuffer: 64 * 1024 * 1024 });
}
