import { handoffsForStage } from "./catalog";
import { SOCIAL_CHANNELS, socialChannelByActionKind, socialChannelByDecision } from "../external/social-channels";
import {
  DECISION_OUTCOMES,
  externalActionDecision,
  externalActionTitle,
  type Decision,
  type DecisionId,
  type ExternalActionKind,
  type ProjectState,
  type Stage,
} from "./types";

export class GateError extends Error {
  readonly status: number;
  constructor(message: string, status = 403) {
    super(message);
    this.name = "GateError";
    this.status = status;
  }
}

/** 同一编号以最后一次 CEO 决定为准；历史保留在决定记录里。 */
export function latestDecisions(history: Decision[]): Partial<Record<DecisionId, Decision>> {
  const out: Partial<Record<DecisionId, Decision>> = {};
  for (const d of history) out[d.id] = d;
  return out;
}

export function isApproved(history: Decision[], id: DecisionId): boolean {
  const d = latestDecisions(history)[id];
  if (!d) return false;
  return id === "D1" ? d.outcome === "做" : d.outcome === "批准";
}

export interface DecisionInput {
  id: DecisionId;
  outcome: string;
  note: string;
  limit?: string;
  /** 决定从哪里记录；默认控制台。Telegram 一键批准传 ceo-telegram。 */
  recordedBy?: "ceo-console" | "ceo-telegram";
}

export function validateDecision(
  project: Pick<ProjectState, "stage" | "testVerdict">,
  presentHandoffs: ReadonlySet<string>,
  input: DecisionInput,
): void {
  const allowed = DECISION_OUTCOMES[input.id];
  if (!allowed) throw new GateError(`未知的决定编号：${input.id}`, 400);
  if (!allowed.includes(input.outcome)) {
    throw new GateError(`${input.id} 只能选：${allowed.join(" / ")}`, 400);
  }
  if (!input.note || !input.note.trim()) {
    throw new GateError("必须填写 CEO 原文，没有原文视为未批准", 400);
  }

  const { stage } = project;
  if (stage === "stopped") throw new GateError("项目已停止，不再接受决定", 409);

  const channel = socialChannelByDecision(input.id);
  if (channel) {
    if (stage !== "ceo-external" && stage !== "operate") {
      throw new GateError(`${input.id} 只能在 ceo-external 或 operate 阶段作出，当前阶段为 ${stage}`, 409);
    }
    if (input.outcome !== "批准") return;
    if (project.testVerdict !== "通过") {
      throw new GateError(`测试结论为「${project.testVerdict}」，测试未通过不能批准${channel.name}发帖`, 409);
    }
    return;
  }

  switch (input.id) {
    case "D1":
      if (stage !== "feasibility") {
        throw new GateError(`D1 只能在 feasibility 阶段作出，当前阶段为 ${stage}`, 409);
      }
      if (!presentHandoffs.has("feasibility")) {
        throw new GateError("可行性备忘录尚未完成，不能作 D1 决定", 409);
      }
      return;
    case "D2":
    case "D3":
    case "D4":
      if (stage !== "ceo-external" && stage !== "operate") {
        throw new GateError(`${input.id} 只能在 ceo-external 或 operate 阶段作出，当前阶段为 ${stage}`, 409);
      }
      if (input.outcome !== "批准") return;
      if (input.id === "D2" && project.testVerdict !== "通过") {
        throw new GateError(`测试结论为「${project.testVerdict}」，测试未通过不能批准公开上线`, 409);
      }
      if ((input.id === "D3" || input.id === "D4") && !input.limit?.trim()) {
        throw new GateError(
          input.id === "D3" ? "批准投放必须写明预算上限" : "批准对外报价必须写明价格或折扣边界",
          400,
        );
      }
      return;
    case "D5":
      if (stage === "intake") throw new GateError("intake 阶段还不能作 D5 决定", 409);
      return;
  }
}

