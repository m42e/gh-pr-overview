import { localScopes } from "../local-scopes.mjs";
import { fileType } from "./file-types.mjs";

const changeSymbols = { Added: "+", Modified: "~", Removed: "−", Renamed: "↔", "Type changed": "↔" };
const maxSummaryBytes = 1024 * 1024;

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
function renderDiff({ text, truncated, focus = [], fullFunction }, title, id, shortened) {
  const note = truncated ? `<p${id ? ' class="diff-note"' : ""}>${secondary(shortened)}</p>` : "";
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
  const sourceFocus = new Set(fullFunction?.focus);
  const sourceLines = fullFunction?.text.split("\n").map((line, index) => {
    const marked = sourceFocus.has(index) ? `${fullFunction.kind ? ` ${fullFunction.kind}` : ""} focus` : "";
    return `<span class="diff-line${marked}">${escapePatch(line)}</span>`;
  }).join("&#10;");
  const source = fullFunction
    ? `<pre class="full-function" tabindex="0" aria-label="Full function" hidden><code>${sourceLines}</code></pre>`
    : "";
  const toggle = fullFunction
    ? '<button type="button" class="function-toggle">Show full function</button>'
    : "";
  return {
    id,
    title: label,
    body: `<dialog popover id="${id}" class="diff-popup diff-view" aria-label="${label}">` +
      `<pre tabindex="0" aria-label="Unified diff"><code>${lines}</code></pre>${source}${note}` +
      `<footer>${toggle}<button type="button" popovertarget="${id}" popovertargetaction="hide" autofocus>Close</button></footer></dialog>`,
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
  if (!entries.length) {
    const note = file.note ? ` ${secondary(`&middot; ${escapeHtml(file.note)}`)}` : "";
    return `${item}${label}${note}${diff.body}</li>\n`;
  }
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

function overviewCounts(files, plugins) {
  const bold = (label) => `**${label}**`;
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

export function renderMarkdown(files, plugins, { repositoryUrl, prNumber, scope } = {}) {
  const text = reportText(scope);
  const title = `## ${text.heading}\n\n`;
  if (!files.length) return `${title}${text.empty}\n`;
  const header = `${title}${overviewCounts(files, plugins)}\n\n`;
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
export function renderHtml(files, plugins, { repositoryUrl, prNumber, scope } = {}) {
  const text = reportText(scope);
  if (!files.length) return `<p>${text.empty}</p>\n`;
  let id = 0;
  const { html } = renderTree(files, plugins, repositoryUrl, Infinity, (diff, name) =>
    diff ? renderDiff(diff, name, `diff-${++id}`, text.shortened) : noDiff(), true,
  );
  const prLink = prDiffLink(repositoryUrl, prNumber);
  return `${typeFilter(files)}${html}${prLink ? `<p>${prLink}</p>\n` : ""}`;
}
