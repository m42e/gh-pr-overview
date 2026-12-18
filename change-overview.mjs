import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { diffPreview, entryHunks, parseHunks } from "./diffs.mjs";
import { fileType } from "./file-types.mjs";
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

// Attribute each changed line to the innermost entries containing it, so nested edits don't count for the parent.
function lineOwners(hunks, entries) {
  const owners = new Map();
  for (const hunk of hunks) {
    for (const change of hunk.changes) {
      if (!change) continue;
      const [side, line] = change;
      let smallest = Infinity;
      let matches = [];
      for (const entry of entries) {
        for (const [first, last] of entry[`${side}Ranges`]) {
          if (line < first || line > last || last - first > smallest) continue;
          if (last - first < smallest) matches = [];
          smallest = last - first;
          if (!matches.includes(entry)) matches.push(entry);
        }
      }
      if (matches.length) owners.set(change, matches);
    }
  }
  return owners;
}

async function analyzeFile(file, parser, cwd, base, head) {
  const versions = [file.before, file.after];
  const fileOnly = (note, diff) => ({ ...file, functions: [], configEntries: [], markdownSections: [], note, diff });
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
  const categories = grammars.map((grammar) => grammar === "markdown" ? "markdown" : isConfigGrammar(grammar) ? "config" : "functions");
  const changes = (category) => {
    const entries = compareEntries(...snapshots.map((snapshot, index) => categories[index] === category ? snapshot : empty));
    const owners = lineOwners(hunks, entries);
    const claimed = new Set([...owners.values()].flat());
    return entries.map((entry) => {
      const { beforeRanges, afterRanges, ...rest } = entry;
      const ranges = { before: beforeRanges, after: afterRanges };
      const contains = ([side, line]) => ranges[side].some(([first, last]) => first <= line && line <= last);
      // Fall back to the whole definition when a line shared with a nested entry was its only change.
      const owns = claimed.has(entry)
        ? (change) => owners.get(change)?.includes(entry)
        : contains;
      const highlights = category === "config" ? contains : owns;
      return { ...rest, diff: diffPreview(entryHunks(hunks, beforeRanges, afterRanges), owns, highlights) };
    });
  };
  const functions = changes("functions");
  const configEntries = changes("config");
  const markdownSections = changes("markdown");
  if (!functions.length && !configEntries.length && !markdownSections.length) {
    const note = categories.includes("markdown") ? "No Markdown section changes detected."
      : categories.includes("config") ? "No configuration entry changes detected." : "No named function changes detected.";
    return fileOnly(note, diff);
  }
  return { ...file, functions, configEntries, markdownSections, diff };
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
const codeText = (text) => text.replace(/[&<>"'|\\\r\n`*_~[\]!$:@#]/g, entity).replace(/\bwww\./gi, (prefix) => `${prefix.slice(0, -1)}&#46;`);
const code = (text) => `<code>${codeText(text)}</code>`;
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

function fileLabel({ before, after }, name, repositoryUrl, diff) {
  const renamed = before && after && before.path !== after.path;
  const source = (version, title) => repositoryUrl ? sourceLink(repositoryUrl, version, "↗", { title }) : "";
  const metadata = [source(after ?? before, renamed ? "View source after rename" : "View file source")];
  if (renamed) metadata.push(`from ${code(before.path)} ${source(before, "View source before rename")}`.trimEnd());
  const details = metadata.filter(Boolean).join(" &middot; ");
  return `<strong>${diffName(code(name), diff)}</strong>${details ? ` ${secondary(details)}` : ""}`;
}

const statBlocks = 5;

// A GitHub-style five-block bar; changes too small to fill it leave neutral blocks.
function diffStat(diff, html) {
  if (!diff) return "";
  const { added, removed } = diff;
  const total = added + removed;
  let plus = added;
  let minus = removed;
  if (total > statBlocks) {
    plus = Math.min(Math.max(Math.round((added / total) * statBlocks), added ? 1 : 0), statBlocks - (removed ? 1 : 0));
    minus = statBlocks - plus;
  }
  const blocks = [["added", plus], ["removed", minus], ["neutral", statBlocks - plus - minus]];
  const description = `${added} ${added === 1 ? "line" : "lines"} added, ${removed} removed`;
  if (!html) {
    const symbols = { added: "🟩", removed: "🟥", neutral: "⬜" };
    const bar = blocks.map(([kind, count]) => symbols[kind].repeat(count)).join("");
    return ` ${secondary(`<code>+${added} −${removed}</code> <span role="img" aria-label="${description}">${bar}</span>`)}`;
  }
  const bar = blocks.map(([kind, count]) => `<i class="${kind}"></i>`.repeat(count)).join("");
  return ` <span class="diffstat" title="${description}"><span class="stat-added">+${added}</span>` +
    `<span class="stat-removed">−${removed}</span><span class="stat-bar" aria-hidden="true">${bar}</span></span>`;
}

// The trigger may sit in a file's <summary>; the body must not, or clicks in it would toggle the file.
function renderDiff({ text, truncated, focus = [] }, title, id) {
  const note = truncated ? `<p>${secondary("Preview shortened. Open the full PR diff for the rest.")}</p>` : "";
  const escapePatch = (value) => escapeHtml(value).replace(/[\r\n]/g, entity);
  if (!id) {
    return { body: `\n<details><summary>${secondary("Diff")}</summary><pre><code>${escapePatch(text)}</code></pre>${note}</details>` };
  }
  const focused = new Set(focus);
  const lines = text.split("\n").map((line, index) => {
    const kind = line.startsWith("+") ? " added" : line.startsWith("-") ? " removed" : line.startsWith("@@ ") ? " hunk" : "";
    return `<span class="diff-line${kind}${focused.has(index) ? " focus" : ""}">${escapePatch(line)}</span>`;
  }).join("");
  const label = escapePatch(title);
  return {
    id,
    title: label,
    body: `<dialog popover id="${id}" class="diff-popup diff-view" aria-label="${label}">` +
      `<pre tabindex="0" aria-label="Unified diff"><code>${lines}</code></pre>${note}` +
      `<footer><button type="button" popovertarget="${id}" popovertargetaction="hide" autofocus>Close</button></footer></dialog>`,
  };
}

const noDiff = () => ({ body: "" });

const diffName = (label, { id, title }) => id
  ? `<button type="button" class="diff-trigger" popovertarget="${id}" aria-label="Diff: ${title}">${label}</button>`
  : label;

// Where the enclosing scopes of a qualified name end; separators inside brackets, such as computed keys, don't count.
function scopeEnd(name, separators) {
  let end = 0;
  let depth = 0;
  for (let index = 0; index < name.length; index++) {
    if (depth === 0) {
      if (name[index] === "[" && index > 0 && separators.includes("[")) end = index;
      const separator = separators.find((candidate) => candidate !== "[" && name.startsWith(candidate, index));
      if (separator) {
        end = index + separator.length;
        index += separator.length - 1;
        continue;
      }
    }
    if ("([{".includes(name[index])) depth++;
    else if (")]}".includes(name[index])) depth = Math.max(0, depth - 1);
  }
  return end < name.length ? end : 0;
}

// Headings may contain dots or brackets, so only the outline separator splits section names.
function sectionScopeEnd(name) {
  const index = name.lastIndexOf(" › ");
  return index < 0 ? 0 : index + " › ".length;
}

const fileIcon = ({ name, label, color, textColor }) =>
  `<span class="file-icon" style="--icon: ${color}; --icon-text: ${textColor}" title="${escapeHtml(name)}" aria-hidden="true">${escapeHtml(label)}</span> `;

function typeFilter(files) {
  const counts = new Map();
  for (const file of files) {
    const type = fileType((file.after ?? file.before).path);
    counts.set(type.name, { type, count: (counts.get(type.name)?.count ?? 0) + 1 });
  }
  if (counts.size < 2) return "";
  const options = [...counts.values()]
    .sort((a, b) => b.count - a.count || a.type.name.localeCompare(b.type.name))
    .map(({ type, count }) => `<label><input type="checkbox" value="${escapeHtml(type.name)}">` +
      `${fileIcon(type)}${escapeHtml(type.name)} <small>${count}</small></label>`);
  // The template's script reveals the filter; without it the controls would do nothing.
  return `<fieldset class="type-filter" hidden><legend>File types</legend>${options.join("")}<small role="status"></small></fieldset>\n`;
}

function renderFile(file, name, repositoryUrl, showDiff, html) {
  const path = (file.after ?? file.before).path;
  const diff = showDiff(file.diff, path);
  const type = html && fileType(path);
  const label = `${changeSymbol(file.kind)} ${html ? fileIcon(type) : ""}${fileLabel(file, name, repositoryUrl, diff)}${diffStat(file.diff, html)}`;
  const entries = [
    ...file.functions.map((entry) => ({ ...entry, scopeEnd: scopeEnd(entry.name, [".", "::"]) })),
    ...(file.configEntries ?? []).map((entry) => ({ ...entry, scopeEnd: scopeEnd(entry.name, [".", "["]) })),
    ...(file.markdownSections ?? []).map((entry) => ({ ...entry, scopeEnd: sectionScopeEnd(entry.name) })),
  ];
  const item = html ? `<li data-type="${escapeHtml(type.name)}">` : "<li>";
  if (!entries.length) return `${item}${label} ${secondary(`&middot; ${escapeHtml(file.note)}`)}${diff.body}</li>\n`;
  const rows = entries.map(({ kind, name, scopeEnd, diff }) => {
    const preview = showDiff(diff, `${path} · ${name}`);
    const label = html && scopeEnd
      ? `<code><span class="scope">${codeText(name.slice(0, scopeEnd))}</span>${codeText(name.slice(scopeEnd))}</code>`
      : code(name);
    return `<li>${changeSymbol(kind)} ${diffName(label, preview)}${diffStat(diff, html)}${preview.body}</li>\n`;
  });
  // A popup inside a collapsed file could not open, so it follows the file's <details>.
  const [inside, after] = html ? ["", diff.body] : [diff.body, ""];
  return `${item}<details open class="file">\n<summary>${label}</summary>${inside}\n<ul>\n${rows.join("")}</ul>\n</details>${after}\n</li>\n`;
}

function renderTree(files, repositoryUrl, remaining, showDiff = noDiff, asHtml = false) {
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
      const html = branch(child, `<li${asHtml ? ' class="folder"' : ""}><details open>\n<summary><strong>📁 ${code(`${name}/`)}</strong></summary>\n<ul>\n`, "</ul>\n</details>\n</li>\n");
      if (html) entries.push(html);
    }
    for (const { file, name } of node.files) {
      const html = renderFile(file, name, repositoryUrl, showDiff, asHtml);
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
  const sections = { Added: 0, Modified: 0, Removed: 0 };
  for (const file of files) {
    for (const fn of file.functions) functions[fn.kind]++;
    for (const config of file.configEntries ?? []) configs[config.kind]++;
    for (const section of file.markdownSections ?? []) sections[section.kind]++;
  }
  const counts = ({ Added, Modified, Removed }) => bold(`+${Added} ~${Modified} −${Removed}`);
  const configSummary = configs.Added || configs.Modified || configs.Removed ? ` &middot; Config entries: ${counts(configs)}` : "";
  const sectionSummary = sections.Added || sections.Modified || sections.Removed ? ` &middot; Markdown sections: ${counts(sections)}` : "";
  return `${bold(`${files.length} ${files.length === 1 ? "file" : "files"} changed`)} &middot; Named functions: ${counts(functions)}${configSummary}${sectionSummary}.`;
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
    if (!diff) return noDiff();
    const preview = renderDiff(diff, title);
    const size = Buffer.byteLength(preview.body);
    if (size > patchBudget) {
      diffsOmitted = true;
      return noDiff();
    }
    patchBudget -= size;
    return preview;
  });
  return header + heading + withDiffs.html + footer + (diffsOmitted ? diffLimitNotice : "");
}

// The preview page's <h1> already names the PR, so the report adds no headings of its own.
export function renderHtmlOverview(files, { repositoryUrl, prNumber } = {}) {
  if (!files.length) return `<p>${emptyOverview}</p>\n`;
  const summary = `<p>${overviewCounts(files, (label) => `<strong>${label}</strong>`)}</p>\n`;
  let id = 0;
  const { html } = renderTree(files, repositoryUrl, Infinity, (diff, name) =>
    diff ? renderDiff(diff, name, `diff-${++id}`) : noDiff(), true,
  );
  const prLink = prDiffLink(repositoryUrl, prNumber);
  return `${summary}${typeFilter(files)}${html}${prLink ? `<p>${prLink}</p>\n` : ""}`;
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
