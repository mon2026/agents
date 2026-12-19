export { channelStatus, deployMissing, adsMissing, quoteMissing, COMPANY_WORKER_NAME } from "./config";
export type { ExternalEnv } from "./config";
export { parseMoney } from "./limits";
export { startPublicDeploy, pollPublicDeploy } from "./deploy";
export { executeAdSpend } from "./ads";
export { executeExternalQuote } from "./quote";
export { PUBLIC_DEPLOY_WORKFLOW } from "./workflow";

export type ExternalExecStatus = "idle" | "running" | "succeeded" | "failed";

export interface ExternalExecution {
  kind: "public_deploy" | "ad_spend" | "external_quote";
  status: ExternalExecStatus;
  executed: boolean;
  message: string;
  url: string | null;
  at: string | null;
}

export const EMPTY_EXECUTION = (kind: ExternalExecution["kind"]): ExternalExecution => ({
  kind,
  status: "idle",
  executed: false,
  message: "尚未执行",
  url: null,
  at: null,
});
