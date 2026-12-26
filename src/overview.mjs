import { findCommittedChanges } from "./analysis/changes.mjs";
import { findWorkingTreeChanges } from "./analysis/working-tree.mjs";
import { createPluginRegistry } from "./parsing/overview-plugins.mjs";
import { renderHtml, renderMarkdown } from "./report/overview.mjs";

export { escapeHtml } from "./report/overview.mjs";

export function createOverview({ plugins = [] } = {}) {
  const registry = createPluginRegistry(plugins);
  return {
    findChanges: (base, head, cwd = process.cwd(), { env } = {}) => findCommittedChanges(base, head, cwd, registry, env),
    findLocalChanges: (scope = "all", cwd = process.cwd()) => findWorkingTreeChanges(scope, cwd, registry),
    renderOverview: (files, options) => renderMarkdown(files, registry.plugins, options),
    renderHtmlOverview: (files, options) => renderHtml(files, registry.plugins, options),
  };
}

export const { findChanges, findLocalChanges, renderOverview, renderHtmlOverview } = createOverview();