export function stageAfterDecision(stage: Stage, d: DecisionInput): Stage {
  const channel = socialChannelByDecision(d.id);
  if (channel) {
    return d.outcome === "批准" && stage === "ceo-external" ? "operate" : stage;
  }
  switch (d.id) {
    case "D1":
      if (d.outcome === "做") return "build";
      if (d.outcome === "不做") return "stopped";
      return "feasibility";
    case "D2":
    case "D3":
    case "D4":
      return d.outcome === "批准" && stage === "ceo-external" ? "operate" : stage;
    case "D5":
      if (d.outcome === "停止") return "stopped";
      if (d.outcome === "转向") return "feasibility";
      return stage;
  }
  return stage;
}

/** 角色 agent 生成交接物之前的门禁。build 阶段的交接物必须有 CEO 的 D1「做」；operate 阶段（长期监控等）必须已公开上线运营。 */
export function assertCanGenerate(
  project: Pick<ProjectState, "stage">,
  history: Decision[],
  handoffStage: "intake" | "feasibility" | "build" | "operate",
): void {
  if (project.stage === "stopped") throw new GateError("项目已停止，不再派工", 409);
  if (handoffStage === "build") {
    if (!isApproved(history, "D1")) {
      throw new GateError("CEO 尚未批准开发（D1 不是「做」），build 阶段各岗位不得开工");
    }
    if (!["build", "ceo-external", "operate"].includes(project.stage)) {
      throw new GateError(`build 阶段交接物不能在 ${project.stage} 阶段生成`, 409);
    }
    return;
  }
  if (handoffStage === "operate") {
    if (project.stage !== "operate") {
      throw new GateError(`运营期交接物（竞品长期监控等）要等公开上线运营后再做，当前阶段 ${project.stage}`, 409);
    }
    return;
  }
  if (handoffStage === "intake" && project.stage === "feasibility") return;
  if (project.stage !== handoffStage) {
    throw new GateError(`${handoffStage} 阶段交接物不能在 ${project.stage} 阶段生成`, 409);
  }
}

/** 研发流水线（建仓、Cursor 写代码）开工前的门禁：D1「做」且需求与研发计划已齐。 */
export function assertCanStartEngineering(
  project: Pick<ProjectState, "stage">,
  history: Decision[],
  present: ReadonlySet<string>,
): void {
  if (project.stage === "stopped") throw new GateError("项目已停止，研发不得开工", 409);
  if (!isApproved(history, "D1")) {
    throw new GateError("CEO 尚未批准开发（D1 不是「做」），不得建仓或写代码");
  }
  if (!["build", "ceo-external", "operate"].includes(project.stage)) {
    throw new GateError(`当前阶段 ${project.stage} 不能启动研发`, 409);
  }
  for (const key of ["requirements-acceptance", "engineering-delivery"]) {
    if (!present.has(key)) throw new GateError("第一期需求与验收、研发计划尚未完成，研发不能开工", 409);
  }
}

export interface ExternalActionCheck {
  allowed: boolean;
  decision: DecisionId;
  reason: string;
}

/** 对外动作（公开部署、花钱投放、对外报价收款、各社媒渠道发帖）只看本项目自己的 CEO 决定。 */
export function checkExternalAction(
  project: Pick<ProjectState, "stage" | "testVerdict" | "socialChannels">,
  history: Decision[],
  kind: ExternalActionKind,
): ExternalActionCheck {
  const decision = externalActionDecision(kind);
  const title = externalActionTitle(kind);
  if (!decision) return { allowed: false, decision: "D2", reason: `未知的对外动作：${kind}` };
  if (project.stage !== "ceo-external" && project.stage !== "operate") {
    return { allowed: false, decision, reason: `当前阶段 ${project.stage} 不允许「${title}」` };
  }
  if (!isApproved(history, decision)) {
    return { allowed: false, decision, reason: `CEO 尚未批准「${title}」（${decision}）` };
  }
  if (kind === "public_deploy" && project.testVerdict !== "通过") {
    return { allowed: false, decision, reason: "测试未通过，不能公开部署" };
  }
  const channel = socialChannelByActionKind(kind);
  if (channel) {
    const enabled = project.socialChannels === null || project.socialChannels === undefined
      ? true
      : project.socialChannels.includes(channel.id);
    if (!enabled) {
      return { allowed: false, decision, reason: `本项目未开启${channel.name}发帖渠道` };
    }
    if (project.testVerdict !== "通过") {
      return { allowed: false, decision, reason: "测试未通过，不能在社媒发帖" };
    }
  }
  return { allowed: true, decision, reason: `CEO 已批准「${title}」（${decision}）` };
}

