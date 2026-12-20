# gh-pr-overview

![HTML preview of a pull request](./docs/overview-example.png)

Once the [GitHub Action](#github-action) runs, open the pull request's **Checks**, choose the **PR change overview** workflow
run and select **Summary** to see:

- Counts of changed files and tracked entries.
- A collapsible file tree with change markers and source links.
- Added and removed line counts for each file and entry.
- File and entry diffs, with changed lines highlighted.
- Notes for unsupported files, syntax errors, and files without tracked changes.

The job compares the PR head with its Git merge base, so changes made only on
the base branch do not show up. File extensions and recognized filenames select
the matching Tree-sitter grammar.

- **Functions:** Dedicated extraction for JavaScript, TypeScript, Python, Bash,
  C++, and Rust; other grammars use function tags where available. Names include
  enclosing scopes, and overloads are grouped.
- **Config entries:** JSON, YAML, and TOML keys and array items are tracked by
  path. Unchanged entries are omitted; arrays compare by index and YAML aliases
  aren't expanded.
- **GitHub Actions:** Workflow steps use unique names within each job; unnamed
  or duplicate names use array indexes. Other keys follow regular YAML tracking.
- **Markdown sections:** `.md` and `.markdown` headings are tracked by outline
  path. Content before the first heading stays at file level.
- **File-level diffs:** Files without supported entry extraction still show a
  file diff, including Bicep, Jinja, Luau, SCSS, Starlark, and SystemVerilog.

This is a source comparison, not a semantic one. For example, renaming a
function or heading is shown as removing one name and adding another.

Sources larger than 2 MiB per revision are listed at file level. Large diff
previews are shortened, and GitHub's 1 MiB summary limit can omit previews
before it omits tree entries. The summary links to the full PR diff. The
workflow needs no write permissions or PR comments.

## GitHub Action

Save this workflow as `.github/workflows/pr-change-overview.yml` in your repository.

```yaml
name: PR change overview

on: pull_request

permissions:
  contents: read

jobs:
  overview:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: m42e/gh-pr-overview@main
```

The action reads the base and head commits from the pull request event.
Full history lets Git find their merge base. The action sets up Node.js 24
and installs its own dependencies. For a fixed version, replace `main`
with a reviewed commit SHA.

## File plugins

[Use or write a file plugin](./docs/plugins.md) to track additional file types with `--plugin`.

## Run locally

### HTML preview from a PR URL

This example shows the changed files and a selected function diff for
[`c222a7a`](https://github.com/m42e/gh-pr-overview/commit/c222a7a82fd6d7e120dc64f920126f12a18b2bb5)
in this repository.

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
