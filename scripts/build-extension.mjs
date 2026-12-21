import { execFileSync } from "node:child_process";
import { copyFileSync, createWriteStream, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { zipFiles } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const { dependencies } = require("../package.json");
const runtime = relative(root, require.resolve("@vscode/tree-sitter-wasm")).split(sep).join("/");
const assetFile = /(?:\.(?:wasm|scm|json)$|\/(?:licen[cs]e|copying|notice)(?:[-._/]|$))/i;
const files = [];

function add(path) {
  files.push([join(root, path), path]);
}

function collect(dir, include) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) collect(path, include);
    else if (entry.isFile() && include(path)) add(path);
  }
}

for (const name of Object.keys(dependencies)) {
  collect(`node_modules/${name}`, (path) => path === runtime || assetFile.test(path));
}
collect("src", () => true);
add("LICENSE");

const arch = process.arch === "x64" ? "amd64" : process.arch;
const platform = process.platform === "win32" ? "windows" : process.platform;
const outputDir = resolve(root, "dist");
const output = join(outputDir, `gh-pr-overview-${platform}-${arch}${platform === "windows" ? ".exe" : ""}`);
const scratch = mkdtempSync(join(tmpdir(), "pr-overview-build-"));
try {
  const main = join(scratch, "main.mjs");
  const archive = join(scratch, "assets.zip");
  const config = join(scratch, "sea.json");
  copyFileSync(join(root, "gh-pr-overview"), main);
  await pipeline(zipFiles(files), createWriteStream(archive));
  writeFileSync(config, JSON.stringify({
    main,
    mainFormat: "module",
    output,
    disableExperimentalSEAWarning: true,
    useVfs: true,
    vfsArchive: archive,
  }));
  mkdirSync(outputDir, { recursive: true });
  execFileSync(process.execPath, ["--build-sea", config], { stdio: "inherit" });
  if (platform === "darwin") {
    execFileSync("codesign", ["--force", "--sign", "-", output], { stdio: "inherit" });
  }
  console.log(output);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
