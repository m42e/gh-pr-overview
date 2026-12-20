import { appendFileSync } from "node:fs";
import { loadOverview, pluginOptions } from "./plugins.mjs";
import { parseArgs } from "node:util";
import { invocationDirectory, localScopeOptions, selectedLocalScope } from "./local-options.mjs";

export async function runSummary() {
  const { values } = parseArgs({ options: { ...localScopeOptions, ...pluginOptions } });
  const scope = selectedLocalScope(values);
  const { findChanges, findLocalChanges, renderOverview } = await loadOverview(invocationDirectory(), values.plugin);
  const { BASE_SHA, HEAD_SHA, PR_NUMBER, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env;
  const repositoryUrl = GITHUB_SERVER_URL && GITHUB_REPOSITORY && `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}`;
  const summary = scope
    ? renderOverview(await findLocalChanges(scope, invocationDirectory()), { scope })
    : renderOverview(await findChanges(BASE_SHA, HEAD_SHA), { repositoryUrl, prNumber: PR_NUMBER });
  if (GITHUB_STEP_SUMMARY) {
    appendFileSync(GITHUB_STEP_SUMMARY, summary);
  } else {
    process.stdout.write(summary);
  }
}
