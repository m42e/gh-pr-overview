import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { escapeHtml, findChanges, renderHtmlOverview } from "./change-overview.mjs";

function run(command, args, cwd) {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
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

async function main() {
  const [input, outputPath, ...extra] = process.argv.slice(2);
  if (!input || extra.length) throw new Error("Usage: npm run preview -- <pull-request-url> [output.html]");
  const { hostname, repositoryUrl, owner, repo, prNumber } = parsePullRequest(input);
  const output = resolve(outputPath ?? `${owner.toLowerCase()}-${repo.toLowerCase()}-pr-${prNumber}.html`);
  if (existsSync(output)) throw new Error(`The output file already exists: ${output}. Choose a different output path.`);

  process.env.GH_PROMPT_DISABLED = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";
  // The temporary repository must not inherit the caller's worktree or object store.
  for (const name of run("git", ["rev-parse", "--local-env-vars"]).trim().split("\n")) delete process.env[name];

  const metadata = JSON.parse(run("gh", [
    "api", "--hostname", hostname, `repos/${owner}/${repo}/pulls/${prNumber}`,
    "--jq", "{title, base: .base.sha, head: .head.sha}",
  ]));
  const isOid = (value) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
  if (typeof metadata?.title !== "string" || !isOid(metadata.base) || !isOid(metadata.head)) {
    throw new Error("GitHub did not return a PR title and full base/head commit IDs.");
  }

  const cwd = mkdtempSync(resolve(tmpdir(), "pr-overview-"));
  try {
    run("git", ["init", "--bare", "--quiet", "--template="], cwd);
    run("git", [
      "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
      "fetch", "--quiet", "--no-tags", "--no-recurse-submodules",
      `${repositoryUrl}.git`, metadata.base, metadata.head,
    ], cwd);
    const files = await findChanges(metadata.base, metadata.head, cwd);
    const title = escapeHtml(`${owner}/${repo}#${prNumber} — ${metadata.title}`);
    const report = renderHtmlOverview(files, { repositoryUrl, prNumber });
    const template = readFileSync(new URL("./preview.html", import.meta.url), "utf8");
    const html = template.replace(/\{\{(TITLE|REPORT)\}\}/g, (_, key) => key === "TITLE" ? title : report);
    writeFileSync(output, html, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log(output);
}

main().catch((error) => {
  console.error(error.code === "EEXIST" ? "The output file already exists. Choose a different output path." : error.message);
  process.exitCode = 1;
});