/** 交接物齐套后自动推进的阶段：intake → feasibility，build → ceo-external。 */
export function stageAfterHandoffs(stage: Stage, present: ReadonlySet<string>): Stage {
  if (stage === "intake" && present.has("idea-card")) return "feasibility";
  if (stage === "build" && handoffsForStage("build").every((h) => present.has(h.key))) {
    return "ceo-external";
  }
  return stage;
}

export const MAX_ENGINEERING_RETRIES = 3;
/** D2/D3/D4 执行失败后自动修正并重试的上限。 */
export const MAX_EXTERNAL_RETRIES = 3;

/** 仓库名、文件路径、工作流写入被拒这类问题可以自动修正后重试。缺凭据要等 CEO 配置，不自动重试。 */
export function canAutoFixExternal(reason: string): boolean {
  if (/测试未通过|测试尚未完成|尚未批准|不能公开部署|不能在.*发帖|未开启.*渠道|超过.*预算|超过.*价格|缺少 [A-Z_]|没有可发布的草稿/.test(reason)) {
    return false;
  }
  return true;
}

export interface PendingContext {
  engineeringStatus?: string;
  engineeringRetries?: number;
  testVerdict?: string;
  /** 各社媒渠道是否开启、草稿是否就绪，key 是渠道 id。 */
  socialChannels?: Record<string, { enabled: boolean; draftReady: boolean }>;
}

/** 研发多次失败后，需要 CEO 决定是否继续。 */
export function engineeringRetriesExhausted(ctx?: PendingContext): boolean {
  return ctx?.engineeringStatus === "failed" && (ctx.engineeringRetries ?? 0) >= MAX_ENGINEERING_RETRIES;
}

/** 当前阶段在等 CEO 的哪些决定，给控制台展示。研发未完成或测试未通过时，不把 D2/D3/D4 当成可批准项。 */
export function pendingCeoDecisions(
  stage: Stage,
  present: ReadonlySet<string>,
  history: Decision[],
  ctx?: PendingContext,
): DecisionId[] {
  const latest = latestDecisions(history);
  if (stage === "feasibility" && present.has("feasibility")) {
    const lastD1 = history.findLastIndex((d) => d.id === "D1");
    const lastPivot = history.findLastIndex((d) => d.id === "D5" && d.outcome === "转向");
    const d1 = latest.D1;
    if (!d1 || d1.outcome === "改方向" || lastPivot > lastD1) return ["D1"];
    return [];
  }
  if (stage === "ceo-external" || stage === "operate") {
    if (engineeringRetriesExhausted(ctx) && !latest.D5) return ["D5"];
  }
  if (stage === "ceo-external") {
    const engineeringDone = ctx?.engineeringStatus === "test-passed" && ctx?.testVerdict === "通过";
    if (!engineeringDone) return [];
    const pending: DecisionId[] = (["D2", "D3", "D4"] as const).filter((id) => !latest[id]);
    for (const channel of SOCIAL_CHANNELS) {
      const state = ctx?.socialChannels?.[channel.id];
      if (state?.enabled && state?.draftReady && !latest[channel.decisionId]) pending.push(channel.decisionId);
    }
    return pending;
  }
  if (stage === "operate") {
    const pending: DecisionId[] = [];
    for (const channel of SOCIAL_CHANNELS) {
      const state = ctx?.socialChannels?.[channel.id];
      if (state?.enabled && state?.draftReady && !latest[channel.decisionId]) pending.push(channel.decisionId);
    }
    return pending;
  }
  return [];
}

export function pendingContext(
  engineering: { status: string; retries?: number },
  testVerdict: string,
  socialChannels?: Record<string, { enabled: boolean; draftReady: boolean }>,
): PendingContext {
  return {
    engineeringStatus: engineering.status,
    engineeringRetries: engineering.retries ?? 0,
    testVerdict,
    socialChannels,
  };
}
