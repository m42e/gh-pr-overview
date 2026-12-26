import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { invocationDirectory } from "./src/cli/local-options.mjs";
import { runPreview as preview } from "./src/cli/preview.mjs";

export async function runPreview({ asExtension = false } = {}) {
  await preview({ cwd: invocationDirectory("preview"), overwrite: asExtension });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await runPreview();
}
