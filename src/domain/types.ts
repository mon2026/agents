export const STAGES = [
  "intake",
  "feasibility",
  "build",
  "ceo-external",
  "operate",
  "stopped",
] as const;
export type Stage = (typeof STAGES)[number];

export type RoleId =
  | "coordinator"
  | "product"
  | "research"
  | "monitor"
  | "engineering"
  | "qa"
  | "ops"
  | "growth"
  | "sales";

export type DecisionId = "D1" | "D2" | "D3" | "D4" | "D5";

export const DECISION_OUTCOMES: Record<DecisionId, readonly string[]> = {
  D1: ["做", "不做", "改方向", "只验证先不开发"],
  D2: ["批准", "不批准"],
  D3: ["批准", "不批准"],
  D4: ["批准", "不批准"],
  D5: ["继续", "转向", "停止"],
};

export const DECISION_TITLES: Record<DecisionId, string> = {
  D1: "是否进入可行性之后的开发",
  D2: "是否公开上线",
  D3: "是否花钱投放",
  D4: "是否对外报价和收款",
  D5: "继续、转向或停止",
};

export interface Decision {
  id: DecisionId;
  outcome: string;
  /** CEO 原文，必填。 */
  note: string;
  /** D3 的预算上限、D4 的价格或折扣边界。 */
  limit?: string;
  decidedAt: string;
  recordedBy: "ceo-console";
}

export type ExternalActionKind = "public_deploy" | "ad_spend" | "external_quote";

export const EXTERNAL_ACTION_DECISION: Record<ExternalActionKind, DecisionId> = {
  public_deploy: "D2",
  ad_spend: "D3",
  external_quote: "D4",
};

export const EXTERNAL_ACTION_TITLES: Record<ExternalActionKind, string> = {
  public_deploy: "在 Cloudflare 公开部署",
  ad_spend: "花钱投放",
  external_quote: "对外报价和收款",
};

export type JobStatus = "idle" | "running" | "error";

export interface Handoff {
  key: string;
  role: RoleId;
  title: string;
  path: string;
  content: string;
  source: "workers-ai" | "template";
  updatedAt: string;
  notionPageId?: string | null;
}

export interface AuditEntry {
  at: string;
  actor: RoleId | "ceo" | "system";
  event: string;
  detail?: string;
}

export interface ProjectState {
  slug: string;
  name: string;
  idea: string;
  stage: Stage;
  createdAt: string;
  updatedAt: string;
  job: JobStatus;
  jobLabel: string | null;
  lastError: string | null;
  /** 测试岗给出的结论。MVP 没有真实产品可测，保持「未测试」。 */
  testVerdict: "未测试" | "通过" | "不通过";
  notionPageId: string | null;
}

export interface ProjectSummary {
  slug: string;
  name: string;
  stage: Stage;
  createdAt: string;
  updatedAt: string;
}
