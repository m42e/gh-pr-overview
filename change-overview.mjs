import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { diffPreview, entryHunks, parseHunks } from "./diffs.mjs";
import { compareEntries, createEntryParser } from "./functions.mjs";
import { grammarForPath, isConfigGrammar } from "./grammar-catalog.mjs";

const fileKinds = { A: "Added", D: "Removed", M: "Modified", R: "Renamed", T: "Type changed" };
const changeSymbols = { Added: "+", Modified: "~", Removed: "−", Renamed: "↔", "Type changed": "↔" };
const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const maxSourceBytes = 2 * 1024 * 1024;
const maxSummaryBytes = 1024 * 1024;

function git(cwd, ...args) {
  return execFileSync("git", ["--no-pager", ...args], { cwd, maxBuffer: 64 * 1024 * 1024 });
}

function changedFiles(base, head, cwd) {
  const fields = git(
    cwd, "diff", "--raw", "--no-abbrev", "-z", "--find-renames", "--no-relative",
    "--no-ext-diff", "--no-textconv", base, head, "--",
  ).toString("utf8").split("\0");
  const files = [];
  for (let index = 0; index < fields.length - 1;) {
    const [oldMode, newMode, oldBlob, newBlob, status] = fields[index++].slice(1).split(" ");
    const oldPath = fields[index++];
    const kind = fileKinds[status[0]];
    if (!kind) throw new Error(`Unexpected Git file status: ${status}`);
    const newPath = status[0] === "R" ? fields[index++] : oldPath;
    files.push({
      kind,
      before: status === "A" ? null : { path: oldPath, revision: base, mode: oldMode, blob: oldBlob },
      after: status === "D" ? null : { path: newPath, revision: head, mode: newMode, blob: newBlob },
    });
  }
  return files;
}

async function analyzeFile(file, parser, cwd, base, head) {
  const versions = [file.before, file.after];
  const fileOnly = (note, diff) => ({ ...file, functions: [], configEntries: [], note, diff });
  if (file.before?.blob === file.after?.blob) {
    return fileOnly(file.kind === "Renamed" ? "Moved without content changes." : "Only file metadata changed.");
  }
  if (versions.some((version) => version && !version.mode.startsWith("100"))) {
    return fileOnly("Not a regular source file.");
  }
  const sources = [];
  for (const version of versions) {
    if (!version) {
      sources.push(null);
      continue;
    }
    const size = Number(git(cwd, "cat-file", "-s", version.blob).toString("ascii"));
    if (size > maxSourceBytes) return fileOnly("Source exceeds the 2 MiB per revision parsing limit.");
    const bytes = git(cwd, "cat-file", "blob", version.blob);
    if (bytes.includes(0) || !isUtf8(bytes)) return fileOnly("Binary or non-UTF-8 content.");
    sources.push(bytes.toString("utf8"));
  }

  const { before, after } = file;
  const diffArgs = before && after
    ? [before.blob, after.blob]
    : ["--no-renames", `--diff-filter=${before ? "D" : "A"}`, base, head, "--", `:(top,literal)${(after ?? before).path}`];
  const hunks = parseHunks(git(
    cwd, "-c", "diff.suppressBlankEmpty=false", "diff", "--patch", "--unified=3",
    "--no-color", "--no-relative", "--no-ext-diff", "--no-textconv", ...diffArgs,
  ).toString("utf8"));
  const diff = diffPreview(hunks);
  const grammars = versions.map((version) => version ? grammarForPath(version.path) : null);
  if (grammars.includes(undefined)) return fileOnly("No structure parser for this file type.", diff);

  const snapshots = [];
  const empty = new Map();
  let tracksEntries = false;
  for (const [index, source] of sources.entries()) {
    if (source === null) {
      snapshots.push(empty);
      continue;
    }
    const parsed = await parser.parse(source, grammars[index]);
    if (!parsed) return fileOnly(`Syntax errors in the ${index === 0 ? "before" : "after"} revision.`, diff);
    tracksEntries ||= parsed.tracksEntries;
    snapshots.push(parsed.entries);
  }
  if (!tracksEntries) return fileOnly("Parsed successfully; this grammar has no function tracking.", diff);
  const config = grammars.map(isConfigGrammar);
  const changes = (isConfig) => compareEntries(...snapshots.map((snapshot, index) => config[index] === isConfig ? snapshot : empty))
    .map(({ beforeRanges, afterRanges, ...entry }) => ({
      ...entry,
      diff: diffPreview(entryHunks(hunks, beforeRanges, afterRanges)),
    }));
  const functions = changes(false);
  const configEntries = changes(true);
  if (!functions.length && !configEntries.length) {
    return fileOnly(config.includes(true) ? "No configuration entry changes detected." : "No named function changes detected.", diff);
  }
  return { ...file, functions, configEntries, diff };
}

