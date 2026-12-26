import { collectConfigEntries } from "./collectors/config-entries.mjs";
import { collectFunctionEntries } from "./collectors/functions.mjs";
import { collectMarkdownSections } from "./collectors/markdown-sections.mjs";

// Separators inside brackets, such as computed keys, don't end an enclosing scope.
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
    if (depth > 0 && name[index] === '"' && separators.includes("[")) {
      while (++index < name.length && name[index] !== '"') {
        if (name[index] === "\\") index++;
      }
      continue;
    }
    if ("([{".includes(name[index])) depth++;
    else if (")]}".includes(name[index])) depth = Math.max(0, depth - 1);
  }
  return end < name.length ? end : 0;
}

const functions = {
  id: "functions",
  label: "Named functions",
  showEmptyCount: true,
  includeFullSource: true,
  matches: ({ grammar }) => grammar !== undefined,
  collect({ source, grammar, parse }) {
    return parse(source, grammar, (root, tagQuery) =>
      collectFunctionEntries(root, source, grammar, tagQuery) ??
        { note: "Parsed successfully; this grammar has no function tracking." },
    );
  },
  scopeEnd: (name) => scopeEnd(name, [".", "::"]),
  emptyNote: "No named function changes detected.",
};

const config = {
  id: "configEntries",
  label: "Config entries",
  matches: ({ grammar }) => ["json", "yaml", "toml"].includes(grammar),
  collect({ source, grammar, parse }) {
    if (grammar === "json") {
      try {
        JSON.parse(source);
      } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
      }
    }
    return parse(source, grammar, (root) => {
      try {
        return collectConfigEntries(root, grammar);
      } catch (error) {
        if (grammar === "toml" && error instanceof SyntaxError) return null;
        throw error;
      }
    });
  },
  scopeEnd: (name) => scopeEnd(name, [".", "["]),
  orderByPatch: true,
  highlightDescendants: true,
  emptyNote: "No configuration entry changes detected.",
};

const workflow = {
  ...config,
  id: "workflowEntries",
  label: "Workflow entries",
  matches: ({ path, grammar }) => grammar === "yaml" && /^\.github\/workflows\/[^/]+$/.test(path),
  collect: ({ source, grammar, parse }) => parse(source, grammar, (root) =>
    collectConfigEntries(root, grammar, { namedWorkflowSteps: true }),
  ),
};

const markdown = {
  id: "markdownSections",
  label: "Markdown sections",
  matches: ({ grammar }) => grammar === "markdown",
  collect({ source, grammar, parse }) {
    // The grammar expects a line ending even after the last heading.
    const input = source.endsWith("\n") ? source : `${source}\n`;
    return parse(input, grammar, (root) => collectMarkdownSections(root, source));
  },
  scopeEnd(name) {
    const separator = " › ";
    const index = name.lastIndexOf(separator);
    return index < 0 ? 0 : index + separator.length;
  },
  emptyNote: "No Markdown section changes detected.",
};

const builtIns = [functions, config, workflow, markdown];

export function createPluginRegistry(plugins) {
  const inDisplayOrder = [...builtIns, ...plugins];
  const inMatchOrder = [...plugins, ...builtIns.toReversed()];
  const ids = new Set(["kind", "before", "after", "diff", "note", "description"]);
  for (const { id, label, matches, collect } of inDisplayOrder) {
    if (typeof id !== "string" || !id.trim() || ids.has(id) || Object.hasOwn(Object.prototype, id)) {
      throw new TypeError(`Invalid or duplicate overview plugin id: ${id}`);
    }
    if (typeof label !== "string" || !label.trim() || typeof matches !== "function" || typeof collect !== "function") {
      throw new TypeError(`Overview plugin ${id} needs a label, matches hook, and collect hook.`);
    }
    ids.add(id);
  }
  return {
    plugins: inDisplayOrder,
    select: (context) => inMatchOrder.find((plugin) => plugin.matches(context)),
  };
}
