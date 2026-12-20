import treeSitter from "@vscode/tree-sitter-wasm";
import { grammarAsset, tagQuerySource } from "./grammar-catalog.mjs";

const { Language, Parser, Query } = treeSitter;
const languages = new Map();
let initialization;

export async function createEntryParser() {
  await (initialization ??= Parser.init());
  const parser = new Parser();
  const queries = new Map();
  return {
    async parse(source, grammar, visit) {
      if (!languages.has(grammar)) {
        languages.set(grammar, Language.load(grammarAsset(grammar)));
      }
      const language = await languages.get(grammar);
      parser.setLanguage(language);
      const tree = parser.parse(source);
      if (!tree) throw new Error(`Tree-sitter did not return a ${grammar} syntax tree.`);
      try {
        const { rootNode } = tree;
        if (rootNode.hasError) return null;
        const tagQuery = () => {
          if (!queries.has(grammar)) {
            const tags = tagQuerySource(grammar);
            queries.set(grammar, tags ? new Query(language, tags) : null);
          }
          return queries.get(grammar);
        };
        return await visit(rootNode, tagQuery);
      } finally {
        tree.delete();
      }
    },
    delete() {
      for (const query of queries.values()) query?.delete();
      parser.delete();
    },
  };
}

export function compareEntries(before, after, includeFullSource) {
  const changes = [];
  for (const key of new Set([...after.keys(), ...before.keys()])) {
    const previous = before.get(key) ?? [];
    const current = after.get(key) ?? [];
    const mismatch = previous.findIndex(({ text }, index) => text !== current[index]?.text);
    if (mismatch === -1 && previous.length === current.length) continue;
    const index = mismatch === -1 ? previous.length : mismatch;
    changes.push({
      name: (current[0] ?? previous[0]).name,
      kind: previous.length === 0 ? "Added" : current.length === 0 ? "Removed" : "Modified",
      before: (previous[index] ?? previous[0])?.line,
      after: (current[index] ?? current[0])?.line,
      beforeRanges: previous.map(({ line, firstLine, lastLine }) => [firstLine ?? line, lastLine]),
      afterRanges: current.map(({ line, firstLine, lastLine }) => [firstLine ?? line, lastLine]),
      ...(includeFullSource && {
        fullSource: (current.length ? current : previous).map(({ fullSource }) => fullSource),
      }),
    });
  }
  return changes;
}
