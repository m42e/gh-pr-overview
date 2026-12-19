import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { diffPreview, entryHunks, parseHunks } from "./diffs.mjs";
import { compareEntries, createEntryParser } from "./entry-parser.mjs";
import { fileType } from "./file-types.mjs";
import { grammarForPath } from "./grammar-catalog.mjs";
import { createPluginRegistry } from "./overview-plugins.mjs";
import { invocationDirectory, localScopeOptions, localScopes, selectedLocalScope } from "./local-scopes.mjs";

const fileKinds = { A: "Added", D: "Removed", M: "Modified", R: "Renamed", T: "Type changed" };
const changeSymbols = { Added: "+", Modified: "~", Removed: "−", Renamed: "↔", "Type changed": "↔" };
const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const maxSourceBytes = 2 * 1024 * 1024;
const maxSummaryBytes = 1024 * 1024;

function git({ cwd, env }, ...args) {
  return execFileSync("git", ["--no-pager", ...args], { cwd, env, maxBuffer: 64 * 1024 * 1024 });
}

function changedFiles(base, head, repo) {
  const fields = git(
    repo, "diff", "--raw", "--no-abbrev", "-z", "--find-renames", "--no-relative",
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

function changedEntries(before, after, hunks, plugin) {
  const entries = compareEntries(before, after);
  if (plugin.id === "configEntries") {
    const order = new Map();
    let position = 0;
    for (const hunk of hunks) {
      for (const change of hunk.changes) {
        if (!change) continue;
        const [side, line] = change;
        for (const entry of entries) {
          if (order.has(entry)) continue;
          if (entry[`${side}Ranges`].some(([first, last]) => first <= line && line <= last)) {
            order.set(entry, position);
          }
        }
        position++;
      }
    }
    entries.sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
  }
  const owners = lineOwners(hunks, entries);
  const claimed = new Set([...owners.values()].flat());
  // Path matching also flags entries whose list index merely shifted; dropping those that own no changed lines hides them.
  return entries.map((entry) => {
    const { beforeRanges, afterRanges, ...rest } = entry;
    const ranges = { before: beforeRanges, after: afterRanges };
    const contains = ([side, line]) => ranges[side].some(([first, last]) => first <= line && line <= last);
    // Fall back to the whole definition when a line shared with a nested entry was its only change.
    const owns = claimed.has(entry)
      ? (change) => owners.get(change)?.includes(entry)
      : contains;
    const highlights = plugin.highlightDescendants ? contains : owns;
    return { ...rest, diff: diffPreview(entryHunks(hunks, beforeRanges, afterRanges), owns, highlights) };
  }).filter(({ diff }) => diff && diff.added + diff.removed);
}

async function analyzeFile(file, parser, registry, repo, base, head) {
  const snapshots = ["before", "after"].map((side) => {
    const version = file[side];
    if (!version) return null;
    const context = { side, kind: file.kind, path: version.path, grammar: grammarForPath(version.path) };
    return { version, context, plugin: registry.select(context) };
  });
  const [previous, current] = snapshots;
  const primary = current ?? previous;
  const groups = Object.fromEntries(registry.plugins.map(({ id }) => [id, []]));
  const finish = async (note, diff) => {
    const result = { ...file, ...groups, ...(note !== undefined && { note }), diff };
    const description = await primary.plugin?.describeFile?.({
      ...primary.context, source: primary.source, file: result, parse: parser.parse,
    });
    if (description === undefined) return result;
    if (typeof description !== "string") {
      throw new TypeError(`Overview plugin ${primary.plugin.id} must describe files with plain text.`);
    }
    return { ...result, description };
  };
  if (file.before?.blob === file.after?.blob) {
    return finish(file.kind === "Renamed" ? "Moved without content changes." : "Only file metadata changed.");
  }
  if (snapshots.some((snapshot) => snapshot && !snapshot.version.mode.startsWith("100"))) {
    return finish("Not a regular source file.");
  }
  for (const snapshot of snapshots) {
    if (!snapshot) continue;
    const { version } = snapshot;
    const size = Number(git(repo, "cat-file", "-s", version.blob).toString("ascii"));
    if (size > maxSourceBytes) return finish("Source exceeds the 2 MiB per revision parsing limit.");
    const bytes = git(repo, "cat-file", "blob", version.blob);
    if (bytes.includes(0) || !isUtf8(bytes)) return finish("Binary or non-UTF-8 content.");
    snapshot.source = bytes.toString("utf8");
  }

  const { before, after } = file;
  const diffArgs = before && after
    ? [before.blob, after.blob]
    : ["--no-renames", `--diff-filter=${before ? "D" : "A"}`, base, head, "--", `:(top,literal)${(after ?? before).path}`];
  const hunks = parseHunks(git(
    repo, "-c", "diff.suppressBlankEmpty=false", "diff", "--patch", "--unified=3",
    "--no-color", "--no-relative", "--no-ext-diff", "--no-textconv", ...diffArgs,
  ).toString("utf8"));
  const diff = diffPreview(hunks);
  if (snapshots.some((snapshot) => snapshot && !snapshot.plugin)) {
    return finish("No structure parser for this file type.", diff);
  }
  for (const snapshot of snapshots) {
    if (!snapshot) continue;
    const { context, plugin, source } = snapshot;
    const parsed = await plugin.collect({ ...context, source, parse: parser.parse });
    if (parsed === null) return finish(`Syntax errors in the ${context.side} revision.`, diff);
    if (parsed instanceof Map) {
      snapshot.entries = parsed;
    } else if (typeof parsed?.note === "string" && parsed.note.trim()) {
      snapshot.note = parsed.note;
    } else {
      throw new TypeError(`Overview plugin ${plugin.id} must return an entry map, a file note, or null.`);
    }
  }

  const trackers = registry.plugins.filter((plugin) =>
    snapshots.some((snapshot) => snapshot?.plugin === plugin && snapshot.entries),
  );
  if (!trackers.length) return finish(primary.note, diff);
  const empty = new Map();
  for (const plugin of trackers) {
    const [beforeEntries, afterEntries] = snapshots.map((snapshot) =>
      snapshot?.plugin === plugin ? snapshot.entries ?? empty : empty,
    );
    groups[plugin.id] = changedEntries(beforeEntries, afterEntries, hunks, plugin);
  }
  const note = trackers.some(({ id }) => groups[id].length)
    ? undefined
    : trackers.at(-1).emptyNote ?? "No tracked entry changes detected.";
  return finish(note, diff);
}

async function findCommittedChanges(base, head, cwd, registry) {
  if (!fullSha.test(base) || !fullSha.test(head)) {
    throw new Error("BASE_SHA and HEAD_SHA must be full Git commit hashes.");
  }
  const repo = { cwd };
  const mergeBase = git(repo, "merge-base", base, head).toString("ascii").trim();
  return analyzeChanges(repo, mergeBase, head, registry);
}

async function analyzeChanges(repo, base, head, registry) {
  const files = changedFiles(base, head, repo);
  const parser = await createEntryParser();
  try {
    const changes = [];
    for (const file of files) changes.push(await analyzeFile(file, parser, registry, repo, base, head));
    return changes;
  } finally {
    parser.delete();
  }
}

async function findWorkingTreeChanges(scope, cwd, registry) {
  const { from, to } = localScopes[scope] ?? {};
  if (!from) throw new Error(`Unknown local change scope: ${scope}. Use ${Object.keys(localScopes).join(", ")}.`);
  const output = (repo, ...args) => git(repo, ...args).toString("utf8").trim();
  if (output({ cwd }, "rev-parse", "--is-inside-work-tree") !== "true") {
    throw new Error("Local changes need a Git working tree.");
  }
  const [objects, index] = output({ cwd }, "rev-parse", "--git-path", "objects", "--git-path", "index").split("\n");
  // Snapshot trees go to a scratch object store; the repository's own objects are only read, as alternates.
  const scratch = mkdtempSync(join(tmpdir(), "change-overview-"));
  try {
    mkdirSync(join(scratch, "objects"));
    const alternates = [resolve(cwd, objects), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean);
    // `write-tree` caches trees in the index it reads, so even the staged snapshot works on a copy.
    // Its entries' file stats let `git add` skip unchanged files; the copy's own mtime must stay that of the
    // original, or files edited in the second they were staged would no longer look racy and be skipped too.
    const indexCopy = join(scratch, "index");
    if (existsSync(resolve(cwd, index))) cpSync(resolve(cwd, index), indexCopy, { preserveTimestamps: true });
    const repo = {
      cwd,
      env: {
        ...process.env,
        GIT_INDEX_FILE: indexCopy,
        GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(delimiter),
      },
    };
    const snapshots = {
      HEAD() {
        try {
          return output(repo, "rev-parse", "--verify", "--quiet", "HEAD^{tree}");
        } catch {
          return output(repo, "hash-object", "-t", "tree", "--stdin");
        }
      },
      index() {
        if (output(repo, "ls-files", "--unmerged", "--", ":/")) {
          throw new Error("The index has unresolved merge conflicts. Resolve them, or compare all local changes instead.");
        }
        return output(repo, "write-tree");
      },
      // Scopes snapshot the index before the working tree, so staging into the copy comes last.
      worktree() {
        git(repo, "add", "--all", "--", ":/");
        return output(repo, "write-tree");
      },
    };
    return await analyzeChanges(repo, snapshots[from](), snapshots[to](), registry);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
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

function fileLabel({ before, after, description }, name, repositoryUrl, diff) {
  const renamed = before && after && before.path !== after.path;
  const source = (version, title) => repositoryUrl ? sourceLink(repositoryUrl, version, "↗", { title }) : "";
  const metadata = [source(after ?? before, renamed ? "View source after rename" : "View file source")];
  if (renamed) metadata.push(`from ${code(before.path)} ${source(before, "View source before rename")}`.trimEnd());
  if (description) metadata.push(code(description));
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
  // HTML draws the blocks as one thin fixed-width bar, removals left of additions; counts only appear in the tooltip.
  const bar = [["removed", minus], ["added", plus], ["neutral", statBlocks - plus - minus]]
    .filter(([, count]) => count)
    .map(([kind, count]) => `<i class="${kind}" style="flex-grow: ${count}"></i>`).join("");
  return ` <span class="diffstat" role="img" title="${description}" aria-label="${description}">${bar}</span>`;
}

// The trigger may sit in a file's <summary>; the body must not, or clicks in it would toggle the file.
function renderDiff({ text, truncated, focus = [] }, title, id, shortened) {
  const note = truncated ? `<p>${secondary(shortened)}</p>` : "";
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

const removedFirst = (a, b) => Number(b.kind === "Removed") - Number(a.kind === "Removed");

function renderFile(file, name, plugins, repositoryUrl, showDiff, html) {
  const path = (file.after ?? file.before).path;
  const diff = showDiff(file.diff, path);
  const type = html && fileType(path);
  const label = `${changeSymbol(file.kind)} ${html ? fileIcon(type) : ""}${fileLabel(file, name, repositoryUrl, diff)}${diffStat(file.diff, html)}`;
  const entries = plugins.flatMap(({ id, scopeEnd }) =>
    (file[id] ?? []).map((entry) => ({ ...entry, scopeEnd: scopeEnd?.(entry.name) })),
  );
  if (html) entries.sort(removedFirst);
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

function renderTree(files, plugins, repositoryUrl, remaining, showDiff = noDiff, asHtml = false) {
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
    if (asHtml) node.files.sort((a, b) => removedFirst(a.file, b.file));
    for (const { file, name } of node.files) {
      const html = renderFile(file, name, plugins, repositoryUrl, showDiff, asHtml);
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

// PR reports compare against the merge base; local reports name the compared snapshots instead.
function reportText(scope) {
  const local = scope && localScopes[scope];
  if (scope && !local) throw new Error(`Unknown local change scope: ${scope}.`);
  return local
    ? { heading: `${local.label} overview`, empty: local.empty, shortened: "Preview shortened." }
    : {
      heading: "PR change overview",
      empty: "No files changed relative to the PR merge base.",
      shortened: "Preview shortened. Open the full PR diff for the rest.",
    };
}

function overviewCounts(files, plugins, bold) {
  const summary = [bold(`${files.length} ${files.length === 1 ? "file" : "files"} changed`)];
  for (const { id, label, showEmptyCount } of plugins) {
    const counts = { Added: 0, Modified: 0, Removed: 0 };
    for (const file of files) {
      for (const entry of file[id] ?? []) counts[entry.kind]++;
    }
    const { Added, Modified, Removed } = counts;
    if (showEmptyCount || Added || Modified || Removed) {
      summary.push(`${escapeHtml(label)}: ${bold(`+${Added} ~${Modified} −${Removed}`)}`);
    }
  }
  return `${summary.join(" &middot; ")}.`;
}

function prDiffLink(repositoryUrl, prNumber) {
  return repositoryUrl && prNumber
    ? secondary(link(`${repositoryUrl}/pull/${encodeURIComponent(prNumber)}/files`, "Open the PR diff"))
    : "";
}

function renderMarkdown(files, plugins, { repositoryUrl, prNumber, scope } = {}) {
  const text = reportText(scope);
  const title = `## ${text.heading}\n\n`;
  if (!files.length) return `${title}${text.empty}\n`;
  const header = `${title}${overviewCounts(files, plugins, (label) => `**${label}**`)}\n\n`;
  const prLink = prDiffLink(repositoryUrl, prNumber);
  const footer = prLink ? `${prLink}\n` : "";
  const heading = "### Changed files\n\n";
  const limitNotice = "\n> Some entries were omitted to fit GitHub's 1 MiB job summary limit.\n";
  const diffLimitNotice = "\n> Some diff previews were omitted to fit GitHub's 1 MiB job summary limit.\n";
  const available = maxSummaryBytes - Buffer.byteLength(header + heading + footer + limitNotice + diffLimitNotice);
  const { html, omitted } = renderTree(files, plugins, repositoryUrl, available);
  if (omitted) return header + (html ? heading + html : "") + footer + limitNotice;

  // Fit the tree first; inline patches must not displace its entries.
  let patchBudget = available - Buffer.byteLength(html);
  let diffsOmitted = false;
  const withDiffs = renderTree(files, plugins, repositoryUrl, available, (diff, title) => {
    if (!diff) return noDiff();
    const preview = renderDiff(diff, title, undefined, text.shortened);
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

// The preview page's <h1> already names the PR or local scope, so the report adds no headings of its own.
function renderHtml(files, plugins, { repositoryUrl, prNumber, scope } = {}) {
  const text = reportText(scope);
  if (!files.length) return `<p>${text.empty}</p>\n`;
  const summary = `<p>${overviewCounts(files, plugins, (label) => `<strong>${label}</strong>`)}</p>\n`;
  let id = 0;
  const { html } = renderTree(files, plugins, repositoryUrl, Infinity, (diff, name) =>
    diff ? renderDiff(diff, name, `diff-${++id}`, text.shortened) : noDiff(), true,
  );
  const prLink = prDiffLink(repositoryUrl, prNumber);
  return `${summary}${typeFilter(files)}${html}${prLink ? `<p>${prLink}</p>\n` : ""}`;
}

export function createOverview({ plugins = [] } = {}) {
  const registry = createPluginRegistry(plugins);
  return {
    findChanges: (base, head, cwd = process.cwd()) => findCommittedChanges(base, head, cwd, registry),
    findLocalChanges: (scope = "all", cwd = process.cwd()) => findWorkingTreeChanges(scope, cwd, registry),
    renderOverview: (files, options) => renderMarkdown(files, registry.plugins, options),
    renderHtmlOverview: (files, options) => renderHtml(files, registry.plugins, options),
  };
}

export const { findChanges, findLocalChanges, renderOverview, renderHtmlOverview } = createOverview();

async function main() {
  const { values } = parseArgs({ options: localScopeOptions });
  const scope = selectedLocalScope(values);
  const { BASE_SHA, HEAD_SHA, PR_NUMBER, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env;
  const repositoryUrl = GITHUB_SERVER_URL && GITHUB_REPOSITORY && `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}`;
  const summary = scope
    ? renderOverview(await findLocalChanges(scope, invocationDirectory()), { scope })
    : renderOverview(await findChanges(BASE_SHA, HEAD_SHA), { repositoryUrl, prNumber: PR_NUMBER });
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
