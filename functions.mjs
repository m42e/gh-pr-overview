import treeSitter from "@vscode/tree-sitter-wasm";
import { collectConfigEntries } from "./config-entries.mjs";
import { grammarAsset, hasDedicatedFunctions, isConfigGrammar, tagQuerySource } from "./grammar-catalog.mjs";
import { collectMarkdownSections } from "./markdown-sections.mjs";

const { Language, Parser, Query } = treeSitter;
const languages = new Map();
let initialization;

const declarations = new Set([
  "function_definition", "function_declaration", "generator_function_declaration",
  "method_definition", "function_signature", "method_signature", "abstract_method_signature",
]);
const functionValues = new Set(["arrow_function", "function_expression", "generator_function"]);
const namedScopes = new Set([
  "class_definition", "class", "class_declaration", "abstract_class_declaration",
  "interface_declaration", "internal_module", "module",
]);
const bindings = new Map([
  ["variable_declarator", ["name", "value"]],
  ["assignment_expression", ["left", "right"]],
  ["pair", ["key", "value"]],
  ["field_definition", ["property", "value"]],
  ["public_field_definition", ["name", "value"]],
]);
const cppDeclarations = new Set(["declaration", "field_declaration"]);
const cppScopes = new Set(["namespace_definition", "class_specifier", "struct_specifier", "union_specifier"]);
const rustDeclarations = new Set(["function_item", "function_signature_item"]);

function binding(node) {
  while (node.parent?.type === "parenthesized_expression") node = node.parent;
  const parent = node.parent;
  const fields = bindings.get(parent?.type);
  if (!fields) return null;
  const [nameField, valueField] = fields;
  if (parent.childForFieldName(valueField)?.id !== node.id) return null;
  const name = parent.childForFieldName(nameField);
  if (!name || (parent.type === "variable_declarator" && name.type !== "identifier")) return null;
  return { name: name.text, node: parent };
}

function cppInnerDeclarator(node) {
  const wrapper = node.type === "parenthesized_declarator" || node.type === "reference_declarator" || node.type === "attributed_declarator";
  return node.childForFieldName("declarator") ?? (wrapper ? node.namedChild(0) : null);
}

function cppName(node, isFunction) {
  if (node.type === "qualified_identifier") {
    const inner = node.childForFieldName("name");
    const name = inner && cppName(inner, isFunction);
    return name && `${node.childForFieldName("scope")?.text ?? ""}::${name}`;
  }
  if (node.type === "operator_cast") {
    for (let declarator = node.childForFieldName("declarator"); declarator; declarator = cppInnerDeclarator(declarator)) {
      const parameters = declarator.childForFieldName("parameters");
      if (parameters) return node.text.slice(0, parameters.startIndex - node.startIndex).trimEnd();
    }
  }
  return isFunction ? node.text : null;
}

function cppFunctionName(node) {
  let binding;
  while (node) {
    const inner = cppInnerDeclarator(node);
    if (!inner || node.type === "operator_cast") return cppName(node, binding === "function_declarator");
    // The declarator closest to the name distinguishes a function from a pointer-to-function variable.
    if (node.type !== "parenthesized_declarator" && node.type !== "attributed_declarator") binding = node.type;
    node = inner;
  }
  return null;
}

function cppDefinition(node, source) {
  const parent = node.parent;
  const hasBody = node.type === "function_definition";
  if (!hasBody && !cppDeclarations.has(parent?.type)) return null;
  const declaration = hasBody ? node : parent;
  const declarator = hasBody ? node.childForFieldName("declarator") : node;
  const name = cppFunctionName(declarator);
  if (!name) return null;
  if (!hasBody) {
    const parts = parent.childrenForFieldName("declarator");
    if (!parts.some((part) => part.id === node.id)) return null;
    if (parts.length > 1) {
      return { name, node, context: parent, prefix: source.slice(parent.startIndex, parts[0].startIndex) };
    }
  }
  const outer = declaration.parent;
  return { name, node: outer?.type === "template_declaration" ? outer : declaration };
}

function definition(node, grammar, source) {
  if (grammar === "cpp") return cppDefinition(node, source);
  if (grammar === "rust") {
    if (!rustDeclarations.has(node.type)) return null;
    const name = node.childForFieldName("name")?.text;
    if (!name) return null;
    let start = node;
    while (start.previousNamedSibling?.type === "attribute_item") start = start.previousNamedSibling;
    return { name, node, start };
  }
  if (functionValues.has(node.type)) {
    const bound = binding(node);
    if (bound) return bound;
  } else if (!declarations.has(node.type)) {
    return null;
  }
  const name = node.childForFieldName("name")?.text;
  if (!name) return null;
  const parent = node.parent;
  return {
    name,
    node: parent?.type === "decorated_definition" || parent?.type === "export_statement" ? parent : node,
  };
}

function cppScopeName(node) {
  if (node?.type !== "nested_namespace_specifier") return node?.text;
  return node.namedChildren.filter((child) => child.type !== "comment").map(cppScopeName).join("::");
}

function scopeName(node, grammar) {
  if (grammar === "cpp") {
    if (cppScopes.has(node.type)) {
      return cppScopeName(node.childForFieldName("name")) ?? (node.type === "namespace_definition" ? "(anonymous namespace)" : null);
    }
    return null;
  }
  if (grammar === "rust") {
    if (node.type === "mod_item" || node.type === "trait_item") return node.childForFieldName("name")?.text;
    if (node.type === "impl_item") {
      const target = node.childForFieldName("type")?.text;
      const trait = node.childForFieldName("trait")?.text;
      return target && trait ? `<${target} as ${trait}>` : target;
    }
    return null;
  }
  if (node.type === "object") return binding(node)?.name;
  if (namedScopes.has(node.type)) return node.childForFieldName("name")?.text ?? binding(node)?.name;
  return null;
}