export async function findChanges(base, head, cwd = process.cwd()) {
  if (!fullSha.test(base) || !fullSha.test(head)) {
    throw new Error("BASE_SHA and HEAD_SHA must be full Git commit hashes.");
  }
  const mergeBase = git(cwd, "merge-base", base, head).toString("ascii").trim();
  const files = changedFiles(mergeBase, head, cwd);
  const parser = await createEntryParser();
  try {
    const changes = [];
    for (const file of files) changes.push(await analyzeFile(file, parser, cwd, mergeBase, head));
    return changes;
  } finally {
    parser.delete();
  }
}

const entity = (character) => `&#${character.charCodeAt(0)};`;
export const escapeHtml = (text) => text.replace(/[&<>"']/g, entity);
const code = (text) => `<code>${text.replace(/[&<>"'|\\\r\n`*_~[\]!$:@#]/g, entity).replace(/\bwww\./gi, (prefix) => `${prefix.slice(0, -1)}&#46;`)}</code>`;
const secondary = (text) => `<small>${text}</small>`;
const changeSymbol = (kind) => {
  const label = escapeHtml(kind);
  return `<code><span role="img" aria-label="${label}" title="${label}">${changeSymbols[kind]}</span></code>`;
};

function link(url, label, title) {
  const description = title && escapeHtml(title);
  return `<a href="${escapeHtml(url)}"${description ? ` aria-label="${description}" title="${description}"` : ""}>${label}</a>`;
}

function sourceLink(repositoryUrl, version, label, { line, title }) {
  if (!repositoryUrl) return label;
  const path = version.path.split("/").map(encodeURIComponent).join("/");
  return link(`${repositoryUrl}/blob/${version.revision}/${path}${line ? `#L${line}` : ""}`, label, title);
}

function fileLabel({ before, after }, name, repositoryUrl) {
  const renamed = before && after && before.path !== after.path;
  const source = (version, title) => repositoryUrl ? sourceLink(repositoryUrl, version, "↗", { title }) : "";
  const metadata = [source(after ?? before, renamed ? "View source after rename" : "View file source")];
  if (renamed) metadata.push(`from ${code(before.path)} ${source(before, "View source before rename")}`.trimEnd());
  const details = metadata.filter(Boolean).join(" &middot; ");
  return `<strong>${code(name)}</strong>${details ? ` ${secondary(details)}` : ""}`;
}

function renderDiff({ text, truncated }, title, id) {
  const note = truncated ? `<p>${secondary("Preview shortened. Open the full PR diff for the rest.")}</p>` : "";
  const escapePatch = (value) => escapeHtml(value).replace(/[\r\n]/g, entity);
  if (!id) {
    return `\n<details><summary>${secondary("Diff")}</summary><pre><code>${escapePatch(text)}</code></pre>${note}</details>`;
  }
  const lines = text.split("\n").map((line) => {
    const kind = line.startsWith("+") ? " added" : line.startsWith("-") ? " removed" : line.startsWith("@@ ") ? " hunk" : "";
    return `<span class="diff-line${kind}">${escapePatch(line)}</span>`;
  }).join("");
  return ` <button type="button" class="diff-trigger" popovertarget="${id}" aria-label="Diff: ${escapePatch(title)}">Diff</button>` +
    `<dialog popover id="${id}" class="diff-popup" aria-labelledby="${id}-title">` +
    `<header><h2 id="${id}-title">${code(title)}</h2><button type="button" popovertarget="${id}" popovertargetaction="hide" autofocus>Close</button></header>` +
    `<pre tabindex="0" aria-label="Unified diff"><code>${lines}</code></pre>${note}</dialog>`;
}

const noDiff = () => "";

function renderFile(file, name, repositoryUrl, showDiff) {
  const path = (file.after ?? file.before).path;
  const diff = showDiff(file.diff, path);
  const label = `${changeSymbol(file.kind)} ${fileLabel(file, name, repositoryUrl)}`;
  const entries = [...file.functions, ...(file.configEntries ?? [])];
  if (!entries.length) return `<li>${label} ${secondary(`&middot; ${escapeHtml(file.note)}`)}${diff}</li>\n`;
  const location = (version, line, side) => line && sourceLink(repositoryUrl, version, `L${line}`, { line, title: `${side} L${line}` });
  const rows = entries.map(({ kind, name, before, after, diff }) => {
    const locations = [
      location(file.before, before, "Before"),
      location(file.after, after, "After"),
    ].filter(Boolean).join(" &rarr; ");
    return `<li>${changeSymbol(kind)} ${code(name)} ${secondary(locations)}${showDiff(diff, `${path} · ${name}`)}</li>\n`;
  });
  return `<li>${label}${diff}\n<ul>\n${rows.join("")}</ul>\n</li>\n`;
}

function renderTree(files, repositoryUrl, remaining, showDiff = noDiff) {
  const directory = () => ({ folders: new Map(), files: [] });
  const root = directory();
  for (const file of files) {
    const folders = (file.after ?? file.before).path.split("/");
    const name = folders.pop();
    let parent = root;
    for (const folder of folders) {
      if (!parent.folders.has(folder)) parent.folders.set(folder, directory());
      parent = parent.folders.get(folder);
    }
    parent.files.push({ file, name });
  }

  let omitted = false;
  function branch(node, open, close) {
    const wrapperSize = Buffer.byteLength(open + close);
    if (wrapperSize > remaining) {
      omitted = true;
      return "";
    }
    remaining -= wrapperSize;
    const entries = [];
    for (const [name, child] of node.folders) {
      const html = branch(child, `<li><details open>\n<summary><strong>📁 ${code(`${name}/`)}</strong></summary>\n<ul>\n`, "</ul>\n</details>\n</li>\n");
      if (html) entries.push(html);
    }
    for (const { file, name } of node.files) {
      const html = renderFile(file, name, repositoryUrl, showDiff);
      const size = Buffer.byteLength(html);
      if (size > remaining) {
        omitted = true;
        continue;
      }
      entries.push(html);
      remaining -= size;
    }
    if (entries.length) return open + entries.join("") + close;
    remaining += wrapperSize;
    return "";
  }
  const html = branch(root, "<ul>\n", "</ul>\n\n");
  return { html, omitted };
}

const emptyOverview = "No files changed relative to the PR merge base.";

function overviewCounts(files, bold) {
  const functions = { Added: 0, Modified: 0, Removed: 0 };
  const configs = { Added: 0, Modified: 0, Removed: 0 };
  for (const file of files) {
    for (const fn of file.functions) functions[fn.kind]++;
    for (const config of file.configEntries ?? []) configs[config.kind]++;
  }
  const counts = ({ Added, Modified, Removed }) => bold(`+${Added} ~${Modified} −${Removed}`);
  const configSummary = configs.Added || configs.Modified || configs.Removed ? ` &middot; Config entries: ${counts(configs)}` : "";
  return `${bold(`${files.length} ${files.length === 1 ? "file" : "files"} changed`)} &middot; Named functions: ${counts(functions)}${configSummary}.`;
}

function prDiffLink(repositoryUrl, prNumber) {
  return repositoryUrl && prNumber
    ? secondary(link(`${repositoryUrl}/pull/${encodeURIComponent(prNumber)}/files`, "Open the PR diff"))
    : "";
}

export function renderOverview(files, { repositoryUrl, prNumber } = {}) {
  const title = "## PR change overview\n\n";
  if (!files.length) return `${title}${emptyOverview}\n`;
  const header = `${title}${overviewCounts(files, (label) => `**${label}**`)}\n\n`;
  const prLink = prDiffLink(repositoryUrl, prNumber);
  const footer = prLink ? `${prLink}\n` : "";
  const heading = "### Changed files\n\n";
  const limitNotice = "\n> Some entries were omitted to fit GitHub's 1 MiB job summary limit.\n";
  const diffLimitNotice = "\n> Some diff previews were omitted to fit GitHub's 1 MiB job summary limit.\n";
  const available = maxSummaryBytes - Buffer.byteLength(header + heading + footer + limitNotice + diffLimitNotice);
  const { html, omitted } = renderTree(files, repositoryUrl, available);
  if (omitted) return header + (html ? heading + html : "") + footer + limitNotice;

  // Fit the tree first; inline patches must not displace its entries.
  let patchBudget = available - Buffer.byteLength(html);
  let diffsOmitted = false;
  const withDiffs = renderTree(files, repositoryUrl, available, (diff, title) => {
    if (!diff) return "";
    const preview = renderDiff(diff, title);
    const size = Buffer.byteLength(preview);
    if (size > patchBudget) {
      diffsOmitted = true;
      return "";
    }
    patchBudget -= size;
    return preview;
  });
  return header + heading + withDiffs.html + footer + (diffsOmitted ? diffLimitNotice : "");
}

export function renderHtmlOverview(files, { repositoryUrl, prNumber } = {}) {
  const title = "<h2>PR change overview</h2>\n";
  if (!files.length) return `${title}<p>${emptyOverview}</p>\n`;
  const summary = `<p>${overviewCounts(files, (label) => `<strong>${label}</strong>`)}</p>\n`;
  let id = 0;
  const { html } = renderTree(files, repositoryUrl, Infinity, (diff, name) =>
    diff ? renderDiff(diff, name, `diff-${++id}`) : "",
  );
  const prLink = prDiffLink(repositoryUrl, prNumber);
  return `${title}${summary}<h3>Changed files</h3>\n${html}${prLink ? `<p>${prLink}</p>\n` : ""}`;
}

async function main() {
  const { BASE_SHA, HEAD_SHA, PR_NUMBER, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env;
  const repositoryUrl = GITHUB_SERVER_URL && GITHUB_REPOSITORY && `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}`;
  const summary = renderOverview(await findChanges(BASE_SHA, HEAD_SHA), { repositoryUrl, prNumber: PR_NUMBER });
  if (GITHUB_STEP_SUMMARY) {
    appendFileSync(GITHUB_STEP_SUMMARY, summary);
  } else {
    process.stdout.write(summary);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
