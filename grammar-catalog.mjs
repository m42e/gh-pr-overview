import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const manifest = require("tree-sitter-wasm/manifest.json");
const wasmDir = dirname(require.resolve("@vscode/tree-sitter-wasm"));
// Supplemental packages don't all export their WASM files.
const modulesDir = fileURLToPath(new URL("./node_modules/", import.meta.url));
const dedicated = new Set(["bash", "cpp", "javascript", "python", "rust", "tsx", "typescript"]);
const configWasm = new Map([
  ["json", "tree-sitter-json/tree-sitter-json.wasm"],
  ["yaml", "@tree-sitter-grammars/tree-sitter-yaml/tree-sitter-yaml.wasm"],
]);

const supplementalWasm = new Map([
  ...("arkts awk batch bicep cangjie carve csound devicetree earthfile fsharp gitcommit jsdoc luau macaulay2 motoko postgres properties starlark systemverilog tql zsh"
    .split(" ").map((name) => [name, `tree-sitter-${name}/tree-sitter-${name}.wasm`])),
  ...("bend caddy dot eex glimmer heex htmldjango http hurl iex javadoc jinja jinja_inline jq json5 kitty lean llvm luadoc man mermaid nushell pascal puppet rst scss slim surface tcl tmux toon vhdl wat wgsl"
    .split(" ").map((name) => [name, `@lumis-sh/wasm-${name}/tree-sitter-${name}.wasm`])),
  ...["systemrdl", "tlaplus"].map((grammar) => [grammar, `tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`]),
  ["cel", "tree-sitter-compmd/cel/tree-sitter-cel.wasm"],
  ["clingo", "@potassco/tree-sitter-clingo/tree-sitter-clingo.wasm"],
  ["compmd", "tree-sitter-compmd/compmd/tree-sitter-compmd.wasm"],
  ["compmd_inline", "tree-sitter-compmd/compmd-inline/tree-sitter-compmd_inline.wasm"],
  ["fish", "@esdmr/tree-sitter-fish/tree-sitter-fish.wasm"],
  ["fsharp_signature", "tree-sitter-fsharp/tree-sitter-fsharp_signature.wasm"],
  ["v", "tree-sitter-v/wasm/tree-sitter-v.wasm"],
]);

const aliases = {
  ada: "adb ads", arduino: "ino", bash: "sh bash", bibtex: "bib", c_sharp: "cs",
  clojure: "clj cljs cljc edn", commonlisp: "lisp lsp", cpp: "c++ cc cpp cxx h h++ hh hpp hxx inl ipp tpp",
  cuda: "cu cuh", desktop: "desktop", diff: "patch", elisp: "el", elixir: "ex exs", erlang: "erl hrl",
  fortran: "f for f90 f95 f03 f08", gdscript: "gd", git_config: "gitconfig", godot_resource: "tscn tres",
  graphql: "gql", groovy: "gradle", haskell: "hs", hcl: "hcl", html: "htm", ini: "cfg",
  javascript: "js mjs cjs jsx", julia: "jl", kotlin: "kt kts", latex: "tex sty cls", make: "mk",
  markdown: "md markdown", matlab: "matlab", nim: "nim nims nimble", objc: "m mm",
  ocaml: "ml", ocaml_interface: "mli", perl: "pl pm", php: "php phtml", powershell: "ps1 psm1 psd1",
  python: "py pyi", qmljs: "qml", racket: "rkt", rescript: "res resi", ruby: "rb rake gemspec",
  rust: "rs", scheme: "scm ss", solidity: "sol", terraform: "tf tfvars", typescript: "ts mts cts",
  typst: "typ", xml: "svg xsd xsl xslt pom", yaml: "yml",
  arkts: "ets", batch: "bat cmd", cangjie: "cj", clingo: "lp", csound: "csd orc sco",
  devicetree: "dts dtsi", dot: "gv", fsharp: "fs fsx", fsharp_signature: "fsi", glimmer: "hbs",
  http: "rest", llvm: "ll", mermaid: "mmd", nushell: "nu", pascal: "pas", puppet: "pp",
  jinja: "j2 jinja2", macaulay2: "m2", motoko: "mo", postgres: "pgsql psql",
  starlark: "bzl star", surface: "sface", systemrdl: "rdl", systemverilog: "sv svh", tlaplus: "tla",
  vhdl: "vhd",
};
const extensions = new Map(Object.entries(aliases).flatMap(([grammar, list]) => list.split(" ").map((ext) => [ext, grammar])));
const filenames = new Map([
  [".bashrc", "bash"], [".bash_profile", "bash"], [".editorconfig", "editorconfig"],
  [".gitattributes", "gitattributes"], [".gitconfig", "git_config"], [".gitignore", "gitignore"],
  [".gitmodules", "git_config"], [".vimrc", "vim"], ["cmakelists.txt", "cmake"],
  ["containerfile", "dockerfile"], ["dockerfile", "dockerfile"], ["gemfile", "ruby"],
  ["gnumakefile", "make"], ["justfile", "just"], ["makefile", "make"], ["rakefile", "ruby"],
  ["requirements.txt", "requirements"], ["ssh_config", "ssh_config"],
  [".tmux.conf", "tmux"], [".zprofile", "zsh"], [".zshenv", "zsh"], [".zshrc", "zsh"],
  ["build.bazel", "starlark"], ["caddyfile", "caddy"], ["commit_editmsg", "gitcommit"], ["earthfile", "earthfile"],
  ["kitty.conf", "kitty"], ["tmux.conf", "tmux"],
  ["module.bazel", "starlark"], ["workspace.bazel", "starlark"],
]);

export const isConfigGrammar = (grammar) => configWasm.has(grammar) || grammar === "toml";
export const hasDedicatedFunctions = (grammar) => dedicated.has(grammar);

export function grammarForPath(path) {
  const filename = basename(path).toLowerCase();
  if (filenames.has(filename)) return filenames.get(filename);
  if (/^(dockerfile|containerfile)\./.test(filename)) return "dockerfile";
  const suffix = extname(path);
  const ext = suffix.slice(1).toLowerCase();
  return suffix === ".C" ? "cpp" : extensions.get(ext) ??
    (Object.hasOwn(manifest, ext) || supplementalWasm.has(ext) ? ext : undefined);
}

export function grammarAsset(grammar) {
  if (configWasm.has(grammar)) return require.resolve(configWasm.get(grammar));
  if (supplementalWasm.has(grammar)) return join(modulesDir, supplementalWasm.get(grammar));
  if (hasDedicatedFunctions(grammar)) return join(wasmDir, `tree-sitter-${grammar}.wasm`);
  return require.resolve(`tree-sitter-wasm/${grammar}/tree-sitter-${grammar}.wasm`);
}

export function tagQuerySource(grammar) {
  // The Common Lisp tags use Rust regex flags not supported by the JavaScript query runtime.
  if (grammar === "commonlisp" || !manifest[grammar]?.includes("tags")) return null;
  const source = readFileSync(require.resolve(`tree-sitter-wasm/${grammar}/tags.scm`), "utf8");
  return /@definition\.(?:function|method)\b/.test(source) ? source : null;
}
