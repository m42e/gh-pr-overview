import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { escapeHtml } from "./overview.mjs";

export function renderPreviewPage({ title, page, report }) {
  const template = readFileSync(new URL("./preview.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(template)[1];
  const scriptHash = `sha256-${createHash("sha256").update(script).digest("base64")}`;
  const placeholders = { TITLE: escapeHtml(title), PAGE: escapeHtml(page), REPORT: report, SCRIPT_HASH: scriptHash };
  return template.replace(/\{\{(TITLE|PAGE|REPORT|SCRIPT_HASH)\}\}/g, (_, key) => placeholders[key]);
}
