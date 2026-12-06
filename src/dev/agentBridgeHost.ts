/** Re-exports shared agent RPC host from src/agent/host.ts so dev bridge imports stay stable. */
export {
  AGENT_ACTION_METHODS,
  AGENT_METHODS,
  exposedAgentApp,
  handleAgentCall,
  resetAgentConsoleTap,
  type AgentRuntime,
  type ExposedAgentApp,
  type ExposedDiagnostics,
  type MapFrame,
} from "../agent/host.ts";
