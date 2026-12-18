const maxPreviewLines = 160;
const maxPreviewBytes = 12 * 1024;
const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function addLine(ranges, line) {
  const last = ranges.at(-1);
  if (last?.[1] === line - 1) last[1] = line;
  else ranges.push([line, line]);
}

export function parseHunks(patch) {
  const hunks = [];
  let hunk, beforeLine, afterLine;
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    const header = hunkHeader.exec(line);
    if (header) {
      beforeLine = Number(header[1]);
      afterLine = Number(header[2]);
      // `changes` parallels `lines`: [side, line number] for each removed or added line.
      hunk = { lines: [line], changes: [null], before: [], after: [] };
      hunks.push(hunk);
    } else if (line.startsWith("diff --git ")) {
      hunk = undefined;
    } else if (hunk) {
      let change = null;
      if (line.startsWith("-")) {
        change = ["before", beforeLine];
        addLine(hunk.before, beforeLine++);
      } else if (line.startsWith("+")) {
        change = ["after", afterLine];
        addLine(hunk.after, afterLine++);
      } else if (line.startsWith(" ")) {
        beforeLine++;
        afterLine++;
      }
      hunk.lines.push(line);
      hunk.changes.push(change);
    }
  }
  return hunks;
}

const overlaps = (changes, ranges) => changes.some(([start, end]) =>
  ranges.some(([first, last]) => start <= last && first <= end),
);

export function entryHunks(hunks, before, after) {
  return hunks.filter((hunk) => overlaps(hunk.before, before) || overlaps(hunk.after, after));
}

// `owns` limits the diffstat counts; `highlights` controls the preview's `focus` indices.
export function diffPreview(hunks, owns, highlights = owns) {
  if (!hunks.length) return undefined;
  const lines = [];
  const focus = [];
  let added = 0;
  let removed = 0;
  let remaining = maxPreviewBytes;
  let truncated = false;
  for (const hunk of hunks) {
    for (const [index, line] of hunk.lines.entries()) {
      const change = hunk.changes[index];
      const counted = change && (!owns || owns(change));
      if (counted && change[0] === "after") added++;
      else if (counted) removed++;
      if (truncated) continue;
      remaining -= Buffer.byteLength(line) + 1;
      if (remaining < 0 || lines.length === maxPreviewLines) {
        truncated = true;
        continue;
      }
      if (change && highlights?.(change)) focus.push(lines.length);
      lines.push(line);
    }
  }
  return { text: lines.join("\n"), truncated, added, removed, ...(highlights && { focus }) };
}
