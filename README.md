# PR change overview

From the pull request's **Checks**, open the **PR change overview** workflow
run and select **Summary** to see:

- Counts of changed files, plus added, modified, and removed functions and
  configuration entries.
- One directory tree with collapsible folders. Changed files, functions, and
  config paths use compact status symbols: `+` added, `~` modified, `−` removed.
  File names have a separate source link, and line numbers link to the
  available before and after definitions or values.
- **Diff** sections you can open without leaving the summary. File previews
  show the Git patch; function and config previews show the hunks that touch
  that entry. Binary files don't have a text preview.
- Notes on files without tracked changes, grammars that only check syntax,
  unsupported file types, binary files, and syntax errors.

The job compares the PR head with its Git merge base, so changes made only on
the base branch do not show up. Grammars load on demand by file extension or
recognized filename, such as `Dockerfile` or `Makefile`. The pinned
`tree-sitter-wasm` npm catalog includes 105 grammars, installed locally
without a native build or per-PR downloads.

- **Functions:** JavaScript (including JSX), TypeScript (including TSX), Python,
  Bash, C++ (including common header extensions), and Rust have dedicated
  extraction. Other grammars, such as C, C#, Go, Java, Lua, PHP, Ruby, and Scala,
  use the catalog's function and method tags where available. Names include
  recognized enclosing scopes; overloads with the same qualified name are grouped.
- **Config entries:** JSON (`.json`) and YAML (`.yaml`, `.yml`). Keys and array
  entries appear as paths such as `jobs.build.steps[0].run`. Array positions
  are compared by index; YAML aliases are not expanded.
- **File-level diffs:** Grammars without usable function tags or dedicated
  extraction, such as Markdown and Dockerfile, still get file-level diffs.

This is a source comparison, not a semantic one. For example, renaming a
function is shown as removing one name and adding another.

Sources larger than 2 MiB per revision are listed at file level. Large diff
previews are shortened, and GitHub's 1 MiB summary limit can omit previews
before it omits tree entries. The summary links to the full PR diff. The
workflow needs no write permissions or PR comments.

## Run locally

### HTML preview from a PR URL

From this directory with Node.js 22 or newer, Git, and the GitHub CLI:

```sh
npm ci --ignore-scripts
npm run preview -- https://github.com/m42e/gh-pr-overview/pull/PR_NUMBER
```

Sign in first with `gh auth login` if needed. Use
`github.com` for GitHub.com pull requests. The command prints the path to
`m42e-gh-pr-overview-pr-PR_NUMBER.html`. Open it in a browser and click **Diff** beside a file,
function, or config entry to see its patch in a popup. No local checkout of
the PR is needed.

To choose a different output file, pass its path after the URL. Existing files
are not overwritten. The HTML embeds source excerpts, so treat it like the
original PR when sharing it.

### Markdown summary from local commits

With the dependencies installed and both commits available:

```sh
npm test
BASE_SHA="$(git rev-parse origin/main)" HEAD_SHA="$(git rev-parse HEAD)" npm run --silent overview
```

Set `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY` to include commit permalinks in
the local output.
