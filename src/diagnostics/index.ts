/**
 * What an app needs to say what went wrong on a device with no console (docs/diagnostics.md).
 * A page that shows no globe imports it, so it does not load the engine: the diagnostics that
 * draw in the scene are `foss-earth/diagnosticDrawing`.
 */
export { captureErrors, describeError, tapConsole, type CapturedError } from "@g-ai/tabs-ui/diagnostics";
export { buildReport, reportPage, type ReportParts, type ReportSetting } from "../app/diagnosticsCompatibility";
export { readBrowserReportDetails } from "@g-ai/tabs-ui/browser";
export {
  createIssueDraft, issueReportAttachment, issueReportFilename, redactIssueReport, validateIssueReporterConfig,
  type IssueReporterConfig, type IssueReportDraft, type IssueReportDraftInput,
} from "@g-ai/tabs-ui/diagnostics";
export { issueReporterFromBuild } from "../app/issueReporting";
export { effectiveReportSettings, reportSecrets, settingsNotAtDefaults, startAppDiagnostics, type AppDiagnostics, type AppDiagnosticsOptions, type DiagnosedRuntime } from "../app/appDiagnostics";
export { getAppIdentity, describeAppIdentity, describeAppIdentityBriefly, type AppIdentity } from "../app/appIdentity";
export { showReportOnly, wantsReportOnly } from "../app/reportOnly";
export { markBoot, markBootOnFrame, type BootFrames, type BootMark } from "../app/bootMarks";
export {
  browserTrailEnvironment, createSessionTrail, describePreviousVisit, stepKind, tidyStep, TRAIL_KEY_PREFIX, TRAIL_PING_KEY, TRAIL_STEPS_DEFAULT,
  type PreviousVisit, type SessionTrail, type SessionTrailOptions, type TrailEnvironment, type TrailRecord, type TrailStep,
} from "../app/diagnosticsCompatibility";
export { mountComparisonFeedback } from "../app/testing/comparisonFeedback";
