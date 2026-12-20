import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const pluginOptions = { plugin: { type: "string", multiple: true } };

export async function loadOverview(cwd, specifiers = []) {
  const { createOverview } = await import("../overview.mjs");
  const require = createRequire(join(cwd, "package.json"));
  const plugins = [];
  for (const specifier of specifiers) {
    try {
      const module = await import(pathToFileURL(require.resolve(specifier)).href);
      plugins.push(module.default ?? module);
    } catch (error) {
      throw new Error(`Cannot load overview plugin "${specifier}": ${error.message}`, { cause: error });
    }
  }
  return createOverview({ plugins });
}
