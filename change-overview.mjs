import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export * from "./src/overview.mjs";

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { runSummary } = await import("./src/cli/summary.mjs");
  try {
    await runSummary();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
