import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { fullSha } from "../analysis/git.mjs";
import { localScopes } from "../local-scopes.mjs";

function run(command, args, { cwd, env, quiet } = {}) {
  return execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", quiet ? "pipe" : "inherit"],
  });
}

function parsePullRequest(input) {
  const url = URL.canParse(input) ? new URL(input) : null;
  const path = /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks))?\/?$/.exec(url?.pathname ?? "");
  if (url?.protocol !== "https:" || url.username || url.password || url.port || !path) {
    throw new Error("Expected an HTTPS GitHub pull request URL, such as https://github.com/owner/repo/pull/123.");
  }
  const [, owner, repo, prNumber] = path;
  return { hostname: url.hostname, repositoryUrl: `${url.origin}/${owner}/${repo}`, owner, repo, prNumber };
}

export function pullRequestTarget(input) {
  const { hostname, repositoryUrl, owner, repo, prNumber } = parsePullRequest(input);
  return {
    page: "PR change overview",
    defaultName: `${owner.toLowerCase()}-${repo.toLowerCase()}-pr-${prNumber}.html`,
    async render({ findChanges, renderHtmlOverview }) {
      const env = { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" };
      // The temporary repository must not inherit the caller's worktree or object store.
      for (const name of run("git", ["rev-parse", "--local-env-vars"], { env }).trim().split("\n")) {
        if (name) delete env[name];
      }

      const metadata = JSON.parse(run("gh", [
        "api", "--hostname", hostname, `repos/${owner}/${repo}/pulls/${prNumber}`,
        "--jq", "{title, base: .base.sha, head: .head.sha}",
      ], { env }));
      const isOid = (value) => typeof value === "string" && fullSha.test(value);
      if (typeof metadata?.title !== "string" || !isOid(metadata.base) || !isOid(metadata.head)) {
        throw new Error("GitHub did not return a PR title and full base/head commit IDs.");
      }

      const cwd = mkdtempSync(resolve(tmpdir(), "pr-overview-"));
      try {
        run("git", ["init", "--bare", "--quiet", "--template="], { cwd, env });
        run("git", ["remote", "add", "origin", `${repositoryUrl}.git`], { cwd, env });
        run("git", ["config", "credential.helper", ""], { cwd, env });
        run("git", ["config", "--add", "credential.helper", "!gh auth git-credential"], { cwd, env });
        const fetchArgs = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules"];
        try {
          run("git", [...fetchArgs, "--filter=blob:none", "origin", metadata.base, metadata.head], { cwd, env, quiet: true });
        } catch {
          run("git", [...fetchArgs, "origin", metadata.base, metadata.head], { cwd, env });
        }
        const files = await findChanges(metadata.base, metadata.head, cwd, { env });
        return {
          title: `${owner}/${repo}#${prNumber} — ${metadata.title}`,
          report: renderHtmlOverview(files, { repositoryUrl, prNumber }),
        };
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  };
}

export function localTarget(scope, cwd) {
  const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let root;
  try {
    root = git("rev-parse", "--show-toplevel");
  } catch {
    throw new Error(`Local changes need a Git working tree: ${cwd}`);
  }
  if (!root) throw new Error(`Local changes need a Git working tree: ${cwd}`);
  let ref = "";
  for (const args of [["symbolic-ref", "--quiet", "--short", "HEAD"], ["rev-parse", "--short", "HEAD"]]) {
    try {
      ref = git(...args);
      break;
    } catch {
      // Detached or unborn HEAD; try the next description.
    }
  }
  const name = basename(root);
  const slug = name.toLowerCase().replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "") || "repository";
  return {
    page: "Local change overview",
    defaultName: `${slug}-${scope === "all" ? "local" : scope}-changes.html`,
    async render({ findLocalChanges, renderHtmlOverview }) {
      const files = await findLocalChanges(scope, cwd);
      return {
        title: `${name}${ref ? ` (${ref})` : ""} — ${localScopes[scope].label}`,
        report: renderHtmlOverview(files, { scope }),
      };
    },
  };
}
