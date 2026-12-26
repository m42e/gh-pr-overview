import { isUtf8 } from "node:buffer";
import { compareEntries, createEntryParser } from "../parsing/entry-parser.mjs";
import { grammarForPath } from "../parsing/grammar-catalog.mjs";
import { diffPreview, entryHunks, parseHunks } from "./diffs.mjs";
import { fullSha, git } from "./git.mjs";

const fileKinds = { A: "Added", D: "Removed", M: "Modified", R: "Renamed", T: "Type changed" };
const maxSourceBytes = 2 * 1024 * 1024;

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

function fullFunctionPreview(definitions, side, hunks, highlights) {
  const changedLines = new Set();
  const deletionAnchors = [];
  for (const hunk of hunks) {
    for (const change of hunk.changes) {
      if (!change || !highlights(change)) continue;
      if (change[0] === side) changedLines.add(change[1]);
      else if (side === "after" && change[0] === "before") deletionAnchors.push(change[2]);
    }
  }
  const deletionOnly = side === "after" && changedLines.size === 0 && deletionAnchors.length > 0;
  if (deletionOnly) {
    for (const anchor of deletionAnchors) {
      const def = definitions.find(({ firstLine, lastLine }) => anchor >= firstLine && anchor <= lastLine + 1)
        ?? definitions.at(-1);
      changedLines.add(Math.min(Math.max(anchor, def.firstLine), def.lastLine));
    }
  }
  const lines = [];
  const focus = [];
  for (const { prefix, text, firstLine, line } of definitions) {
    if (lines.length) lines.push("");
    const prefixLines = prefix.split("\n");
    const leading = prefixLines.pop();
    for (const [offset, content] of prefixLines.entries()) {
      if (changedLines.has(firstLine + offset)) focus.push(lines.length);
      lines.push(content);
    }
    for (const [offset, content] of text.split("\n").entries()) {
      if (changedLines.has(line + offset) ||
          (offset === 0 && leading && changedLines.has(firstLine + prefixLines.length))) {
        focus.push(lines.length);
      }
      lines.push(offset === 0 ? leading + content : content);
    }
  }
  return {
    text: lines.join("\n"),
    focus,
    kind: side === "before" ? "removed" : deletionOnly ? "" : "added",
  };
}

function changedEntries(before, after, hunks, plugin) {
  const entries = compareEntries(before, after, plugin.includeFullSource);
  if (plugin.orderByPatch) {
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
    const { beforeRanges, afterRanges, fullSource, ...rest } = entry;
    const ranges = { before: beforeRanges, after: afterRanges };
    const contains = ([side, line]) => ranges[side].some(([first, last]) => first <= line && line <= last);
    // Fall back to the whole definition when a line shared with a nested entry was its only change.
    const owns = claimed.has(entry)
      ? (change) => owners.get(change)?.includes(entry)
      : contains;
    const highlights = plugin.highlightDescendants ? contains : owns;
    const relatedHunks = entryHunks(hunks, beforeRanges, afterRanges);
    const diff = diffPreview(relatedHunks, owns, highlights);
    if (diff && fullSource?.every(Boolean)) {
      diff.fullFunction = fullFunctionPreview(fullSource, afterRanges.length ? "after" : "before", relatedHunks, highlights);
    }
    return { ...rest, diff };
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

export async function findCommittedChanges(base, head, cwd, registry, env) {
  if (!fullSha.test(base) || !fullSha.test(head)) {
    throw new Error("BASE_SHA and HEAD_SHA must be full Git commit hashes.");
  }
  const repo = { cwd, env };
  const mergeBase = git(repo, "merge-base", base, head).toString("ascii").trim();
  return analyzeChanges(repo, mergeBase, head, registry);
}

export async function analyzeChanges(repo, base, head, registry) {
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