function extendScope(scope, name, grammar) {
  if (!name) return scope;
  if (grammar === "cpp") {
    if (name.startsWith("::")) return [name.slice(2)];
    if (scope.length && name.startsWith(`${scope.join("::")}::`)) return [name];
  }
  return [...scope, name];
}

const functionTags = new Set(["definition.function", "definition.method"]);
const scopeTags = new Set([
  "definition.class", "definition.module", "definition.namespace", "definition.interface",
  "definition.trait", "definition.struct", "definition.enum",
]);

function goReceiver(node) {
  let type = node.childForFieldName("receiver")?.firstNamedChild?.childForFieldName("type");
  if (type?.type === "pointer_type") type = type.firstNamedChild;
  if (type?.type === "generic_type") type = type.childForFieldName("type");
  return type?.text;
}

function namedTags(query, root, grammar) {
  const functions = new Map();
  const scopes = new Map();
  for (const { captures } of query.matches(root)) {
    const definition = captures.find(({ name }) => functionTags.has(name) || scopeTags.has(name));
    if (!definition) continue;
    const identifier = captures.find(({ name }) => name === "name");
    if (!identifier) continue;
    const { node } = definition;
    const name = identifier.node.text;
    if (functionTags.has(definition.name)) {
      const receiver = grammar === "go" ? goReceiver(node) : undefined;
      functions.set(node.id, { name: receiver ? `${receiver}.${name}` : name, node });
    } else {
      scopes.set(node.id, name);
    }
  }
  return { functions, scopes };
}

function collectFunctions(root, source, grammar, tags) {
  const functions = new Map();
  const separator = grammar === "cpp" || grammar === "rust" ? "::" : ".";
  const pending = [{ node: root, scope: [], owner: null }];
  while (pending.length) {
    const { node, scope, owner } = pending.pop();
    const fn = tags ? tags.functions.get(node.id) : definition(node, grammar, source);
    const scopeLabel = tags ? tags.scopes.get(node.id) : scopeName(node, grammar);
    const childScope = extendScope(scope, fn?.name ?? scopeLabel, grammar);
    let childOwner = owner;
    if (fn) {
      const start = fn.start ?? fn.node;
      childOwner = {
        name: childScope.join(separator),
        line: start.startPosition.row + 1,
        firstLine: (fn.context ?? start).startPosition.row + 1,
        lastLine: fn.node.endPosition.row + (fn.node.endPosition.column > 0 ? 1 : 0),
        start: start.startIndex,
        end: fn.node.endIndex,
        prefix: fn.prefix ?? "",
        nested: [],
      };
      owner?.nested.push(childOwner);
      const key = grammar === "cpp" ? childOwner.name : JSON.stringify(childScope);
      if (!functions.has(key)) functions.set(key, []);
      functions.get(key).push(childOwner);
    }
    for (const child of node.namedChildren.reverse()) {
      pending.push({ node: child, scope: childScope, owner: childOwner });
    }
  }

  for (const [key, definitions] of functions) {
    functions.set(key, definitions.map(({ name, line, firstLine, lastLine, start, end, prefix, nested }) => {
      // A body edit in a named nested function should not also mark its enclosing function modified.
      const fragments = [prefix];
      for (const child of nested) {
        fragments.push(source.slice(start, child.start));
        start = child.end;
      }
      fragments.push(source.slice(start, end));
      return { name, line, firstLine, lastLine, text: fragments.join("") };
    }));
  }
  return functions;
}

export async function createEntryParser() {
  await (initialization ??= Parser.init());
  const parser = new Parser();
  const queries = new Map();
  return {
    async parse(source, grammar) {
      if (grammar === "json") {
        try {
          JSON.parse(source);
        } catch (error) {
          if (error instanceof SyntaxError) return null;
          throw error;
        }
      }
      if (!languages.has(grammar)) {
        languages.set(grammar, Language.load(grammarAsset(grammar)));
      }
      const language = await languages.get(grammar);
      parser.setLanguage(language);
      // The Markdown grammar expects a line ending even after the last heading.
      const input = grammar === "markdown" && !source.endsWith("\n") ? `${source}\n` : source;
      const tree = parser.parse(input);
      if (!tree) throw new Error(`Tree-sitter did not return a ${grammar} syntax tree.`);
      try {
        const { rootNode } = tree;
        if (rootNode.hasError) return null;
        if (isConfigGrammar(grammar)) return { entries: collectConfigEntries(rootNode, grammar), tracksEntries: true };
        if (grammar === "markdown") return { entries: collectMarkdownSections(rootNode, source), tracksEntries: true };
        if (hasDedicatedFunctions(grammar)) return { entries: collectFunctions(rootNode, source, grammar), tracksEntries: true };
        if (!queries.has(grammar)) {
          const tags = tagQuerySource(grammar);
          queries.set(grammar, tags ? new Query(language, tags) : null);
        }
        const query = queries.get(grammar);
        const entries = query ? collectFunctions(rootNode, source, grammar, namedTags(query, rootNode, grammar)) : new Map();
        return { entries, tracksEntries: Boolean(query) };
      } catch (error) {
        if (grammar === "toml" && error instanceof SyntaxError) return null;
        throw error;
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

export function compareEntries(before, after) {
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
    });
  }
  return changes;
}
