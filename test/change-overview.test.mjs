import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createOverview, findChanges, findLocalChanges, renderHtmlOverview, renderOverview } from "../change-overview.mjs";

function repository(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pr-change-overview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "base");
  git("config", "core.autocrlf", "false");
  return {
    root,
    git,
    write(path, source) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, source);
    },
    commit() {
      git("add", "-f", "-A");
      git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
      return git("rev-parse", "HEAD");
    },
  };
}

test("compares the merge base and attributes changes to the most specific named function", async (t) => {
  const { root, git, write, commit } = repository(t);
  const source = (nested, sibling) => `// \u{1F333}
export class Primary {
  run() {
    function nested() {
      return ${nested};
    }
    return nested();
  }
}
class Secondary { run() { return ${sibling}; } }
`;
  write("src/service.mjs", `${source(1, 1)}function gone() {}\nconst stable = () => 42;\n`);
  const ancestor = commit();
  git("switch", "-qc", "topic");
  write("src/service.mjs", `\n${source(2, 1)}const stable = () => 42;\nconst added = ((value) => value);\n`);
  const head = commit();
  git("switch", "-q", "base");
  write("src/service.mjs", `${source(1, 3)}function gone() {}\nconst stable = () => 42;\n`);
  write("base-only.js", "function onBase() {}\n");
  const base = commit();

  const files = await findChanges(base, head, join(root, "src"));
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(file.before.revision, ancestor);
  assert.equal(file.after.path, "src/service.mjs");
  assert.deepEqual(file.functions.map(({ diff, ...fn }) => fn), [
    { name: "Primary.run.nested", kind: "Modified", before: 4, after: 5 },
    { name: "added", kind: "Added", before: undefined, after: 13 },
    { name: "gone", kind: "Removed", before: 11, after: undefined },
  ]);
  assert.match(file.functions[0].diff.text, /^-      return 1;\n\+      return 2;/m);
  assert.doesNotMatch(file.diff.text, /return 3|base-only/);
});

test("recognizes decorated methods, overloads, TSX bindings, and Bash functions across file changes", async (t) => {
  const { root, git, write, commit } = repository(t);
  const python = (decorator) => `class Worker:
    @metrics.${decorator}
    def run(self, value):
        return value.strip()

def unchanged(value):
    return value
`;
  const typescript = (overload) => `namespace Work {
  export function run(value: string): string;
${overload}  export function run(value: unknown): unknown { return value; }
}
`;
  write("src/old worker.py", python("record"));
  write("src/work.mts", typescript(""));
  write("src/run.sh", "run_job() { printf '%s\\n' running; }\n");
  const base = commit();
  git("mv", "--", "src/old worker.py", "src/new worker.py");
  write("src/new worker.py", python("trace"));
  write("src/work.mts", typescript("  export function run(value: number): number;\n"));
  write("src/widget.tsx", "export const Widget = () => <button/>;\n");
  git("rm", "--", "src/run.sh");
  const head = commit();

  const files = await findChanges(base, head, root);
  assert.deepEqual(files.map(({ kind, before, after, functions }) => [
    kind, before?.path, after?.path, functions.map((fn) => [fn.kind, fn.name, fn.before, fn.after]),
  ]), [
    ["Renamed", "src/old worker.py", "src/new worker.py", [["Modified", "Worker.run", 2, 2]]],
    ["Removed", "src/run.sh", undefined, [["Removed", "run_job", 1, undefined]]],
    ["Added", undefined, "src/widget.tsx", [["Added", "Widget", undefined, 1]]],
    ["Modified", "src/work.mts", "src/work.mts", [["Modified", "Work.run", 3, 3]]],
  ]);

  const renamed = files.find(({ kind }) => kind === "Renamed");
  assert.match(renamed.functions[0].diff.text, /^-    @metrics\.record\n\+    @metrics\.trace$/m);
});

