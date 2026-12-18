import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, extname, join } from "node:path";

const require = createRequire(import.meta.url);
const manifest = require("tree-sitter-wasm/manifest.json");
const wasmDir = dirname(require.resolve("@vscode/tree-sitter-wasm"));
const dedicated = new Set(["bash", "cpp", "javascript", "python", "rust", "tsx", "typescript"]);
const configWasm = new Map([
  ["json", "tree-sitter-json/tree-sitter-json.wasm"],
  ["yaml", "@tree-sitter-grammars/tree-sitter-yaml/tree-sitter-yaml.wasm"],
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
};
const extensions = new Map(Object.entries(aliases).flatMap(([grammar, list]) => list.split(" ").map((ext) => [ext, grammar])));
const filenames = new Map([
  [".bashrc", "bash"], [".bash_profile", "bash"], [".editorconfig", "editorconfig"],
  [".gitattributes", "gitattributes"], [".gitconfig", "git_config"], [".gitignore", "gitignore"],
  [".gitmodules", "git_config"], [".vimrc", "vim"], ["cmakelists.txt", "cmake"],
  ["containerfile", "dockerfile"], ["dockerfile", "dockerfile"], ["gemfile", "ruby"],
  ["gnumakefile", "make"], ["justfile", "just"], ["makefile", "make"], ["rakefile", "ruby"],
  ["requirements.txt", "requirements"], ["ssh_config", "ssh_config"],
]);

export const isConfigGrammar = (grammar) => configWasm.has(grammar);
export const hasDedicatedFunctions = (grammar) => dedicated.has(grammar);

export function grammarForPath(path) {
  const filename = basename(path).toLowerCase();
  if (filenames.has(filename)) return filenames.get(filename);
  if (/^(dockerfile|containerfile)\./.test(filename)) return "dockerfile";
  const suffix = extname(path);
  const ext = suffix.slice(1).toLowerCase();
  return suffix === ".C" ? "cpp" : extensions.get(ext) ?? (Object.hasOwn(manifest, ext) ? ext : undefined);
}

export function grammarAsset(grammar) {
  if (isConfigGrammar(grammar)) return require.resolve(configWasm.get(grammar));
  if (hasDedicatedFunctions(grammar)) return join(wasmDir, `tree-sitter-${grammar}.wasm`);
  return require.resolve(`tree-sitter-wasm/${grammar}/tree-sitter-${grammar}.wasm`);
}

export function tagQuerySource(grammar) {
  // The Common Lisp tags use Rust regex flags not supported by the JavaScript query runtime.
  if (grammar === "commonlisp" || !manifest[grammar]?.includes("tags")) return null;
  const source = readFileSync(require.resolve(`tree-sitter-wasm/${grammar}/tags.scm`), "utf8");
  return /@definition\.(?:function|method)\b/.test(source) ? source : null;
}
