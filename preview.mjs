import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { invocationDirectory, localScopeHelp, localScopeOptions, localScopes, selectedLocalScope } from "./local-scopes.mjs";

const usage = `Usage: gh pr-change-overview <pull-request-url> [output.html]
       gh pr-change-overview --local | --staged | --unstaged [output.html]
       npm run preview -- <pull-request-url> [output.html]
       npm run preview -- --local | --staged | --unstaged [output.html]

Compare local changes in the current Git working tree:
${localScopeHelp}`;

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

function writeReport(output, html, overwrite) {
  const options = { encoding: "utf8", flag: "wx", mode: 0o600 };
  if (!overwrite) {
    writeFileSync(output, html, options);
    return;
  }

  const staging = mkdtempSync(join(dirname(output), ".pr-overview-"));
  try {
    const stagedReport = join(staging, "report.html");
    writeFileSync(stagedReport, html, options);
    renameSync(stagedReport, output);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function pullRequestTarget(input) {
  const { hostname, repositoryUrl, owner, repo, prNumber } = parsePullRequest(input);
  return {
    page: "PR change overview",
    defaultName: `${owner.toLowerCase()}-${repo.toLowerCase()}-pr-${prNumber}.html`,
    async render({ findChanges, renderHtmlOverview }) {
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

function localTarget(scope, cwd) {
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

async function main(asExtension) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { help: { type: "boolean", short: "h" }, ...localScopeOptions },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const scope = selectedLocalScope(values);
  const [input, outputPath, ...extra] = scope ? [undefined, ...positionals] : positionals;
  if ((!scope && !input) || extra.length) throw new Error(usage);
  const target = scope ? localTarget(scope, invocationDirectory()) : pullRequestTarget(input);
  const output = resolve(outputPath ?? target.defaultName);
  if (!asExtension && existsSync(output)) throw new Error(`The output file already exists: ${output}. Choose a different output path.`);

  const overview = await import("./change-overview.mjs");
  const { title, report } = await target.render(overview);
  const template = readFileSync(new URL("./preview.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(template)[1];
  const scriptHash = `sha256-${createHash("sha256").update(script).digest("base64")}`;
  const placeholders = { TITLE: overview.escapeHtml(title), PAGE: target.page, REPORT: report, SCRIPT_HASH: scriptHash };
  const html = template.replace(/\{\{(TITLE|PAGE|REPORT|SCRIPT_HASH)\}\}/g, (_, key) => placeholders[key]);
  writeReport(output, html, asExtension);
  console.log(output);
}

export async function runPreview({ asExtension = false } = {}) {
  try {
    await main(asExtension);
  } catch (error) {
    console.error(error.code === "EEXIST" ? "The output file already exists. Choose a different output path." : error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await runPreview();
}
