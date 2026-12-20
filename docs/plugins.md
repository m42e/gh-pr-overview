# File plugins

Pass a trusted installed package or local file to any command. Repeat
`--plugin` in priority order. Plugins run with your Node process permissions.
Only resolve packages from a trusted working directory. When reviewing an
untrusted checkout, use an absolute path to a trusted plugin outside it.

```sh
gh pr-overview --local --plugin @example/tasks
gh-pr-overview --staged --plugin ./tasks.mjs report.html
npm run overview -- --local --plugin ./tasks.mjs
```

## Write a package

Save this example as `tasks.mjs`. For a package, set
`"exports": "./tasks.mjs"` in its package.json and install it in the
directory where you invoke the command. The CLI uses Node's
`require.resolve` from that directory, then dynamically imports the entry
point. Export one plugin as the default, as named exports, or via
`module.exports`.

```js
export const id = "tasks";
export const label = "Tasks";
export const matches = ({ path }) => path.endsWith(".tasks");

export function collect({ source }) {
  const entries = new Map();
  for (const [index, text] of source.split(/\r?\n/).entries()) {
    const name = text.split(":")[0].trim();
    if (!name) continue;
    if (!entries.has(name)) entries.set(name, []);
    entries.get(name).push({ name, text, line: index + 1, lastLine: index + 1 });
  }
  return entries;
}
```

In a `.tasks` file, changing `build: pending` to `build: done` modifies
the entry named `build`.

## JavaScript API and hooks

[overview-plugins.mjs](../src/parsing/overview-plugins.mjs) registers the built-in function,
configuration, GitHub Actions workflow, and Markdown handlers. To try a plugin
without changing the defaults, create an isolated overview with
`createOverview({ plugins: [myPlugin] })` from
[src/overview.mjs](../src/overview.mjs). Use that instance for both
analysis (`findChanges` or `findLocalChanges`) and rendering
(`renderOverview` or `renderHtmlOverview`). Plugins are explicit, trusted
JavaScript code; they are not discovered in the repo being analyzed.

- Set a unique `id` for the entries field in the result and a `label` for its
  summary count.
- `matches({ path, grammar, kind, side })` selects a plugin for each available
  revision. `path` is relative to the repository root, `grammar` may be
  undefined, `kind` is the Git action (`Added`, `Modified`, `Removed`,
  `Renamed`, or `Type changed`), and `side` is `before` or `after`. The first
  matching custom plugin wins; otherwise the built-ins handle the revision.
- `collect({ path, grammar, kind, side, source, parse })` returns a `Map` from
  stable entry IDs to arrays of `{ name, text, line, lastLine }` records.
  `text` is what the overview compares; lines are 1-based and inclusive.
  Plugins can use the source directly or return
  `parse(source, grammar, (root) => entries)` to use the shared Tree-sitter
  parser. Return `null` for a syntax error or `{ note: "..." }` for a
  file-level diff without entries.
- Optionally return plain-text metadata from `describeFile(context)`. It runs
  once for the after revision (before for a deletion) and also receives the
  assembled `file` result. `source` can be undefined for files that are not
  read, such as content-identical moves. Both reports show the description
  beside the filename.
- Optionally provide `scopeEnd(name)` to split the dimmed scope prefix from
  the rest of the entry name in HTML, `highlightDescendants` to include nested
  changes in the focused diff without counting them, or `emptyNote` to
  explain why a matched file has no tracked changes.
