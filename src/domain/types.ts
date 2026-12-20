export const STAGES = [
  "intake",
  "feasibility",
  "build",
  "ceo-external",
  "operate",
  "stopped",
] as const;
export type Stage = (typeof STAGES)[number];

/** Worker 角色 id。具体名单以 harness 注册表为准，新增角色不必改这个类型。 */
export type RoleId = string;

import { SOCIAL_CHANNELS, isSocialActionKind, socialChannelByActionKind, type SocialDecisionId } from "../external/social-channels";

export type HarnessActor = "main" | "planner" | "ceo" | "system" | RoleId;

/** D1–D5 是核心门禁；社媒发帖门禁（D6 起）由渠道注册表提供，加渠道即自动扩展。 */
export type DecisionId = "D1" | "D2" | "D3" | "D4" | "D5" | SocialDecisionId;

const CORE_DECISION_OUTCOMES: Record<"D1" | "D2" | "D3" | "D4" | "D5", readonly string[]> = {
  D1: ["做", "不做", "改方向", "只验证先不开发"],
  D2: ["批准", "不批准"],
  D3: ["批准", "不批准"],
  D4: ["批准", "不批准"],
  D5: ["继续", "转向", "停止"],
};

export const DECISION_OUTCOMES: Record<DecisionId, readonly string[]> = {
  ...CORE_DECISION_OUTCOMES,
  ...(Object.fromEntries(SOCIAL_CHANNELS.map((c) => [c.decisionId, ["批准", "不批准"]])) as unknown as Record<
    SocialDecisionId,
    readonly string[]
  >),
};

const CORE_DECISION_TITLES: Record<"D1" | "D2" | "D3" | "D4" | "D5", string> = {
  D1: "是否进入可行性之后的开发",
  D2: "是否公开上线",
  D3: "是否花钱投放",
  D4: "是否对外报价和收款",
  D5: "继续、转向或停止",
};

export const DECISION_TITLES: Record<DecisionId, string> = {
  ...CORE_DECISION_TITLES,
  ...(Object.fromEntries(SOCIAL_CHANNELS.map((c) => [c.decisionId, c.decisionTitle])) as unknown as Record<SocialDecisionId, string>),
};

export interface Decision {
  id: DecisionId;
  outcome: string;
  /** CEO 原文，必填。 */
  note: string;
  /** D3 的预算上限、D4 的价格或折扣边界。 */
  limit?: string;
  decidedAt: string;
  recordedBy: "ceo-console" | "ceo-telegram";
}

/** 对外动作：核心动作 + 社媒发帖（social_post:<渠道 id>，渠道来自注册表）。 */
export type ExternalActionKind = "public_deploy" | "ad_spend" | "external_quote" | `social_post:${string}`;

export function isExternalActionKind(kind: string): kind is ExternalActionKind {
  if (kind === "public_deploy" || kind === "ad_spend" || kind === "external_quote") return true;
  return isSocialActionKind(kind);
}

export function externalActionDecision(kind: ExternalActionKind): DecisionId {
  if (kind === "public_deploy") return "D2";
  if (kind === "ad_spend") return "D3";
  if (kind === "external_quote") return "D4";
  return socialChannelByActionKind(kind)!.decisionId;
}

export function externalActionTitle(kind: ExternalActionKind): string {
  if (kind === "public_deploy") return "在 Cloudflare 公开部署";
  if (kind === "ad_spend") return "花钱投放";
  if (kind === "external_quote") return "对外报价和收款";
  return socialChannelByActionKind(kind)!.actionTitle;
}

export type JobStatus = "idle" | "running" | "error";

export type HandoffSource = "workers-ai" | "deepseek" | "template";

export interface Handoff {
  key: string;
  role: RoleId;
  title: string;
  path: string;
  content: string;
  source: HandoffSource;
  /** 实际使用的模型名；模板占位稿为 null。 */
  model: string | null;
  updatedAt: string;
  notionPageId?: string | null;
}

export interface AuditEntry {
  at: string;
  actor: HarnessActor;
  event: string;
  detail?: string;
}

/** Agent 意图：Main/worker/CEO 消息路由产生的新意图，统一进 Planner 队列规划落地。 */
export interface AgentIntent {
  seq: number;
  at: string;
  /** 谁产生的：ceo-telegram / ceo-console / main / worker id。 */
  fromActor: string;
  /** direction（改方向重做）/ continue（继续推进）/ follow-up（跟进）等。 */
  kind: string;
  /** 意图原文。 */
  text: string;
  status: "queued" | "done";
}

