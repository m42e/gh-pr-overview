import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { invocationDirectory, localScopeOptions, selectedLocalScope } from "./local-options.mjs";
import { findChanges, findLocalChanges, renderOverview } from "../overview.mjs";

export async function runSummary() {
  const { values } = parseArgs({ options: localScopeOptions });
  const scope = selectedLocalScope(values);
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
