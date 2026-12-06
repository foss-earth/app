/** Re-exports shared redaction from src/agent/redact.ts so dev bridge imports stay stable. */
export { isSensitiveSettingId, redactBridgeData, redactPageUrl } from "../agent/redact.ts";