export type InvocationStatus = "running" | "succeeded" | "failed";

/** Planner 调用某个 worker 的一次记录：谁、输入、产出、成败。 */
export interface WorkerInvocation {
  seq: number;
  startedAt: string;
  finishedAt: string | null;
  workerId: string;
  workerTitle: string;
  task: string;
  input: string;
  output: string | null;
  status: InvocationStatus;
  error: string | null;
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
  /** 当前正在干活的 worker id；空闲时为 null。 */
  currentWorker: string | null;
  /** 测试岗给出的结论。MVP 没有真实产品可测，保持「未测试」。 */
  testVerdict: "未测试" | "通过" | "不通过";
  notionPageId: string | null;
  /** 上一次已推送到 Telegram 群的待批集合（阶段:决定编号），用于同一批只推一次。 */
  telegramPendingKey?: string | null;
  /** 开启的社媒发帖渠道 id。null = 市场运营还没给建议（按全部开启处理）。CEO 可在控制台调整。 */
  socialChannels?: string[] | null;
}

/**
 * 研发流水线（CEO 批准开发后）：建本项目独立 GitHub 仓库 → Cursor Cloud Agent 写代码并开 PR →
 * CI 通过后研发侧自动合并（产品仓库 PR 不需要 CEO 批准）→ 测试岗实测并登记结论，不通过退回研发 →
 * 测试通过后运维部署到本项目独立 Worker 的内部预览并登记地址。公开上线仍走 D2。
 */
export type EngineeringStatus =
  | "not-started"
  | "waiting-config"
  | "creating-repo"
  | "coding"
  /** PR 已开，等 CI 通过后自动合并。 */
  | "committed"
  /** 已合并，等测试岗登记结论。 */
  | "testing"
  /** 测试通过，可以部署内部预览。 */
  | "test-passed"
  | "failed";

export interface EngineeringState {
  status: EngineeringStatus;
  /** 等待配置或失败的原因；不含任何密钥。 */
  reason: string | null;
  repoUrl: string | null;
  repoSource: "github-token" | "ceo-provided" | null;
  cursorAgentId: string | null;
  cursorAgentUrl: string | null;
  cursorRunId: string | null;
  runStatus: string | null;
  branch: string | null;
  prUrl: string | null;
  summary: string | null;
  polls: number;
  /** 已合并的 PR；退回修复后只认新的 PR。 */
  mergedPrUrl: string | null;
  mergedAt: string | null;
  /** CI 失败或测试不通过后退回研发的次数。 */
  fixRounds: number;
  /** Cursor 运行非正常结束后自动回炉的次数。 */
  retries: number;
  testNote: string | null;
  /** 内部预览部署地址（非公开上线）。 */
  deployUrl: string | null;
  deployNote: string | null;
  deployedAt: string | null;
  /** D2 批准后公开部署的地址。 */
  publicUrl: string | null;
  publicDeployedAt: string | null;
  /** 公开上线后发现的生产问题。修好并重新公开部署前保持打开。 */
  productionIssue: string | null;
  /** 生产问题退回研发的次数。两次仍未解决就停下来等 CEO。 */
  productionFixRounds: number;
  updatedAt: string | null;
}

export const EMPTY_ENGINEERING: EngineeringState = {
  status: "not-started",
  reason: null,
  repoUrl: null,
  repoSource: null,
  cursorAgentId: null,
  cursorAgentUrl: null,
  cursorRunId: null,
  runStatus: null,
  branch: null,
  prUrl: null,
  summary: null,
  polls: 0,
  mergedPrUrl: null,
  mergedAt: null,
  fixRounds: 0,
  retries: 0,
  testNote: null,
  deployUrl: null,
  deployNote: null,
  deployedAt: null,
  publicUrl: null,
  publicDeployedAt: null,
  productionIssue: null,
  productionFixRounds: 0,
  updatedAt: null,
};

export interface ProjectSummary {
  slug: string;
  name: string;
  stage: Stage;
  createdAt: string;
  updatedAt: string;
  /** CEO 想法原文（用于 Telegram 群消息的相似项目匹配）。 */
  idea?: string;
}
