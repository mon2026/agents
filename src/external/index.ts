export { channelStatus, deployMissing, adsMissing, quoteMissing, twitterMissing, COMPANY_WORKER_NAME } from "./config";
export type { ExternalEnv } from "./config";
export { parseMoney } from "./limits";
export { startPublicDeploy, pollPublicDeploy } from "./deploy";
export { isWorkflowWriteDenied } from "./direct-deploy";
export { executeAdSpend } from "./ads";
export { executeExternalQuote } from "./quote";
export { executeTweet } from "./twitter";
export { executeRedditPost } from "./reddit";
export { PUBLIC_DEPLOY_WORKFLOW } from "./workflow";

export type ExternalExecStatus = "idle" | "running" | "succeeded" | "failed";

export interface ExternalExecution {
  kind: "public_deploy" | "ad_spend" | "external_quote" | `social_post:${string}`;
  status: ExternalExecStatus;
  executed: boolean;
  message: string;
  url: string | null;
  at: string | null;
  /** 失败后已自动重试的次数。 */
  retries?: number;
  /** 最近一次失败原因，含动作名。成功后清空。 */
  lastError?: string | null;
  /** 失败动作的中文名，给 Planner 和 Main 看。 */
  action?: string | null;
}

export const EMPTY_EXECUTION = (kind: ExternalExecution["kind"]): ExternalExecution => ({
  kind,
  status: "idle",
  executed: false,
  message: "尚未执行",
  url: null,
  at: null,
  retries: 0,
  lastError: null,
  action: null,
});
