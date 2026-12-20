import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { git } from "../src/analysis/git.mjs";
import { findChanges, renderHtmlOverview } from "../src/overview.mjs";
import { renderPreviewPage } from "../src/report/preview.mjs";

const exampleCommit = "c222a7a82fd6d7e120dc64f920126f12a18b2bb5";
const exampleEntry = "config-entries.mjs · workflowStepPositions";
const root = new URL("../", import.meta.url);
const repository = { cwd: fileURLToPath(root) };
const repositoryUrl = "https://github.com/m42e/gh-pr-overview";
const usage = "Usage: npm run screenshot -- [commit] [--entry 'file · entry'] [--output path.png]";

function readGit(...args) {
  return git(repository, ...args).toString("utf8").trim();
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      entry: { type: "string" },
      output: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length > 1) throw new Error(usage);

  const [revision = exampleCommit] = positionals;
  const head = readGit("rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`);
  const base = readGit("rev-parse", "--verify", `${head}^1`);
  const subject = readGit("show", "-s", "--format=%s", head);
  const files = await findChanges(base, head, repository.cwd);
  const html = renderPreviewPage({
    title: `gh-pr-overview · ${head.slice(0, 7)} — ${subject}`,
    page: "Commit change overview",
    report: renderHtmlOverview(files, { repositoryUrl }),
  });
  const output = values.output === undefined
    ? fileURLToPath(new URL("docs/overview-example.png", root))
    : resolve(values.output);
  const entry = values.entry ?? (head === exampleCommit ? exampleEntry : undefined);

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 565 },
      deviceScaleFactor: 2,
      colorScheme: "light",
    });
    await page.route("**/*", (route) => route.abort());
    await page.setContent(html);
    const tree = page.locator("article");
    const trigger = entry === undefined
      ? tree.locator(".diff-trigger").first()
      : tree.getByRole("button", { name: `Diff: ${entry}`, exact: true });
    if (entry !== undefined || await trigger.count()) {
      await trigger.click({ timeout: 5000 });
      await page.locator(".diff-pane pre").waitFor({ timeout: 5000 });
      await page.mouse.move(0, 0);
    }
    await writeFile(output, await page.screenshot());
    console.log(output);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
