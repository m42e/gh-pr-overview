# PR change overview

From the pull request's **Checks**, open the **PR change overview** workflow
run and select **Summary** to see:

- Counts of changed files, plus added, modified, and removed functions,
  configuration entries, and Markdown sections.
- One directory tree with collapsible folders, and collapsible files when they
  list changed entries. Changes use compact status symbols: `+` added,
  `~` modified, `−` removed.
  File names have a separate source link.
- A diffstat for each file and tracked entry: added and removed line
  counts with a five-block bar of their ratio, like GitHub's. A changed line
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
  TOML tables and dotted keys contribute to the path, including arrays of tables
  such as `tool.uv.index[0].url`. Arrays are compared by index; YAML aliases
  are not expanded.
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

## Run locally

### HTML preview from a PR URL

Install dependencies from this directory with Node.js 22 or newer, npm, Git,
and the GitHub CLI:

```sh
npm ci --ignore-scripts --legacy-peer-deps
```

To install the local `gh` extension, run `gh extension install .` from a
checkout named `gh-pr-change-overview`. On Linux, if your checkout has a
different name, run the following from the checkout root. It links the whole
checkout, not the launcher file, and won't replace an existing link.

```sh
extension="$HOME/.local/share/gh-pr-change-overview"
mkdir -p "$HOME/.local/share" &&
  ln -sT "$(pwd -P)" "$extension" &&
  (cd "$extension" && gh extension install .)
```

If `gh pr-change-overview --help` already works, skip installation. Keep the
checkout and its symlink in place, and run the command from any directory:

```sh
gh pr-change-overview https://github.com/m42e/gh-pr-overview/pull/PR_NUMBER
```

Sign in first with `gh auth login` if needed. Use
`github.com` for GitHub.com pull requests. The command prints the path to
`m42e-gh-pr-overview-pr-PR_NUMBER.html`; open that file in a browser. Without the extension, run
`npm run preview -- https://github.com/m42e/gh-pr-overview/pull/PR_NUMBER` from the project
directory. Click a file or tracked entry name to highlight it in the tree
and show its patch in a popup or, on screens at least 1200 px wide, in a pane
beside the tree. An entry diff scrolls to its first highlighted line. It marks
the selected entry's changes with a blue edge and dims the surrounding lines.
Config entry highlights include changes to nested keys and array items within
the entry's source block. Full-file diffs are not dimmed.
Long entries stay on one line; scroll the tree sideways if they don't fit.
Files show a small file-type icon. When a PR touches more than one type, select
one or more types above the tree to show only those files.
No local checkout of the PR is needed.

To choose a different output file, pass its path after the URL. The `gh`
extension replaces an existing output file once the new report is ready.
If the output path is a symlink, it replaces the link, not its target.
`npm run preview` still refuses to overwrite. The HTML embeds source
excerpts, so treat it like the original PR when sharing it.

### Markdown summary from local commits

With the dependencies installed and both commits available:

```sh
npm test
BASE_SHA="$(git rev-parse origin/main)" HEAD_SHA="$(git rev-parse HEAD)" npm run --silent overview
```

Set `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY` to include commit permalinks in
the local output.