test("qualifies C++ routines and Rust trait implementations without mixing them with nearby names", async (t) => {
  const { root, write, commit } = repository(t);
  const cpp = (returnValue, conversion) => `namespace infra {
struct Worker {
  int run() const;
  explicit operator bool() const { return ${conversion}; }
};
}
int infra::Worker::run() const { return ${returnValue}; }
`;
  const header = (argument, pointer, resultType) => `namespace infra :: core {
struct Worker {
  int first(), second(${argument} value);
  int (*callback)(${pointer});
  ${resultType}
    size(), count();
};
}
`;
  const rust = (attribute, nested) => `mod services {
  trait Run { fn run(&self) -> u32; }
  struct Worker;
  impl Worker { fn run(&self) -> u32 { 1 } }
  impl Run for Worker {
    #[${attribute}]
    fn run(&self) -> u32 { 2 }
  }
  fn outer() {
    fn inner() -> u32 { ${nested} }
  }
}
`;
  write("worker.cpp", cpp(1, "true"));
  write("worker.hpp", header("short", "float", "short"));
  write("worker.rs", rust("inline", 3));
  const base = commit();
  write("worker.cpp", cpp(2, "false"));
  write("worker.hpp", header("int", "double", "int"));
  write("worker.rs", rust("inline(always)", 4));
  const head = commit();

  const files = await findChanges(base, head, root);
  assert.deepEqual(files.map(({ after, functions }) => [after.path,
    functions.map(({ name, kind, before, after }) => [name, kind, before, after]),
  ]), [
    ["worker.cpp", [
      ["infra::Worker::run", "Modified", 7, 7],
      ["infra::Worker::operator bool", "Modified", 4, 4],
    ]],
    ["worker.hpp", [
      ["infra::core::Worker::second", "Modified", 3, 3],
      ["infra::core::Worker::size", "Modified", 6, 6],
      ["infra::core::Worker::count", "Modified", 6, 6],
    ]],
    ["worker.rs", [
      ["services::<Worker as Run>::run", "Modified", 6, 6],
      ["services::outer::inner", "Modified", 10, 10],
    ]],
  ]);
  assert.match(files[0].functions[0].diff.text, /^\+int infra::Worker::run\(\) const \{ return 2; \}$/m);
  assert.match(files[1].functions[2].diff.text, /^-  short\n[\s\S]*^\+  int$/m);
  assert.match(files[2].functions[0].diff.text, /^\+    #\[inline\(always\)\]$/m);
});

test("reports nested JSON and YAML paths separately from functions, with source lines and diffs", async (t) => {
  const { root, write, commit } = repository(t);
  const json = (host, enabled, extra) => `{
  "server": {
    "host.name": "${host}",
    "targets": [${enabled}],
    ${extra}
  }
}
`;
  const yaml = (key, command, port) => `jobs:
  ${key}:
    steps:
      - run: |
          echo ${command}
---
server: {port: ${port}}
`;
  write("app.json", json("local", false, '"obsolete": 1'));
  write("build.yml", yaml("'build'", "old", 3000));
  const base = commit();
  write("app.json", json("remote", true, '"required": 2'));
  write("build.yml", yaml("build", "new", 4000));
  const head = commit();

  const files = await findChanges(base, head, root);
  assert.ok(files.every(({ functions }) => functions.length === 0));
  assert.deepEqual(files.map(({ after, configEntries }) => [after.path,
    configEntries.map(({ name, kind, before, after }) => [name, kind, before, after]),
  ]), [
    ["app.json", [
      ['server["host.name"]', "Modified", 3, 3],
      ["server.targets[0]", "Modified", 4, 4],
      ["server.obsolete", "Removed", 5, undefined],
      ["server.required", "Added", undefined, 5],
    ]],
    ["build.yml", [
      ["[doc 1].jobs.build.steps[0].run", "Modified", 4, 4],
      ["[doc 2].server.port", "Modified", 7, 7],
    ]],
  ]);
  assert.match(files[1].configEntries[0].diff.text, /^\+          echo new$/m);
  const repositoryUrl = "https://git.example.invalid/example/project";
  const html = renderHtmlOverview(files, { repositoryUrl });

  assert.match(renderOverview(files), /Named functions: \*\*\+0 ~0 −0\*\* &middot; Config entries: \*\*\+1 ~4 −1\*\*/);
  assert.doesNotMatch(html, /<p><strong>\d+ files? changed<\/strong>/);
  assert.match(html, /aria-label="Diff: build\.yml · \[doc 1\]\.jobs\.build\.steps\[0\]\.run"/);
  assert.match(html, /<code><span class="scope">&#91;doc 1&#93;\.jobs\.build\.steps&#91;0&#93;\.<\/span>run<\/code>/);
  assert.ok(html.includes(`${repositoryUrl}/blob/${head}/build.yml"`));
});

test("tracks GitHub Actions steps by unique name and keeps indexes for other steps", async (t) => {
  const { root, write, commit } = repository(t);
  const path = ".github/workflows/build.yml";
  const workflow = (inserted, command) => `jobs:
  build:
    steps:
${inserted}      - name: 'Build [app (debug)'
        run: echo ${command}
      - {name: Test, run: 'echo ${command}'}
      - uses: actions/checkout@v4
        with: {ref: '${command}'}
      - {name: Repeat, run: 'echo ${command}'}
      - {name: Repeat, run: echo unchanged}
`;
  write(path, workflow("", "old"));
  write("build.yml", workflow("", "old"));
  const base = commit();
  write(path, workflow("      - name: Prepare\n        run: echo prepare\n", "new"));
  write("build.yml", workflow("", "new"));
  const head = commit();

  const files = await findChanges(base, head, root);
  const changedWorkflow = files.find(({ after }) => after.path === path);
  const changes = new Map(changedWorkflow.workflowEntries.map(({ name, kind }) => [name, kind]));
  assert.equal(changes.get('jobs.build.steps["Prepare"].name'), "Added");
  assert.equal(changes.get('jobs.build.steps["Build [app (debug)"].run'), "Modified");
  assert.equal(changes.get('jobs.build.steps["Test"].run'), "Modified");
  assert.equal(changes.get("jobs.build.steps[3].with.ref"), "Added");
  assert.equal(changes.get("jobs.build.steps[2].with.ref"), "Removed");
  assert.equal(changes.get("jobs.build.steps[4].run"), "Modified");
  assert.ok(![...changes.keys()].some((name) => name.includes('["Repeat"]')));
  assert.ok(files.find(({ after }) => after.path === "build.yml").configEntries
    .some(({ name }) => name === "jobs.build.steps[0].run"));
  assert.match(renderHtmlOverview(files),
    /class="scope">jobs\.build\.steps&#91;&#34;Build &#91;app \(debug\)&#34;&#93;\.<\/span>run/);
});

test("orders configuration and workflow entries by patch position when entries are deleted and added", async (t) => {
  const { root, write, commit } = repository(t);
  const before = `jobs:
  publish-preview:
    concurrency:
      group: extension-preview-publish
      cancel-in-progress: true
    steps: []
`;
  const after = `jobs:
  publish-preview:
    timeout-minutes: 90
    permissions:
      contents: write
      actions: read
    steps: []
`;
  write("workflow.yml", before);
  write(".github/workflows/ci.yml", before);
  const base = commit();
  write("workflow.yml", after);
  write(".github/workflows/ci.yml", after);
  const head = commit();

  const files = new Map((await findChanges(base, head, root)).map((file) => [file.after.path, file]));
  const configNames = files.get("workflow.yml").configEntries.map(({ name }) => name);
  assert.ok(configNames.indexOf("jobs.publish-preview.concurrency") < configNames.indexOf("jobs.publish-preview.timeout-minutes"));
  const workflowNames = files.get(".github/workflows/ci.yml").workflowEntries.map(({ name }) => name);
  assert.ok(workflowNames.indexOf("jobs.publish-preview.concurrency") < workflowNames.indexOf("jobs.publish-preview.timeout-minutes"));
});

test("selects a plugin by path, grammar, and Git action and presents its entries in both reports", async (t) => {
  const { root, write, commit } = repository(t);
  const manifest = (title) => `${JSON.stringify({ title }, null, 2)}\n`;
  write("release/manifest.json", manifest("v1"));
  write("other/manifest.json", manifest("v1"));
  const base = commit();
  write("release/manifest.json", manifest("v2 <candidate> & notes"));
  write("other/manifest.json", manifest("v2"));
  write("release/added.json", manifest("new"));
  const head = commit();

  const overview = createOverview({ plugins: [{
    id: "releaseEntries",
    label: "Release entries",
    matches: ({ path, grammar, kind }) => path.startsWith("release/") && grammar === "json" && kind === "Modified",
    collect: ({ source, grammar, parse }) => parse(source, grammar, (root) => {
      const property = root.firstNamedChild.firstNamedChild;
      const line = property.startPosition.row + 1;
      return new Map([["title", [{ name: "Release.title", text: property.text, line, lastLine: line }]]]);
    }),
    describeFile: ({ source }) => source === undefined ? undefined : JSON.parse(source).title,
    scopeEnd: (name) => name.lastIndexOf(".") + 1,
  }] });
  const files = await overview.findChanges(base, head, root);
  const byPath = new Map(files.map((file) => [file.after.path, file]));
  const release = byPath.get("release/manifest.json");
  assert.deepEqual(release.configEntries, []);
  assert.deepEqual(release.releaseEntries.map(({ diff, ...entry }) => entry), [
    { name: "Release.title", kind: "Modified", before: 2, after: 2 },
  ]);
  assert.match(release.releaseEntries[0].diff.text, /^\+  "title": "v2 <candidate> & notes"$/m);
  for (const path of ["other/manifest.json", "release/added.json"]) {
    const file = byPath.get(path);
    assert.deepEqual(file.releaseEntries, []);
    assert.deepEqual(file.configEntries.map(({ name }) => name), ["title"]);
  }

  const markdown = overview.renderOverview(files);
  assert.match(markdown, /Release entries: \*\*\+0 ~1 −0\*\*/);
  assert.match(markdown, /<code>Release\.title<\/code>/);
  const html = overview.renderHtmlOverview(files);
  assert.match(html, /<span class="scope">Release\.<\/span>title/);
  for (const report of [markdown, html]) {
    assert.match(report, /<small><code>v2 &#60;candidate&#62; &#38; notes<\/code><\/small>/);
    assert.doesNotMatch(report, /<candidate>/);
  }
});

test("selects different plugins for each path of a local rename", async (t) => {
  const { root, git, write, commit } = repository(t);
  const manifest = (title) => `${JSON.stringify({ title, description: "unchanged context ".repeat(12) }, null, 2)}\n`;
  write("legacy.overview-fixture", manifest("old"));
  commit();
  git("mv", "legacy.overview-fixture", "settings.json");
  write("settings.json", manifest("new"));

  const overview = createOverview({ plugins: [{
    id: "legacyEntries",
    label: "Legacy entries",
    matches: ({ path, kind }) => path.endsWith(".overview-fixture") && kind === "Renamed",
    collect: ({ source }) => new Map([["title", [{
      name: "Legacy title", text: source.split("\n")[1], line: 2, lastLine: 2,
    }]]]),
  }] });
  const [file] = await overview.findLocalChanges("all", root);
  assert.equal(file.kind, "Renamed");
  assert.deepEqual(file.legacyEntries.map(({ name, kind, before, after }) => [name, kind, before, after]),
    [["Legacy title", "Removed", 2, undefined]]);
  assert.deepEqual(file.configEntries.map(({ name, kind, before, after }) => [name, kind, before, after]),
    [["title", "Added", undefined, 2]]);
});

test("compares staged, unstaged, and untracked changes without writing to the repository", async (t) => {
  const { root, git, write, commit } = repository(t);
  write(".gitignore", "ignored.js\n");
  write("src/app.js", "function keep() { return 1; }\nfunction staged() { return 1; }\nfunction unstaged() { return 1; }\n");
  commit();
  write("src/app.js", "function keep() { return 1; }\nfunction staged() { return 2; }\nfunction unstaged() { return 1; }\n");
  git("add", "src/app.js");
  write("src/app.js", "function keep() { return 1; }\nfunction staged() { return 2; }\nfunction unstaged() { return 2; }\n");
  write("src/new.js", "function fresh() {}\n");
  write("ignored.js", "function hidden() {}\n");
  // Once the second of staging has passed, only the index's mtime still marks the same-size edit as racy.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const state = () => [git("--no-optional-locks", "status", "--porcelain=v2", "--untracked-files=all"), git("count-objects", "-v"), readFileSync(join(root, ".git/index"))];
  const before = state();

  const summary = (files) => files.map((file) => [file.kind, file.after.path, file.functions.map(({ kind, name }) => `${kind} ${name}`)]);
  const cwd = join(root, "src");
  assert.deepEqual(summary(await findLocalChanges("staged", cwd)), [["Modified", "src/app.js", ["Modified staged"]]]);
  assert.deepEqual(summary(await findLocalChanges("unstaged", cwd)), [
    ["Modified", "src/app.js", ["Modified unstaged"]],
    ["Added", "src/new.js", ["Added fresh"]],
  ]);
  assert.deepEqual(summary(await findLocalChanges("all", cwd)), [
    ["Modified", "src/app.js", ["Modified staged", "Modified unstaged"]],
    ["Added", "src/new.js", ["Added fresh"]],
  ]);
  assert.deepEqual(state(), before);
  assert.match(renderOverview([], { scope: "staged" }), /^## Staged changes overview\n\nNo staged changes\.\n$/);
  await assert.rejects(findLocalChanges("everything", root), /Unknown local change scope/);
});

test("compares local changes before the first commit and rejects staged conflicts", async (t) => {
  const { root, git, write } = repository(t);
  write("first.js", "function first() {}\n");
  git("add", "first.js");
  assert.deepEqual((await findLocalChanges("staged", root)).map(({ kind, after }) => [kind, after.path]), [["Added", "first.js"]]);

  const { root: conflicted, git: run, write: edit, commit } = repository(t);
  edit("file.js", "function value() { return 0; }\n");
  commit();
  run("checkout", "-qb", "other");
  edit("file.js", "function value() { return 1; }\n");
  commit();
  run("checkout", "-q", "base");
  edit("file.js", "function value() { return 2; }\n");
  commit();
  const merge = spawnSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.invalid", "merge", "-q", "other",
  ], { cwd: conflicted, encoding: "utf8" });
  assert.equal(merge.status, 1, merge.stderr);
  await assert.rejects(findLocalChanges("staged", conflicted), /unresolved merge conflicts/);
  const [file] = await findLocalChanges("all", conflicted);
  assert.deepEqual([file.kind, file.after.path, file.note], ["Modified", "file.js", "Syntax errors in the after revision."]);
});

test("highlights nested YAML changes without counting them for the parent entry", async (t) => {
  const { root, write, commit } = repository(t);
  write("compose.yaml", "services: {}\n");
  const base = commit();
  write("compose.yaml", `services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_DB: app
      POSTGRES_USER: postgres
    volumes:
      - data:/var/lib/postgresql/data
`);
  const head = commit();

  const [file] = await findChanges(base, head, root);
  const { diff } = file.configEntries.find(({ name }) => name === "services.postgres.environment");
  assert.match(diff.text, /^\+    volumes:$/m);
  assert.deepEqual(diff.focus.map((index) => diff.text.split("\n")[index]), [
    "+    environment:",
    "+      POSTGRES_DB: app",
    "+      POSTGRES_USER: postgres",
  ]);
  assert.deepEqual([diff.added, diff.removed], [1, 0]);
});

test("omits list entries whose index shifted without changing their lines", async (t) => {
  const { root, write, commit } = repository(t);
  const steps = (names) => `steps:\n${names.map((name) => `  - name: ${name}\n    run: echo ${name}\n`).join("")}`;
  write("workflow.yml", steps(["a", "b", "c"]));
  const base = commit();
  write("workflow.yml", steps(["a", "new", "b", "c"]));
  const head = commit();

  const [file] = await findChanges(base, head, root);
  assert.deepEqual(file.configEntries.map(({ name }) => name), ["steps[1].name", "steps[1].run"]);
});

test("tracks TOML keys, table paths, inline tables, and array items as configuration entries", async (t) => {
  const { root, write, commit } = repository(t);
  write("pyproject.toml", `version = 1
['tool'.app]
"host.name" = "old"
limits = { http.retry = 1, stable = true }
dependencies = [
  "core",
  "old-addon",
]
obsolete = true
`);
  const base = commit();
  write("pyproject.toml", String.raw`version = 2
["\u0074ool".app]
'host.name' = "new"
limits = { http . retry = 2, stable = true }
dependencies = [
  "core",
  "new-addon",
]
required = true
`);
  const head = commit();

  const [file] = await findChanges(base, head, root);
  assert.deepEqual(file.functions, []);
  assert.deepEqual(file.configEntries.map(({ name, kind, before, after }) => [name, kind, before, after]), [
    ["version", "Modified", 1, 1],
    ['tool.app["host.name"]', "Modified", 3, 3],
    ["tool.app.limits.http.retry", "Modified", 4, 4],
    ["tool.app.dependencies[1]", "Modified", 7, 7],
    ["tool.app.obsolete", "Removed", 9, undefined],
    ["tool.app.required", "Added", undefined, 9],
  ]);
  const { diff } = file.configEntries.find(({ name }) => name === "tool.app.dependencies[1]");
  assert.deepEqual(diff.focus.map((index) => diff.text.split("\n")[index]), ['-  "old-addon",', '+  "new-addon",']);
  const repositoryUrl = "https://git.example.invalid/example/project";
  const html = renderHtmlOverview([file], { repositoryUrl });
  assert.match(html, /aria-label="Diff: pyproject\.toml · tool\.app\.limits\.http\.retry"/);
  assert.ok(html.includes(`${repositoryUrl}/blob/${head}/pyproject.toml"`));
});

test("indexes TOML arrays of tables and attaches subtables to the latest element", async (t) => {
  const { root, write, commit } = repository(t);
  const config = (priority, mirror, extra) => `[[sources]]
name = "first"
[sources.settings]
priority = 1
[[sources.mirrors]]
url = "first"
${extra}[[sources]]
name = "second"
[sources.settings]
priority = ${priority}
[[sources.mirrors]]
url = "${mirror}"
`;
  write("sources.toml", config(2, "second", ""));
  const base = commit();
  write("sources.toml", config(3, "new", '[[sources.mirrors]]\nurl = "backup"\n'));
  const head = commit();

  const [file] = await findChanges(base, head, root);
  assert.deepEqual(file.configEntries.map(({ name, kind, before, after }) => [name, kind, before, after]), [
    ["sources[0].mirrors[1]", "Added", undefined, 7],
    ["sources[0].mirrors[1].url", "Added", undefined, 8],
    ["sources[1].settings.priority", "Modified", 10, 12],
    ["sources[1].mirrors[0].url", "Modified", 12, 14],
  ]);
  const { diff } = file.configEntries[0];
  assert.deepEqual(diff.focus.map((index) => diff.text.split("\n")[index]), ["+[[sources.mirrors]]", '+url = "backup"']);
  assert.deepEqual([diff.added, diff.removed], [1, 0]);
});

test("tracks Markdown outline changes with section links and focused diffs", async (t) => {
  const { root, write, commit } = repository(t);
  const doc = (body, finalSection) => [
    "---", "title: Docs", "---", "Preamble", "",
    "# Guide ##", "", "Intro", "",
    "Setup", "-----", "", body, "",
    "```md", "# Not a section", "```", "",
    "> ## Quoted", "",
    "### Flags", "", "same", "",
    `## ${finalSection}`,
  ].join("\n");
  write("guide.markdown", doc("old command", "Obsolete"));
  write("notes.md", "No headings here.\n");
  const base = commit();
  write("guide.markdown", doc("new command", "Next"));
  write("notes.md", "Still no headings.\n");
  const head = commit();
  const [guide, notes] = await findChanges(base, head, root);
  assert.deepEqual(guide.functions, []);
  assert.deepEqual(guide.markdownSections.map(({ diff, ...section }) => section), [
    { name: "Guide › Setup", kind: "Modified", before: 10, after: 10 },
    { name: "Guide › Next", kind: "Added", before: undefined, after: 25 },
    { name: "Guide › Obsolete", kind: "Removed", before: 25, after: undefined },
  ]);
  const { diff } = guide.markdownSections[0];
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 1);
  assert.deepEqual(diff.focus.map((index) => diff.text.split("\n")[index]), ["-old command", "+new command"]);
  assert.equal(notes.note, "No Markdown section changes detected.");
  assert.match(notes.diff.text, /^\+Still no headings\.$/m);

  const repositoryUrl = "https://git.example.invalid/example/project";
  const html = renderHtmlOverview([guide, notes], { repositoryUrl });
  assert.match(html, /aria-label="Diff: guide\.markdown · Guide › Setup"/);
  assert.match(html, /<code><span class="scope">Guide › <\/span>Setup<\/code>/);
  assert.match(html, /aria-label="Diff: guide\.markdown · Guide › Obsolete"[\s\S]*aria-label="Diff: guide\.markdown · Guide › Next"/);
  assert.ok(html.includes(`${repositoryUrl}/blob/${head}/guide.markdown"`));
});

test("keeps an entry's first highlighted line when earlier diff lines exhaust the preview", async (t) => {
  const { root, write, commit } = repository(t);
  write("many-lines.md", `# Old\n${"removed line\n".repeat(180)}`);
  write("wide-line.md", `# Old\n${"\u20ac".repeat(5000)}\n`);
  write("wide-focus.md", `# Section\n${"\u20ac".repeat(5000)}\n`);
  write("z-removed.txt", "old\n");
  const base = commit();
  write("many-lines.md", "# New\nreplacement\n");
  write("wide-line.md", "# New\nreplacement\n");
  write("wide-focus.md", "# Section\nreplacement\n");
  write("a-added.txt", "new\n");
  rmSync(join(root, "z-removed.txt"));
  const head = commit();

  const files = await findChanges(base, head, root);
  for (const path of ["many-lines.md", "wide-line.md"]) {
    const file = files.find(({ after }) => after?.path === path);
    const { diff } = file.markdownSections.find(({ kind }) => kind === "Added");
    assert.equal(diff.truncated, true);
    const lines = diff.text.split("\n");
    assert.ok(lines.length <= 160);
    assert.deepEqual(diff.focus.map((index) => lines[index]), ["+# New", "+replacement"]);
    assert.deepEqual([diff.removed, diff.added], [0, 2]);
  }
  const { diff } = files.find(({ after }) => after?.path === "wide-focus.md").markdownSections[0];
  assert.equal(diff.truncated, true);
  assert.ok(Buffer.byteLength(diff.text) <= 12 * 1024);
  assert.match(diff.text.split("\n")[diff.focus[0]], /^-\u20ac+\.\.\.$/);
  assert.deepEqual([diff.removed, diff.added], [1, 1]);
  const html = renderHtmlOverview(files);
  assert.match(html, /class="diff-line added focus">\+# New<\/span>/);
  assert.match(html, /aria-label="Diff: z-removed\.txt"[\s\S]*aria-label="Diff: a-added\.txt"/);
});

test("distinguishes repeated Markdown headings and ignores headings inside fenced code", async (t) => {
  const { root, write, commit } = repository(t);
  const doc = (example, child) => `Title
=====

## Usage

## Usage

~~~md
# ${example}
~~~
${child}`;
  write("docs.md", doc("Old", ""));
  const base = commit();
  write("docs.md", doc("New", "\n### Details\n"));
  const head = commit();
  const [file] = await findChanges(base, head, root);
  assert.deepEqual(file.markdownSections.map(({ name, kind, before, after }) => [name, kind, before, after]), [
    ["Title › Usage", "Modified", 6, 6],
    ["Title › Usage › Details", "Added", undefined, 12],
  ]);
});

test("uses bundled function tags and retains diffs for parse-only grammars", async (t) => {
  const { root, write, commit } = repository(t);
  const go = (returns) => `package services
type First struct{}
type Second struct{}
func (r *First) Run() int { return ${returns} }
func (r Second) Run() int { return 2 }
`;
  const java = (returns) => `class Worker {
  int run() { return ${returns}; }
}
class Other {
  int run() { return 2; }
}
`;
  write("worker.go", go(1));
  write("Worker.java", java(1));
  write("Makefile", "check:\n\ttrue\n");
  write("unknown.txt", "before\n");
  const base = commit();
  write("worker.go", go(3));
  write("Worker.java", java(3));
  write("Makefile", "check:\n\tfalse\n");
  write("unknown.txt", "after\n");
  const head = commit();
  const files = new Map((await findChanges(base, head, root)).map((file) => [file.after.path, file]));
  assert.deepEqual(files.get("worker.go").functions.map(({ name, kind }) => [name, kind]), [["First.Run", "Modified"]]);
  const [method] = files.get("Worker.java").functions;
  assert.equal(method.name, "Worker.run");
  assert.match(method.diff.text, /^\+  int run\(\) \{ return 3; \}$/m);
  assert.match(files.get("Makefile").note, /Parsed successfully/);
  assert.match(files.get("Makefile").diff.text, /^\+\tfalse$/m);
  assert.match(files.get("unknown.txt").note, /No structure parser/);
});

test("retains file-level diffs for file types without bundled grammars", async (t) => {
  const { root, write, commit } = repository(t);
  write("src/styles.SCSS", "$color: blue;\nbody { color: $color; }\n");
  const base = commit();
  write("src/styles.SCSS", "$color: red;\nbody { color: $color; }\n");
  write("tools/BUILD.bazel", 'load("//tools:rule.bzl", "rule")\n');
  write("infra/main.bicep", "param name string = 'app'\n");
  const head = commit();

  const files = new Map((await findChanges(base, head, root)).map((file) => [file.after.path, file]));
  for (const path of ["src/styles.SCSS", "tools/BUILD.bazel", "infra/main.bicep"]) {
    assert.equal(files.get(path).note, "No structure parser for this file type.");
    assert.equal(files.get(path).functions.length, 0);
    assert.ok(files.get(path).diff.text);
  }
});

test("keeps moves, syntax errors, and changes outside functions visible at file level", async (t) => {
  const { root, git, write, commit } = repository(t);
  write("old.py", "def stable():\n    pass\n");
  write("settings.js", "const version = 1;\nfunction stable() {}\n");
  write("broken.js", "function stable() {}\n");
  const base = commit();
  git("mv", "--", "old.py", "new.py");
  write("settings.js", "const version = 2;\nfunction stable() {}\n");
  write("broken.js", "function stable( {\n");
  write("bytes.py", Buffer.from([0x61, 0x00, 0x62]));
  write("invalid.json", '{"valid":false,}\n');
  write("invalid.toml", '"\\UFFFFFFFF" = true\n');
  write("notes.md", "# Updated docs\n");
  const head = commit();

  const files = await findChanges(base, head, root);
  assert.deepEqual(files.map(({ after, note }) => [after.path, note]), [
    ["broken.js", "Syntax errors in the after revision."],
    ["bytes.py", "Binary or non-UTF-8 content."],
    ["invalid.json", "Syntax errors in the after revision."],
    ["invalid.toml", "Syntax errors in the after revision."],
    ["new.py", "Moved without content changes."],
    ["notes.md", undefined],
    ["settings.js", "No named function changes detected."],
  ]);
  assert.ok(files.every(({ functions }) => functions.length === 0));
  assert.equal(files.find(({ after }) => after.path === "bytes.py").diff, undefined);
  assert.match(renderHtmlOverview(files), /<strong><code>bytes\.py<\/code><\/strong>/);
  assert.match(files.find(({ after }) => after.path === "invalid.json").diff.text, /^\+\{"valid":false,\}$/m);
  assert.match(files.find(({ after }) => after.path === "notes.md").diff.text, /^\+# Updated docs$/m);
  assert.deepEqual(files.find(({ after }) => after.path === "notes.md").markdownSections.map(({ name, kind }) => [name, kind]),
    [["Updated docs", "Added"]]);
  assert.match(renderOverview(await findChanges(base, base, root)), /No files changed/);

  const repositoryUrl = "https://git.example.invalid/example/project";
  const summary = renderOverview(files, { repositoryUrl });
  assert.match(summary, /aria-label="Renamed"[^>]*>↔<\/span><\/code> <strong><code>new\.py<\/code><\/strong>/);
  assert.ok(summary.includes(`href="${repositoryUrl}/blob/${head}/new.py" aria-label="View source after rename"`));
  assert.ok(summary.includes(`from <code>old.py</code> <a href="${repositoryUrl}/blob/${base}/old.py" aria-label="View source before rename"`));
});

test("writes a directory and function tree with safe labels and pinned source links", (t) => {
  const { root, write, commit } = repository(t);
  const path = "src/work/Review [links] | <test>.js";
  const source = (value) => `class Worker { ["[click](https://example.invalid)|<tag>"]() { return ${value}; } }\n`;
  write(path, source(1));
  write("src/work/old.js", "function gone() {}\n");
  const base = commit();
  write(path, source(2));
  rmSync(join(root, "src/work/old.js"));
  write("src/work/new.js", "function fresh() {}\n");
  write("src/notes.md", "# Notes\n\n</pre><img src=x>\n");
  const head = commit();
  const summaryPath = join(root, "summary.md");
  const runner = fileURLToPath(new URL("../change-overview.mjs", import.meta.url));
  execFileSync(process.execPath, [runner], {
    cwd: root,
    env: {
      ...process.env,
      BASE_SHA: base,
      HEAD_SHA: head,
      PR_NUMBER: "42",
      GITHUB_SERVER_URL: "https://git.example.invalid",
      GITHUB_REPOSITORY: "example/project",
      GITHUB_STEP_SUMMARY: summaryPath,
    },
  });

  const summary = readFileSync(summaryPath, "utf8");
  const repositoryUrl = "https://git.example.invalid/example/project";
  const encodedPath = "src/work/Review%20%5Blinks%5D%20%7C%20%3Ctest%3E.js";
  assert.match(summary, /\*\*4 files changed\*\*.*\*\*\+1 ~1 −1\*\*/);
  assert.match(summary, /### Changed files\n\n<ul>\n<li><details open>\n<summary><strong>📁 <code>src\/<\/code><\/strong><\/summary>\n<ul>\n<li><details open>\n<summary><strong>📁 <code>work\/<\/code>/);
  assert.match(summary, /<li><details open class="file">\n<summary><code><span [^\n]+<strong><code>Review [^\n]*<\/code><\/strong> <small><a [^\n]+>↗<\/a><\/small> <small><code>\+1 −1<\/code> <span role="img" aria-label="1 line added, 1 removed">🟩🟥⬜⬜⬜<\/span><\/small><\/summary>\n<details><summary><small>Diff<\/small><\/summary>/);
  assert.match(summary, /<ul>\n<li>.*aria-label="Modified"[^>]*>~<\/span><\/code> <code>Worker\./);
  assert.match(summary, /aria-label="Added"[^>]*>\+<\/span><\/code> <strong><code>new\.js<\/code><\/strong>/);
  assert.match(summary, /aria-label="Removed"[^>]*>−<\/span><\/code> <strong><code>old\.js<\/code><\/strong>/);
  assert.match(summary, /<strong><code>new\.js<\/code><\/strong>/);
  assert.match(summary, /<strong><code>old\.js<\/code><\/strong>/);
  assert.match(summary, /Markdown sections: \*\*\+1 ~0 −0\*\*/);
  assert.match(summary, /<code>Notes<\/code>/);
  assert.match(summary, /\+# Notes&#10;\+&#10;\+&#60;\/pre&#62;&#60;img src=x&#62;/);
  assert.doesNotMatch(summary.replace(/<pre>.*?<\/pre>/g, ""), /\[click\]|<tag>|<test>|<a [^>]+><code>/);
  assert.doesNotMatch(summary, /<img|<dialog|<script/);
  assert.ok(summary.includes(`href="${repositoryUrl}/blob/${head}/${encodedPath}" aria-label="View file source"`));
  assert.doesNotMatch(summary, /title="(?:Before|After) L\d+"/);
  assert.ok(summary.endsWith(`</ul>\n\n<small><a href="${repositoryUrl}/pull/42/files">Open the PR diff</a></small>\n`));
});

test("uses file and function names to open their diffs", async (t) => {
  const { root, write, commit } = repository(t);
  const source = (first, second) => `function first() {
  return "${first}";
}
${"// unchanged\n".repeat(12)}
function second() {
  return "${second}";
}
`;
  write("src/module.js", source("old-first", "old-second"));
  const nested = (outer, inner) => `function outer() {
  const label = "${outer}";
  function inner() {
    return "${inner}";
  }
  return inner;
}
`;
  write("src/nested.js", nested("old-outer", "old-inner"));
  const base = commit();
  write("src/module.js", source("new-first", "new-second"));
  write("src/nested.js", nested("new-outer", "new-inner"));
  write("large.txt", "one added line\n".repeat(200));
  const head = commit();

  const files = await findChanges(base, head, root);
  const file = files.find(({ after }) => after.path === "src/module.js");
  assert.match(file.diff.text, /new-first[\s\S]+new-second/);
  assert.deepEqual([file.diff.added, file.diff.removed], [2, 2]);
  const [first, second] = file.functions;
  assert.match(first.diff.text, /old-first[\s\S]+new-first/);
  assert.doesNotMatch(first.diff.text, /old-second|new-second/);
  assert.match(second.diff.text, /old-second[\s\S]+new-second/);
  assert.doesNotMatch(second.diff.text, /old-first|new-first/);
  const shortened = files.find(({ after }) => after.path === "large.txt").diff;
  assert.equal(shortened.truncated, true);
  assert.equal(shortened.text.split("\n").length, 160);
  assert.deepEqual([shortened.added, shortened.removed], [200, 0]);

  // Lines in a nested function count for it, not for its enclosing function.
  const scopes = files.find(({ after }) => after.path === "src/nested.js").functions;
  const stats = Object.fromEntries(scopes.map(({ name, diff }) => [name, [diff.added, diff.removed, diff.focus]]));
  assert.deepEqual(stats, { outer: [1, 1, [2, 3]], "outer.inner": [1, 1, [5, 6]] });
  assert.deepEqual(scopes[0].diff.fullFunction, {
    text: nested("new-outer", "new-inner").trimEnd(),
    focus: [1],
    kind: "added",
  });
  assert.deepEqual(scopes[1].diff.fullFunction.focus, [1]);

  const preview = renderHtmlOverview(files);
  const firstPopup = /popovertarget="(diff-\d+)" aria-label="Diff: src\/module\.js · first"><code>first<\/code><\/button>[^\n]*?<dialog popover id="\1"[^>]* aria-label="src\/module\.js · first">(.*?)<\/dialog>/.exec(preview);
  assert.ok(firstPopup);
  assert.doesNotMatch(firstPopup[2], /<header\b|<h[1-6]\b/);
  assert.match(firstPopup[2], /popovertargetaction="hide" autofocus>Close<\/button>/);
  assert.match(firstPopup[2], /class="diff-line removed focus">-.*old-first/);
  assert.match(firstPopup[2], /class="diff-line added focus">\+.*new-first/);
  assert.match(firstPopup[2], /aria-label="Full function" hidden><code><span class="diff-line">function first\(\)/);
  assert.match(firstPopup[2], /class="diff-line added focus">  return .*new-first/);
  assert.match(firstPopup[2], />Show full function<\/button>/);
  assert.doesNotMatch(firstPopup[2], /new-second/);
  assert.match(preview, /Preview shortened/);
  assert.match(preview, /<code><span class="scope">outer\.<\/span>inner<\/code>/);
  // Files with entries collapse; their popup must sit outside <summary> and outside the collapsible content.
  assert.match(preview, /<fieldset class="type-filter" hidden><legend>File types<\/legend><label><input type="checkbox" value="JavaScript"><span class="file-icon" [^>]*>JS<\/span> JavaScript <small>2<\/small><\/label><label><input type="checkbox" value="Text">/);
  assert.match(preview, /<li data-type="Text">[^\n]*<span class="file-icon" style="--icon: #6e7781; --icon-text: #fff" title="Text" aria-hidden="true">TXT<\/span> <strong><button [^>]*popovertarget="(diff-\d+)"[^>]*><code>large\.txt<\/code><\/button><\/strong>[^\n]*?<dialog popover id="\1"/);
  assert.match(preview, /<li data-type="JavaScript"><details open class="file">\n<summary>[^\n]*>JS<\/span> <strong><button [^>]*popovertarget="(diff-\d+)"[^>]*><code>module\.js<\/code><\/button><\/strong>[^\n]*<\/summary>\n<ul>\n[\s\S]*?<\/ul>\n<\/details><dialog popover id="\1"/);
  assert.match(preview, /<code>large\.txt<\/code><\/button><\/strong> <span class="diffstat" role="img" title="200 lines added, 0 removed" aria-label="200 lines added, 0 removed"><i class="added" style="flex-grow: 5"><\/i><\/span>/);
  assert.match(preview, /<code>first<\/code><\/button> <span class="diffstat" [^>]*><i class="removed" style="flex-grow: 1"><\/i><i class="added" style="flex-grow: 1"><\/i><i class="neutral" style="flex-grow: 3"><\/i><\/span>/);
  assert.doesNotMatch(preview, />Diff<\/button>/);
});

const extension = fileURLToPath(new URL("../gh-pr-overview", import.meta.url));
const runner = fileURLToPath(new URL("../preview.mjs", import.meta.url));

test("prints extension and standalone usage without a pull request", () => {
  const usage = /gh pr-overview <pull-request-url> \[output\.html\]\n\s+gh pr-overview <commit> \| <base>\.\.<head> \[output\.html\]\n\s+gh pr-overview \[--local \| --staged \| --unstaged\] \[output\.html\]/;
  const help = spawnSync(extension, ["--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.error?.message ?? help.stderr);
  assert.match(help.stdout, usage);
  assert.match(help.stdout, /gh-pr-overview <pull-request-url> \[output\.html\]/);
  assert.match(help.stdout, /--open\b/);
  assert.match(help.stdout, /--serve\b/);
  const extra = spawnSync(extension, ["HEAD", "out.html", "extra"], { encoding: "utf8" });
  assert.equal(extra.status, 1, extra.error?.message);
  assert.match(extra.stderr, usage);
  const conflict = spawnSync(extension, ["--local", "--open", "--serve"], { encoding: "utf8" });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Use either --open or --serve, not both/);
});

test("writes standalone HTML for local changes from the calling directory", (t) => {
  const { root, git, write, commit } = repository(t);
  write("src/file.js", "function run() { return 1; }\n");
  commit();
  write("src/file.js", "function run() { return 2; }\n");
  git("add", "src/file.js");
  write("src/file.js", "function run() { return 3; }\n");
  const reports = join(root, "reports");
  write("reports/.gitignore", "*\n");
  const temp = join(reports, "temp");
  mkdirSync(temp);
  const env = { ...process.env, TMPDIR: temp, npm_lifecycle_event: "preview", INIT_CWD: join(root, "src") };
  write("src/.gitignore", "*.html\n");
  const report = (...args) => {
    const output = execFileSync(process.execPath, [runner, ...args], { cwd: reports, encoding: "utf8", env }).trim();
    return [output, readFileSync(output, "utf8")];
  };

  const [output, staged] = report("--staged");
  assert.equal(dirname(dirname(output)), temp);
  assert.equal(basename(output), `${basename(root).toLowerCase()}-staged-changes.html`);
  assert.equal(statSync(dirname(output)).mode & 0o777, 0o700);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(reports).sort(), [".gitignore", "temp"]);
  assert.match(staged, /<title>[^<]+ \(base\) — Staged changes \| Local change overview<\/title>/);
  assert.match(staged, /class="diff-line added">\+function run\(\) \{ return 2;/);
  assert.doesNotMatch(staged, /return 3;|\/blob\//);
  const standalone = join(reports, "gh-pr-overview");
  symlinkSync(extension, standalone);
  const standaloneOutput = execFileSync(standalone, ["--staged"], {
    cwd: join(root, "src"), encoding: "utf8", env: { ...process.env, TMPDIR: temp },
  }).trim();
  assert.equal(dirname(dirname(standaloneOutput)), temp);
  assert.notEqual(dirname(standaloneOutput), dirname(output));
  assert.equal(readFileSync(standaloneOutput, "utf8"), staged);

  const [allOutput, all] = report("--local", "all.html");
  assert.equal(allOutput, join(root, "src", "all.html"));
  assert.match(all, /<h1>[^<]+ \(base\) — Uncommitted changes<\/h1>/);
  assert.match(all, /class="diff-line removed">-function run\(\) \{ return 1;[\s\S]*class="diff-line added">\+function run\(\) \{ return 3;/);
  assert.doesNotMatch(all, /return 2;/);

  const conflict = spawnSync(process.execPath, [runner, "--staged", "--unstaged"], { cwd: reports, encoding: "utf8", env });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Use only one of --local, --staged, and --unstaged/);

  const [defaultOutput, implicit] = report();
  assert.equal(basename(defaultOutput), `${basename(root).toLowerCase()}-local-changes.html`);
  assert.equal(implicit, all);
});

test("detects Git commits, refs, and ranges as preview targets", (t) => {
  const { root, git, write, commit } = repository(t);
  write("src/file.js", "function run() { return 1; }\n");
  const first = commit();
  write("src/file.js", "function run() { return 2; }\n");
  const second = commit();
  write("src/file.js", "function run() { return 3; }\n");
  const third = commit();
  write("HEAD", "not a revision\n");
  const temp = join(root, "temp");
  mkdirSync(temp);
  const options = { cwd: join(root, "src"), encoding: "utf8", env: { ...process.env, TMPDIR: temp, npm_lifecycle_event: "" } };
  const report = (...args) => readFileSync(execFileSync(process.execPath, [runner, ...args], options).trim(), "utf8");
  const short = (oid) => git("rev-parse", "--short", oid);

  const head = report("HEAD");
  assert.match(head, new RegExp(`<title>[^<]+ — HEAD \\(${short(third)}\\) [^<]+ \\| Commit change overview</title>`));
  assert.match(head, /class="diff-line removed">-function run\(\) \{ return 2;[\s\S]*class="diff-line added">\+function run\(\) \{ return 3;/);
  assert.doesNotMatch(head, /return 1;/);
  assert.equal(report(third.slice(0, 10)), head.replaceAll("HEAD (", `${third.slice(0, 10)} (`));

  const range = report(`${short(first)}..HEAD~1`);
  assert.match(range, /class="diff-line added">\+function run\(\) \{ return 2;/);
  assert.doesNotMatch(range, /return 3;/);
  assert.equal(git("rev-parse", "HEAD~1"), second);

  for (const [input, message] of [["missing-ref", /Not a pull request URL or Git revision: missing-ref/], [first, /root commit/]]) {
    const failed = spawnSync(process.execPath, [runner, input], options);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, message);
  }
});

test("focuses pure deletions in full function previews and preserves export declarations on bound functions", async (t) => {
  const { root, write, commit } = repository(t);
  write("src/fn.js", `export const handler = () => {
  const obsolete = 1;
  return 2;
};
`);
  const base = commit();
  write("src/fn.js", `export const handler = () => {
  return 2;
};
`);
  const head = commit();

  const [file] = await findChanges(base, head, root);
  const [fn] = file.functions;
  assert.equal(fn.name, "handler");
  assert.equal(fn.diff.fullFunction.text, "export const handler = () => {\n  return 2;\n};");
  assert.equal(fn.diff.fullFunction.kind, "");
  assert.deepEqual(fn.diff.fullFunction.focus, [1]);

  const html = renderHtmlOverview([file]);
  assert.match(html, /class="diff-line focus">  return 2;<\/span>/);
  assert.doesNotMatch(html, /class="diff-line added focus">  return 2;<\/span>/);

  // Also verify summary CLI honors INIT_CWD when comparing committed SHAs.
  const otherDir = mkdtempSync(join(realpathSync(tmpdir()), "pr-overview-caller-"));
  t.after(() => rmSync(otherDir, { recursive: true, force: true }));
  const summaryRunner = fileURLToPath(new URL("../change-overview.mjs", import.meta.url));
  const summary = execFileSync(process.execPath, [summaryRunner], {
    cwd: otherDir,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_lifecycle_event: "overview",
      INIT_CWD: root,
      BASE_SHA: base,
      HEAD_SHA: head,
      GITHUB_STEP_SUMMARY: "",
    },
  });
  assert.match(summary, /<code>handler<\/code>/);

  // Defensive rendering without file.note and with special characters in page title.
  const noNoteSummary = renderOverview([{ kind: "Modified", after: { path: "bare.txt" }, functions: [] }]);
  assert.match(noNoteSummary, /<strong><code>bare\.txt<\/code><\/strong><\/li>/);
  const { renderPreviewPage } = await import("../src/report/preview.mjs");
  const pageHtml = renderPreviewPage({ title: "T", page: "Overview <script>", report: "<p>ok</p>" });
  assert.match(pageHtml, /<title>T \| Overview &#60;script&#62;<\/title>/);
});

test("writes standalone HTML for a PR URL using the reported commits", (t) => {
  const { root, git, write, commit } = repository(t);
  write("src/file.js", "function run() { return 1; }\n");
  const base = commit();
  write("src/file.js", "function run() { return 2; }\n");
  const head = commit();
  write("src/file.js", "function run() { return 3; }\n");
  const later = commit();
  const title = "Preview <script> & {{REPORT}}";
  const ghArgs = [
    "api", "--hostname", "git.example.invalid", "repos/Team/Project/pulls/42",
    "--jq", "{title, base: .base.sha, head: .head.sha}",
  ];
  const bin = join(root, "bin");
  const temp = join(root, "temp");
  const reports = join(root, "reports");
  mkdirSync(bin);
  mkdirSync(temp);
  mkdirSync(reports);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(ghArgs))}) process.exit(1);
console.log(${JSON.stringify(JSON.stringify({ base, head, title }))});
`, { mode: 0o700 });
  const config = join(root, "gitconfig");
  const repositoryUrl = "https://git.example.invalid/Team/Project";
  git("config", "--file", config, `url.${pathToFileURL(root).href}.insteadOf`, `${repositoryUrl}.git`);

  const prUrl = `${repositoryUrl}/pull/42/files?diff=split#diff-example`;
  const args = [runner, prUrl];
  const options = {
    cwd: reports,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      TMPDIR: temp,
      GIT_CONFIG_GLOBAL: config,
      GIT_DIR: join(root, ".git"),
      GIT_WORK_TREE: root,
    },
  };
  const output = execFileSync(process.execPath, args, options).trim();
  assert.equal(dirname(dirname(output)), temp);
  assert.equal(basename(output), "team-project-pr-42.html");
  const savedReports = [basename(dirname(output))];
  const html = readFileSync(output, "utf8");
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<h1>Team\/Project#42 — Preview &#60;script&#62; &#38; \{\{REPORT\}\}<\/h1>/);
  assert.match(html, /<dialog popover[^>]+class="diff-popup diff-view"/);
  assert.match(html, /class="diff-line added">\+function run\(\) \{ return 2;/);
  assert.doesNotMatch(html, /return 3;/);
  const [, scriptHash] = /script-src 'sha256-([^']+)'/.exec(html);
  const [, script] = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.equal(scriptHash, createHash("sha256").update(script).digest("base64"));
  assert.equal(html.split("<script").length, 2);
  assert.ok(html.includes(`${repositoryUrl}/blob/${head}/src/file.js"`));
  assert.ok(html.includes(`${repositoryUrl}/pull/42/files`));
  assert.equal(git("rev-parse", "HEAD"), later);
  assert.deepEqual(readdirSync(temp), savedReports);

  const extensionOutput = join(reports, "custom #report.html");
  writeFileSync(extensionOutput, "Previous report", { mode: 0o644 });
  assert.equal(execFileSync(extension, [prUrl, "custom #report.html"], options).trim(), extensionOutput);
  assert.equal(readFileSync(extensionOutput, "utf8"), html);
  assert.equal(statSync(extensionOutput).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(temp), savedReports);

  const linkedOutput = join(reports, "linked-output.html");
  const linkedReport = join(reports, "linked.html");
  writeFileSync(linkedReport, "Do not replace");
  symlinkSync(linkedReport, linkedOutput);
  assert.equal(execFileSync(extension, [prUrl, "linked-output.html"], options).trim(), linkedOutput);
  assert.equal(readFileSync(linkedOutput, "utf8"), html);
  assert.equal(readFileSync(linkedReport, "utf8"), "Do not replace");

  const duplicate = spawnSync(process.execPath, [...args, output], options);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /output file already exists/);
  assert.equal(readFileSync(output, "utf8"), html);
  assert.deepEqual(readdirSync(temp), savedReports);
});

test("opens the saved preview on a desktop and reports launcher failures", { skip: !["darwin", "linux"].includes(process.platform) }, (t) => {
  const { root, write, git } = repository(t);
  write("file.js", "function run() {}\n");
  git("add", "file.js");
  const bin = join(root, "test launchers");
  mkdirSync(bin);
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  writeFileSync(join(bin, opener), `#!/usr/bin/env node
console.error(JSON.stringify(process.argv.slice(2)));
process.exitCode = Number(process.env.TEST_PREVIEW_OPEN_EXIT);
`, { mode: 0o700 });
  const name = "desktop # report.html";
  const options = {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: {
      ...process.env, INIT_CWD: root, PATH: `${bin}${delimiter}${process.env.PATH}`, TEST_PREVIEW_OPEN_EXIT: "0",
      TERM_PROGRAM: "", VSCODE_IPC_HOOK_CLI: "", SSH_CONNECTION: "", SSH_TTY: "", DISPLAY: ":test",
    },
  };
  const launched = spawnSync(process.execPath, [runner, "--staged", name, "--open"], options);
  assert.equal(launched.status, 0, launched.error?.message ?? launched.stderr);
  const output = join(root, name);
  assert.equal(launched.stdout.trim(), output);
  assert.deepEqual(JSON.parse(launched.stderr), [output]);

  const failed = spawnSync(extension, ["--staged", name, "--open"], {
    ...options, env: { ...options.env, TEST_PREVIEW_OPEN_EXIT: "7" },
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not open the saved report.*\n.*--serve/);
  assert.match(readFileSync(output, "utf8"), /^<!doctype html>/);
});

async function startLocalPreviewServer(t, root, args, env) {
  const child = spawn(process.execPath, [runner, "--local", ...args], {
    cwd: root, env: { ...env, INIT_CWD: root }, stdio: ["ignore", "pipe", "pipe"],
  });
  const finished = once(child, "close");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
    await finished;
  };
  t.after(stop);

  const stdout = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const stderr = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
  const diagnostics = [];
  async function message(prefix) {
    for (;;) {
      const { value, done } = await stderr.next();
      assert.ok(!done, diagnostics.join("\n") || `No message starting with ${prefix}`);
      if (value.startsWith(prefix)) return value.slice(prefix.length);
      diagnostics.push(value);
    }
  }
  const [url, { value: output }] = await Promise.race([
    Promise.all([message("Preview URL (Ctrl+C to stop): "), stdout.next()]),
    finished.then(([status, signal]) => assert.fail(`Preview exited before serving the report (${status ?? signal})`)),
  ]);
  assert.ok(output, "Expected the path to the saved report");
  return { url: new URL(url), output, message, stop };
}

test("serves only the saved temporary preview on loopback", { timeout: 15_000 }, async (t) => {
  const { root, write } = repository(t);
  write("file.js", "function run() {}\n");
  const temp = join(root, ".git", "temp");
  mkdirSync(temp);
  const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp };
  const { url, output, stop } = await startLocalPreviewServer(t, root, ["--serve"], env);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/[a-f0-9]{32}\/report\.html$/);
  assert.equal(dirname(dirname(output)), temp);
  const html = readFileSync(output, "utf8");
  assert.match(html, /><code>run<\/code><\/button>/);
  const request = (target, method) => fetch(target, { method, signal: AbortSignal.timeout(3000) });

  const response = await request(url, "GET");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(await response.text(), html);
  const head = await request(url, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await request(new URL("/report.html", url), "GET")).status, 404);
  assert.equal((await request(url, "POST")).status, 404);
  await stop();
  assert.equal(readFileSync(output, "utf8"), html);
});

test("opens the loopback preview through VS Code's client launcher", { timeout: 15_000, skip: process.platform === "win32" }, async (t) => {
  const { root, write } = repository(t);
  write("file.js", "function run() {}\n");
  const browser = join(root, "browser.sh");
  writeFileSync(browser, `#!/usr/bin/env node
console.error("Client opened " + process.argv[2]);
`, { mode: 0o700 });
  const env = { ...process.env, TERM_PROGRAM: "vscode", VSCODE_IPC_HOOK_CLI: "test", BROWSER: browser };
  const { url, output, message } = await startLocalPreviewServer(t, root, ["vscode.html", "--open"], env);
  assert.equal(await message("Client opened "), url.href);
  assert.equal(output, join(root, "vscode.html"));
  assert.equal(await (await fetch(url, { signal: AbortSignal.timeout(3000) })).text(), readFileSync(output, "utf8"));
});

test("keeps an added directory's patch separate from the deleted file it replaced", async (t) => {
  const { root, write, commit } = repository(t);
  write("config", "original config\n");
  const base = commit();
  rmSync(join(root, "config"));
  write("config/defaults.txt", "new defaults\n");
  const head = commit();

  const files = await findChanges(base, head, root);
  const removed = files.find(({ kind }) => kind === "Removed");
  const added = files.find(({ kind }) => kind === "Added");
  assert.match(removed.diff.text, /^-original config$/m);
  assert.doesNotMatch(removed.diff.text, /new defaults/);
  assert.match(added.diff.text, /^\+new defaults$/m);
  assert.doesNotMatch(added.diff.text, /original config/);
});

test("keeps file entries visible when diff previews exhaust the summary budget", () => {
  const diff = { text: `@@ -0,0 +1 @@\n+${"<".repeat(11_000)}`, truncated: false };
  const files = Array.from({ length: 40 }, (_, index) => ({
    kind: "Added",
    after: { path: `docs/example-${index}.txt` },
    note: "No structure parser for this file type.",
    functions: [],
    diff,
  }));
  const summary = renderOverview(files);
  assert.match(summary, /<summary><small>Diff<\/small><\/summary>/);
  assert.match(summary, /Some diff previews were omitted/);
  assert.equal((summary.match(/<code>example-\d+\.txt<\/code>/g) ?? []).length, files.length);
  assert.ok(Buffer.byteLength(summary) <= 1024 * 1024);
});

test("keeps the tree intact when truncating at GitHub's summary byte limit", () => {
  const files = Array.from({ length: 3000 }, (_, i) => ({
    kind: "Added",
    after: { path: `docs/section-${i}/${"\u{1F333}".repeat(100)}.md` },
    note: "No structure parser for this file type.",
    functions: [],
  }));
  const summary = renderOverview(files);
  assert.match(summary, /\*\*3000 files changed\*\*/);
  assert.match(summary, /<code>section-0\/<\/code>/);
  assert.match(summary, /Some entries were omitted/);
  assert.doesNotMatch(summary, /<ul>\n<\/ul>/);
  for (const tag of ["ul", "li"]) {
    assert.equal(summary.split(`<${tag}>`).length, summary.split(`</${tag}>`).length);
  }
  assert.equal(summary.split("<details open>").length, summary.split("</details>").length);
  assert.ok(Buffer.byteLength(summary) <= 1024 * 1024);
});

test("both CLIs load named hooks from an installed package in invocation order", (t) => {
  const { root, write, commit } = repository(t);
  write(".gitignore", "node_modules/\n");
  commit();
  write("todo.tasks", "build: done\n");
  write("node_modules/@example/tasks/package.json", JSON.stringify({ exports: "./index.mjs" }));
  write("node_modules/@example/tasks/index.mjs", `
    export const id = "tasks";
    export const label = "Tasks";
    export const matches = ({ path }) => path.endsWith(".tasks");
    export const collect = ({ source }) => new Map([
      ["build", [{ name: "Build task", text: source, line: 1, lastLine: 1 }]]
    ]);
  `);
  write("node_modules/fallback.cjs", `
    module.exports = { id: "fallback", label: "Fallback", matches: () => true,
      collect() { throw new Error("Wrong plugin selected"); } };
  `);
  const run = (script, ...args) => execFileSync(process.execPath, [
    fileURLToPath(new URL("../" + script, import.meta.url)), "--local",
    "--plugin", "@example/tasks", "--plugin", "./node_modules/fallback.cjs", ...args,
  ], { cwd: root, encoding: "utf8", env: { ...process.env, INIT_CWD: root, GITHUB_STEP_SUMMARY: "" } });
  assert.match(run("change-overview.mjs"), /Build task/);
  run("gh-pr-overview", "report.html");
  assert.match(readFileSync(join(root, "report.html"), "utf8"), /Build task/);
});

test("runs the prebuilt extension with bundled grammars, HTML, and an external plugin", {
  skip: !process.env.PR_OVERVIEW_EXTENSION_BINARY,
}, (t) => {
  const { root, write } = repository(t);
  write("job.js", "function releaseJob() { return 1; }\n");
  write("job.yml", "releaseYaml: true\n");
  write("job.go", "package main\nfunc releaseGo() {}\n");
  write("custom.tasks", "release: done\n");
  write("node_modules/release-test-plugin/package.json", JSON.stringify({ exports: "./plugin.mjs" }));
  write("node_modules/release-test-plugin/plugin.mjs", `
    export const id = "tasks";
    export const label = "Tasks";
    export const matches = ({ path }) => path.endsWith(".tasks");
    export const collect = ({ source }) => new Map([
      ["release", [{ name: "Release task", text: source, line: 1, lastLine: 1 }]]
    ]);
  `);
  write(".gitignore", "node_modules/\n");
  const run = (...args) => execFileSync(process.env.PR_OVERVIEW_EXTENSION_BINARY, args, {
    cwd: root, encoding: "utf8",
  }).trim();
  assert.match(run("--help"), /Usage: gh pr-overview/);
  const report = join(root, "report.html");
  assert.equal(run("--local", "--plugin", "release-test-plugin", report), report);
  const html = readFileSync(report, "utf8");
  assert.match(html, /^<!doctype html>/i);
  for (const entry of ["releaseJob", "releaseYaml", "releaseGo", "Release task"]) {
    assert.ok(html.includes(`>${entry}<`), `Missing tracked entry: ${entry}`);
  }
});
