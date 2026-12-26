import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { renderPreviewPage } from "../report/preview.mjs";
import { localScopeHelp, localScopeOptions, selectedLocalScope } from "./local-options.mjs";
import { loadOverview, pluginOptions } from "./plugins.mjs";
import { isUrl, localTarget, pullRequestTarget, revisionTarget } from "./preview-targets.mjs";

const usage = `Usage: gh pr-overview <pull-request-url> [output.html]
       gh pr-overview <commit> | <base>..<head> [output.html]
       gh pr-overview [--local | --staged | --unstaged] [output.html]
       gh-pr-overview <pull-request-url> [output.html]
       gh-pr-overview <commit> | <base>..<head> [output.html]
       gh-pr-overview [--local | --staged | --unstaged] [output.html]

The first argument is detected automatically: a URL is treated as a pull request,
anything else as a Git commit or ref (HEAD, a branch, a tag, a SHA) compared with
its first parent, or a range compared from the merge base. Without an argument,
uncommitted changes are shown, like --local. To pass an output path for local
changes, use one of the flags below.

By default, the report is saved in a private temporary directory and its path is printed.
  --open                     Open on the desktop, or start a loopback preview in VS Code or SSH
  --serve                    Serve the report on loopback until Ctrl+C, without opening a browser
  --plugin <package-or-path>  Load a trusted file plugin (repeatable)

Compare local changes in the current Git working tree:
${localScopeHelp}`;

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

function writeTemporaryReport(name, html) {
  const directory = mkdtempSync(resolve(tmpdir(), "pr-overview-report-"));
  const output = join(directory, name);
  try {
    writeReport(output, html, false);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return output;
}

function needsBrowserLink() {
  const { TERM_PROGRAM, VSCODE_IPC_HOOK_CLI, SSH_CONNECTION, SSH_TTY, DISPLAY, WAYLAND_DISPLAY } = process.env;
  return TERM_PROGRAM === "vscode" || Boolean(VSCODE_IPC_HOOK_CLI || SSH_CONNECTION || SSH_TTY)
    || (process.platform === "linux" && !DISPLAY && !WAYLAND_DISPLAY);
}

function openReport(output) {
  const windows = process.platform === "win32";
  const [command, args] = windows
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:PR_OVERVIEW_REPORT -ErrorAction Stop"]]
    : [process.platform === "darwin" ? "open" : "xdg-open", [output]];
  try {
    execFileSync(command, args, {
      stdio: ["ignore", "ignore", "inherit"],
      env: windows ? { ...process.env, PR_OVERVIEW_REPORT: output } : process.env,
    });
  } catch (error) {
    throw new Error(`Could not open the saved report with ${command}: ${error.message}\nFor SSH port forwarding, use --serve instead.`, { cause: error });
  }
}

async function openInVSCode(url) {
  const { BROWSER, VSCODE_IPC_HOOK_CLI } = process.env;
  // Use VS Code's remote launcher, not a custom BROWSER that might launch on the host.
  if (!VSCODE_IPC_HOOK_CLI || !BROWSER || !isAbsolute(BROWSER) || basename(BROWSER) !== "browser.sh") return;
  try {
    const child = spawn(BROWSER, [url], { stdio: ["ignore", "ignore", "inherit"] });
    const [status, signal] = await once(child, "exit");
    if (status !== 0) throw new Error(signal ? `stopped by ${signal}` : `exited with status ${status}`);
  } catch (error) {
    console.error(`Could not open the preview through VS Code: ${error.message}. Use the printed URL instead.`);
  }
}

async function serveReport(html, openInClient) {
  // Loopback is also reachable by other users on a shared host.
  const route = `/${randomBytes(16).toString("hex")}/report.html`;
  const host = "127.0.0.1";
  const server = createServer((request, response) => {
    if (request.url !== route || (request.method !== "GET" && request.method !== "HEAD")) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    }).end(request.method === "HEAD" ? undefined : html);
  });
  await once(server.listen(0, host), "listening");
  const url = `http://${host}:${server.address().port}${route}`;
  console.error(`Preview URL (Ctrl+C to stop): ${url}`);
  if (openInClient) {
    console.error("If it doesn't open, Ctrl/Cmd+click the URL in VS Code or forward the port to your browser.");
  }
  await Promise.all([once(server, "close"), openInClient && openInVSCode(url)]);
}

async function main(cwd, overwrite) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      open: { type: "boolean" },
      serve: { type: "boolean" },
      ...localScopeOptions,
      ...pluginOptions,
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.open && values.serve) throw new Error("Use either --open or --serve, not both.");
  const scope = selectedLocalScope(values);
  const [input, outputPath, ...extra] = scope ? [undefined, ...positionals] : positionals;
  if (extra.length) throw new Error(usage);
  const target = input === undefined ? localTarget(scope ?? "all", cwd)
    : isUrl(input) ? pullRequestTarget(input)
    : revisionTarget(input, cwd);
  const openViaLink = values.open && needsBrowserLink();
  let output = outputPath === undefined ? undefined : resolve(cwd, outputPath);
  if (output !== undefined) {
    if (values.open && !openViaLink && ![".html", ".htm"].includes(extname(output).toLowerCase())) {
      throw new Error("--open requires an output file ending in .html or .htm.");
    }
    if (!overwrite && existsSync(output)) throw new Error(`The output file already exists: ${output}. Choose a different output path.`);
  }

  const overview = await loadOverview(cwd, values.plugin);
  const { title, report } = await target.render(overview);
  const html = renderPreviewPage({ title, page: target.page, report });
  if (output === undefined) output = writeTemporaryReport(target.defaultName, html);
  else writeReport(output, html, overwrite);
  console.log(output);
  if (values.serve || openViaLink) await serveReport(html, openViaLink);
  else if (values.open) openReport(output);
}

export async function runPreview({ cwd = process.cwd(), overwrite = false } = {}) {
  try {
    await main(cwd, overwrite);
  } catch (error) {
    console.error(error.code === "EEXIST" ? "The output file already exists. Choose a different output path." : error.message);
    process.exitCode = 1;
  }
}
