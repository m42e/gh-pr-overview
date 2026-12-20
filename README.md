# gh-pr-overview

From the pull request's **Checks**, open the **PR change overview** workflow
run and select **Summary** to see:

- Counts of changed files, plus added, modified, and removed functions,
  configuration entries, and Markdown sections.
- One directory tree with collapsible folders, and collapsible files when they
  list changed entries. Changes use compact status symbols: `+` added,
  `~` modified, `−` removed.
  File names have a separate source link.
- A diffstat for each file and tracked entry: added and removed line
  counts with a five-block bar of their ratio, like GitHub's (the HTML page
  shows only a thin, dim, fixed-width bar with removals left of additions and
  grey for the unfilled rest; hover for the counts). A changed line
  counts for the innermost entry that contains it, so edits in a nested
  function or subsection don't also count for the enclosing entry.
- **Diff** sections you can open without leaving the summary. File previews
  show the Git patch; entry previews show the hunks that touch
  that entry. Binary files don't have a text preview.
- Notes on files without tracked changes, grammars that only check syntax,
  unsupported file types, binary files, and syntax errors.

The job compares the PR head with its Git merge base, so changes made only on
the base branch do not show up. Grammars load on demand by file extension or
recognized filename, such as `Dockerfile` or `Makefile`. The pinned
`tree-sitter-wasm` npm catalog and supplemental npm packages provide 169
grammars, installed locally without a native build or per-PR downloads.

- **Functions:** JavaScript (including JSX), TypeScript (including TSX), Python,
  Bash, C++ (including common header extensions), and Rust have dedicated
  extraction. Other grammars, such as C, C#, Go, Java, Lua, PHP, Ruby, and Scala,
  use the catalog's function and method tags where available. Names include
  recognized enclosing scopes; overloads with the same qualified name are grouped.
- **Config entries:** JSON (`.json`), YAML (`.yaml`, `.yml`), and TOML (`.toml`).
  Keys and array entries appear as paths such as `jobs.build.steps[0].run`.
  Entries that contain no changed lines are left out, such as array items whose
  index only shifted because an item was inserted or removed before them.
  TOML tables and dotted keys contribute to the path, including arrays of tables
  such as `tool.uv.index[0].url`. Arrays are compared by index; YAML aliases
  are not expanded.
- **GitHub Actions workflow entries:** YAML files under `.github/workflows/`
  use a step's unique literal `name` within its job instead of its array index,
  for example `jobs.build.steps["Build app"].run`. Unnamed steps and steps
  with duplicate names keep their indexes. Other workflow keys are tracked
  like regular YAML configuration.
- **Markdown sections:** `.md` and `.markdown` documents are tracked by
  their `#` and underlined headings. Entries show the outline path, such as
  `Guide › Setup`. Changes before the first heading stay at file level, and
  headings inside code blocks, block quotes, and lists aren't outline entries.
- **File-level diffs:** Grammars without usable function tags or dedicated
  extraction still get file-level diffs. This includes the supplemental grammars
  such as Bicep, Jinja, Luau, SCSS, Starlark, and SystemVerilog.

This is a source comparison, not a semantic one. For example, renaming a
function or heading is shown as removing one name and adding another.

Sources larger than 2 MiB per revision are listed at file level. Large diff
previews are shortened, and GitHub's 1 MiB summary limit can omit previews
before it omits tree entries. The summary links to the full PR diff. The
workflow needs no write permissions or PR comments.

## Add a file plugin

[overview-plugins.mjs](./src/parsing/overview-plugins.mjs) registers the built-in function,
configuration, GitHub Actions workflow, and Markdown handlers. To try a plugin
without changing the defaults, create an isolated overview with
`createOverview({ plugins: [myPlugin] })` from
[src/overview.mjs](./src/overview.mjs). Use that instance for both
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

## Run locally

### HTML preview from a PR URL

