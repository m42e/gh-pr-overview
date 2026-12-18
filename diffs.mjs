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
      hunk = { lines: [line], before: [], after: [] };
      hunks.push(hunk);
    } else if (line.startsWith("diff --git ")) {
      hunk = undefined;
    } else if (hunk) {
      hunk.lines.push(line);
      if (line.startsWith("-")) addLine(hunk.before, beforeLine++);
      else if (line.startsWith("+")) addLine(hunk.after, afterLine++);
      else if (line.startsWith(" ")) {
        beforeLine++;
        afterLine++;
      }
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

export function diffPreview(hunks) {
  if (!hunks.length) return undefined;
  const lines = [];
  let remaining = maxPreviewBytes;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      remaining -= Buffer.byteLength(line) + 1;
      if (remaining < 0 || lines.length === maxPreviewLines) {
        return { text: lines.join("\n"), truncated: true };
      }
      lines.push(line);
    }
  }
  return { text: lines.join("\n"), truncated: false };
}
