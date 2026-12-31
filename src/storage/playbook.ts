/**
 * Unified lightweight Playbook & Site Profile storage (Layer 2 of wiz-browser experience).
 *
 * Stores site-level profiles (`<site>/_site.toml`) and reusable workflows (`<id>.toml`) in TOML:
 *   - Project-shared (Git): `<project>/.wiz-browser/playbooks/`
 *   - Personal (user):      `~/.wiz-browser/playbooks/`
 * Project files win over user files with the same id.
 * Safety rule preserved: `status = "draft"` playbooks/sites never run automatically until explicitly approved.
 */

export { type DistillSummary, distillFromHistory, distillFromLog, sessionHistory } from "./playbook/distill.ts";
export {
  brokenPlaybooks,
  listPlaybooks,
  listSites,
  loadPlaybook,
  loadSite,
  notFoundMessage,
  siteForPlaybook,
  userPlaybooksDir,
} from "./playbook/files.ts";
export {
  fillParams,
  type Playbook,
  type PlaybookFallback,
  type PlaybookKind,
  type PlaybookMode,
  type PlaybookOutput,
  type PlaybookScope,
  type PlaybookSpec,
  type PlaybookStepInput,
  parseFallback,
  parseMode,
  parseSteps,
  parseStopIf,
  parseWaitMs,
  requiredParams,
  resolvePlaybookUrl,
  type SiteLogin,
  type SitePage,
  type SiteProfile,
  type StopRule,
  type StopRuleInput,
  stepToSummary,
  validatePlaybookId,
  validatePlaybookRules,
  validateSiteId,
} from "./playbook/format.ts";
export { matchPlaybooks, playbooksFor, sitesFor } from "./playbook/match.ts";
export { loadCheckRecord, saveCheckRecord } from "./playbook/records.ts";
export { approvePlaybook, approveSite, deletePlaybook, deleteSite, savePlaybook, saveSite } from "./playbook/write.ts";