This example shows the changed files and a selected function diff for
[`c222a7a`](https://github.com/m42e/gh-pr-overview/commit/c222a7a82fd6d7e120dc64f920126f12a18b2bb5)
in this repository.

![HTML preview with the change tree on the left and the highlighted workflowStepPositions diff on the right](./docs/overview-example.png)

Install dependencies from this directory with Node.js 22 or newer, npm, Git,
and the GitHub CLI:

```sh
npm ci --ignore-scripts --legacy-peer-deps
```

To install the local `gh` extension, run `gh extension install .` from a
checkout named `gh-pr-overview`. On Linux, if your checkout has a
different name, run the following from the checkout root. It links the whole
checkout, not the launcher file, and won't replace an existing link.

```sh
extension="$HOME/.local/share/gh-pr-overview"
mkdir -p "$HOME/.local/share" &&
  ln -sT "$(pwd -P)" "$extension" &&
  (cd "$extension" && gh extension install .)
```

If `gh pr-overview --help` already works, skip installation. Keep the
checkout and its symlink in place, and run the command from any directory:

```sh
gh pr-overview https://github.com/m42e/gh-pr-overview/pull/PR_NUMBER
```

Sign in first with `gh auth login` if needed. Use
`github.com` for GitHub.com pull requests. The command prints the path to
`m42e-gh-pr-overview-pr-PR_NUMBER.html`; open that file in a browser. Without the extension, run
`npm run preview -- https://github.com/m42e/gh-pr-overview/pull/PR_NUMBER` from the project
directory. Click a file or tracked entry name to highlight it in the tree
and show its patch in a popup or, on screens at least 1200 px wide, in a pane
beside the tree. An entry diff scrolls to its first highlighted line. It marks
the selected entry's changes with a blue edge and dims the surrounding lines.
The theme control beside the heading switches between light, system, and dark
appearance.
If a long patch would cut off that line, the preview starts at the entry's
change instead. The tree lists removed files and entries before additions
within the same folder or file.
Config entry highlights include changes to nested keys and array items within
the entry's source block. Full-file diffs are not dimmed.
Long entries stay on one line; scroll the tree sideways if they don't fit.
Files show a small file-type icon. When a PR touches more than one type, select
one or more types above the tree to show only those files. Aggregate counts
appear in the Markdown summary, not in the HTML preview.
No local checkout of the PR is needed.

To choose a different output file, pass its path after the URL. Both
`gh pr-overview` and `gh-pr-overview` replace an existing output file once the
new report is ready. A symlink at the output path is replaced in place.
`npm run preview` requires a new output path. The HTML embeds source excerpts,
so treat it like the original PR when sharing it.

### Standalone command

After `npm ci --ignore-scripts`, run `./gh-pr-overview` directly from the
checkout, or use its absolute path from another working directory. To install
`gh-pr-overview` on your PATH, run these commands from the checkout:

```sh
npm pack
npm install --global --ignore-scripts --legacy-peer-deps ./gh-pr-overview-0.1.0.tgz
```

```sh
gh-pr-overview --staged
gh-pr-overview https://github.com/m42e/gh-pr-overview/pull/PR_NUMBER report.html
```

Local reports require Node.js and Git. PR URLs also require an authenticated
GitHub CLI. Installing the GitHub CLI extension is optional.

### HTML preview of uncommitted changes

Run one of these from anywhere inside a Git working tree to review changes
that aren't committed yet:

```sh
gh pr-overview --local     # staged, unstaged, and untracked changes vs. HEAD
gh pr-overview --staged    # staged changes vs. HEAD, like git diff --staged
gh pr-overview --unstaged  # unstaged and untracked changes vs. the index
```

Like `git status`, untracked files count as added unless Git ignores them.
`--staged` and `--unstaged` need an index without merge conflicts; `--local`
still works during a conflicted merge. Before the first commit, `HEAD` is
treated as empty. The report has no source links, and the default output is
named after the repository and scope, such as `gh-pr-overview-staged-changes.html`. Pass
a different path after the option.

The comparison doesn't touch the repository. It uses a copy of the index and
writes snapshot objects to a temporary object store that is deleted afterward.
With `npm run preview -- --staged`, the working tree is the directory you ran
`npm` from, not the project directory.

### Markdown summary from local commits or changes

With the dependencies installed and both commits available:

```sh
npm test
BASE_SHA="$(git rev-parse origin/main)" HEAD_SHA="$(git rev-parse HEAD)" npm run --silent overview
```

Set `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY` to include commit permalinks in
the local output.

For uncommitted changes, pass `--local`, `--staged`, or `--unstaged` instead of
setting the commits, for example
`npm --prefix path/to/gh-pr-overview run --silent overview -- --staged`.

### Regenerate the README screenshot

After installing the project dependencies, install Playwright's Chromium once
and run the screenshot script:

```sh
npx playwright install chromium
npm run screenshot
```

The script compares commit `c222a7a` with its first parent, opens the
`workflowStepPositions` diff, and replaces `docs/overview-example.png`.
To preview another local commit with a parent, choose an output path:

```sh
npm run screenshot -- HEAD --output /tmp/overview.png
```

For another commit, the script opens the first available diff by default.
Pass `--entry 'path/to/file · entryName'` to select an entry or
`--entry 'path/to/file'` to select the full file diff.

## Source layout

- [src/cli](./src/cli) handles command arguments, PR URLs, and report output.
- [src/analysis](./src/analysis) reads Git revisions and working-tree snapshots and attributes changes to tracked entries.
- [src/parsing](./src/parsing) loads Tree-sitter grammars and registers file plugins.
- [src/report](./src/report) renders Markdown summaries and standalone HTML previews.

## License

[MIT](./LICENSE) © 2026 Matthias Bilger.
