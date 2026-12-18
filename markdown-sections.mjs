export function collectMarkdownSections(root, source) {
  const headings = [];
  function visit(node) {
    if (node.type === "atx_heading" || node.type === "setext_heading") {
      headings.push(node);
    } else if (node.type === "document" || node.type === "section") {
      // Don't descend into quoted examples, lists, or code blocks.
      for (const child of node.namedChildren) visit(child);
    }
  }
  visit(root);

  const lines = source.split("\n");
  const sections = new Map();
  const occurrences = new Map();
  const outline = [];
  for (const [index, heading] of headings.entries()) {
    const atx = heading.type === "atx_heading";
    const marker = atx ? heading.firstNamedChild : heading.lastNamedChild;
    const level = Number(marker.type.split("_")[1].slice(1));
    const content = heading.childForFieldName("heading_content")?.text.trim() ?? "";
    const title = atx ? content.replace(/(^|[ \t]+)#+[ \t]*$/, "") : content.replace(/\r?\n[ \t]*/g, " ");
    // Setext headings don't necessarily open a section node in the grammar.
    while (outline.at(-1)?.level >= level) outline.pop();
    const parent = outline.at(-1);
    const path = [...(parent?.path ?? []), title];
    const scope = [...(parent?.key ?? []), title];
    const identity = JSON.stringify(scope);
    const occurrence = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, occurrence);
    const key = [...scope, occurrence];
    outline.push({ level, path, key });

    const start = heading.startPosition.row;
    let end = headings[index + 1]?.startPosition.row ?? lines.length;
    while (end > start + 1 && !lines[end - 1].trim()) end--;
    sections.set(JSON.stringify(key), [{
      name: path.map((part) => part || "(untitled heading)").join(" › "),
      line: start + 1,
      lastLine: end,
      text: lines.slice(start, end).join("\n"),
    }]);
  }
  return sections;
}
