import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadOverview, pluginOptions } from "./plugins.mjs";
import { parseArgs } from "node:util";
import { renderPreviewPage } from "../report/preview.mjs";
import { localScopeHelp, localScopeOptions, selectedLocalScope } from "./local-options.mjs";
import { localTarget, pullRequestTarget } from "./preview-targets.mjs";

const usage = `Usage: gh pr-overview <pull-request-url> [output.html]
       gh pr-overview --local | --staged | --unstaged [output.html]
       gh-pr-overview <pull-request-url> [output.html]
       gh-pr-overview --local | --staged | --unstaged [output.html]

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

async function main(cwd, overwrite) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { help: { type: "boolean", short: "h" }, ...localScopeOptions, ...pluginOptions },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const scope = selectedLocalScope(values);
  const [input, outputPath, ...extra] = scope ? [undefined, ...positionals] : positionals;
  if ((!scope && !input) || extra.length) throw new Error(usage);
  const target = scope ? localTarget(scope, cwd) : pullRequestTarget(input);
  const output = resolve(cwd, outputPath ?? target.defaultName);
  if (!overwrite && existsSync(output)) throw new Error(`The output file already exists: ${output}. Choose a different output path.`);

  const overview = await loadOverview(cwd, values.plugin);
  const { title, report } = await target.render(overview);
  const html = renderPreviewPage({ title, page: target.page, report });
  writeReport(output, html, overwrite);
  console.log(output);
}

export async function runPreview({ cwd = process.cwd(), overwrite = false } = {}) {
  try {
    await main(cwd, overwrite);
  } catch (error) {
    console.error(error.code === "EEXIST" ? "The output file already exists. Choose a different output path." : error.message);
    process.exitCode = 1;
  }
}
