const tomlTables = new Set(["table", "table_array_element"]);
const mappings = new Set(["object", "block_mapping", "flow_mapping", "flow_pair", "inline_table", ...tomlTables]);
const sequences = new Set(["array", "block_sequence", "flow_sequence"]);
const yamlWrappers = new Set(["block_node", "flow_node", "block_sequence_item"]);
const yamlAnnotations = new Set(["anchor", "tag"]);
const tomlEscapes = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
const children = (node) => node.namedChildren.filter((child) => child.type !== "comment");

function unwrap(node) {
  const annotations = [];
  while (yamlWrappers.has(node?.type)) {
    const parts = children(node);
    for (const part of parts) if (yamlAnnotations.has(part.type)) annotations.push(part.text);
    node = parts.find((part) => !yamlAnnotations.has(part.type));
  }
  return { node, annotations };
}

function mappingKey(key, grammar) {
  if (grammar === "json") return JSON.parse(key.text);
  const { node, annotations } = unwrap(key);
  if (annotations.length === 0) {
    if (node?.type === "plain_scalar" && node.namedChild(0)?.type === "string_scalar") return node.text;
    if (node?.type === "single_quote_scalar" && !/[\r\n]/.test(node.text)) {
      return node.text.slice(1, -1).replaceAll("''", "'");
    }
    if (node?.type === "double_quote_scalar" && !/[\\\r\n]/.test(node.text)) return node.text.slice(1, -1);
  }
  return { literal: key?.text ?? "null" };
}

function tomlKeyPart(node) {
  const { text } = node;
  if (node.type === "bare_key") return text;
  const content = text.slice(1, -1);
  if (text.startsWith("'")) return content;
  return content.replace(/\\([btnfr"\\]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/g, (_, escape) => {
    if (escape.length === 1) return tomlEscapes[escape];
    const point = Number.parseInt(escape.slice(1), 16);
    if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
      throw new SyntaxError("Invalid Unicode escape in TOML key.");
    }
    return String.fromCodePoint(point);
  });
}

function tomlKeyPath(key) {
  const path = [];
  const pending = [key];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === "dotted_key") pending.push(...node.namedChildren.reverse());
    else path.push(tomlKeyPart(node));
  }
  return path;
}

function tomlPair(site, path) {
  const [key, value] = children(site);
  return { site, value, path: [...path, ...tomlKeyPath(key)] };
}

function tomlDocumentEntries(root) {
  const positions = new Map();
  return children(root).map((site) => {
    if (!tomlTables.has(site.type)) return tomlPair(site, []);
    const keys = tomlKeyPath(site.firstNamedChild);
    const path = [];
    for (const [index, key] of keys.entries()) {
      path.push(key);
      const id = JSON.stringify(path);
      const previous = positions.get(id);
      if (index < keys.length - 1) {
        // A subtable belongs to the most recently declared element of its parent array.
        if (previous !== undefined) path.push(previous);
      } else if (site.type === "table_array_element") {
        const position = (previous ?? -1) + 1;
        positions.set(id, position);
        path.push(position);
      }
    }
    return { site, value: site, path };
  });
}

function pathName(path, prefix) {
  return path.reduce((name, part) => {
    if (typeof part === "string" && /^[a-zA-Z_][\w-]*$/.test(part)) return name ? `${name}.${part}` : part;
    return `${name}[${part.literal ?? JSON.stringify(part.stepName ?? part)}]`;
  }, prefix);
}

function workflowStepPositions(items) {
  const names = items.map((item) => {
    const { node } = unwrap(item);
    const pairs = node?.type === "block_mapping" || node?.type === "flow_mapping" ? children(node) : [];
    const fields = pairs.filter((pair) => mappingKey(pair.childForFieldName("key"), "yaml") === "name");
    if (fields.length !== 1) return undefined;
    const name = mappingKey(fields[0].childForFieldName("value"), "yaml");
    return typeof name === "string" && name.trim() ? name : undefined;
  });
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return names.map((name, index) => name !== undefined && counts.get(name) === 1 ? { stepName: name } : index);
}

export function collectConfigEntries(root, grammar, { namedWorkflowSteps = false } = {}) {
  const entries = new Map();
  const documents = grammar === "yaml" ? children(root).filter((node) => node.type === "document") : [root];
  for (const [index, document] of documents.entries()) {
    const prefix = documents.length > 1 ? `[doc ${index + 1}]` : "";
    const pending = grammar === "toml" ? tomlDocumentEntries(document).reverse() : [{
      value: children(document).find((child) => grammar === "json" || yamlWrappers.has(child.type)),
      path: [],
    }];
    while (pending.length) {
      const { site, value, path } = pending.pop();
      const { node, annotations } = unwrap(value);
      const mapping = mappings.has(node?.type);
      const sequence = sequences.has(node?.type);
      if (site) {
        const id = JSON.stringify([index, path]);
        const record = {
          name: pathName(path, prefix),
          line: site.startPosition.row + 1,
          lastLine: site.endPosition.row + (site.endPosition.column > 0 ? 1 : 0),
          // Compare a collection's own shape; descendant edits get their own rows.
          text: JSON.stringify([annotations, mapping ? "mapping" : sequence ? "sequence" : "scalar",
            mapping || sequence ? null : node?.text]),
        };
        if (!entries.has(id)) entries.set(id, []);
        entries.get(id).push(record);
      }
      if (mapping) {
        const pairs = node.type === "flow_pair" ? [node] : children(node);
        if (tomlTables.has(node.type)) pairs.shift();
        for (const pair of pairs.reverse()) {
          if (grammar === "toml") {
            pending.push(tomlPair(pair, path));
          } else {
            const key = pair.childForFieldName("key") ?? (pair.type === "flow_node" ? pair : null);
            pending.push({ site: pair, value: pair.childForFieldName("value"), path: [...path, mappingKey(key, grammar)] });
          }
        }
      } else if (sequence) {
        const items = children(node);
        const positions = namedWorkflowSteps && path.length === 3 && path[0] === "jobs" && path[2] === "steps"
          ? workflowStepPositions(items) : null;
        for (let position = items.length - 1; position >= 0; position--) {
          pending.push({ site: items[position], value: items[position], path: [...path, positions?.[position] ?? position] });
        }
      }
    }
  }
  return entries;
}
