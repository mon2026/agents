import { pendingCeoDecisions } from "../domain/gates";
import { DECISION_TITLES, type DecisionId, type ProjectState } from "../domain/types";
import { completeChat, type LlmEnv } from "../llm";
import { replyToCeo } from "./main";
import {
  explainPlan,
  legalPlans,
  planNext,
  type DecisionSource,
  type Plan,
  type PlannerInput,
  type PlannerReasoning,
} from "./planner";
import { MAIN_AGENT, PLANNER_AGENT, workerById, workerTitle, type WorkerDef } from "./registry";

export interface PlannerDecision {
  plan: Plan;
  reasoning: PlannerReasoning;
  source: DecisionSource;
}

function extractJson(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function planLabel(plan: Plan): string {
  if (plan.kind === "handoff") return `handoff key=${plan.key} worker=${plan.workerId} title=${plan.title}`;
  if (plan.kind === "wait-ceo") return `wait-ceo pending=${plan.pending.join(",")}`;
  if (plan.kind === "track" || plan.kind === "wait-worker") return `${plan.kind} worker=${plan.workerId} ${plan.activity}`;
  return `${plan.kind} ${plan.report}`;
}

/** 把模型选出的下一步对回代码认定的合法选项。对不上就视为无效，交给规则兜底。 */
export function matchLegalPlan(input: PlannerInput, raw: Record<string, unknown>): Plan | null {
  const legal = legalPlans(input);
  const kind = textField(raw.kind);
  const key = textField(raw.key);
  const workerId = textField(raw.workerId);
  return (
    legal.find((plan) => {
      if (plan.kind !== kind) return false;
      if (plan.kind === "handoff") return plan.key === key;
      if (plan.kind === "track" || plan.kind === "wait-worker") return !workerId || plan.workerId === workerId;
      return true;
    }) ?? null
  );
}

function ruleDecision(input: PlannerInput, ctx: { name: string; idea: string; job?: string; jobLabel?: string | null }): PlannerDecision {
  const plan = planNext(input);
  const reasoning = explainPlan(input, ctx);
  return {
    plan,
    reasoning: { ...reasoning, source: "rule-fallback", model: null },
    source: "rule-fallback",
  };
}

function plannerContext(input: PlannerInput, ctx: { name: string; idea: string; job?: string; jobLabel?: string | null }): string {
  const pending = pendingCeoDecisions(input.stage, input.present, input.decisions);
  const legal = legalPlans(input).map((plan, i) => `${i + 1}. ${planLabel(plan)}`);
  return [
    `项目：${ctx.name}`,
    `CEO 想法：${ctx.idea}`,
    `阶段：${input.stage}`,
    `已完成交接物：${[...input.present].join("、") || "无"}`,
    `CEO 决定：${input.decisions.map((d) => `${d.id} ${d.outcome}：${d.note}`).join("；") || "无"}`,
    `待批准：${pending.join("、") || "无"}`,
    `研发状态：${input.engineering.status}`,
    `测试结论：${input.testVerdict}`,
    `当前任务：${ctx.job === "running" ? ctx.jobLabel || "进行中" : "空闲"}`,
    `合法选项（只能选其中一个）：\n${legal.join("\n")}`,
    '输出 JSON：{"kind":"","key":"","workerId":"","requirements":"","goals":"","progress":"","nextAction":"","why":""}',
    "why 必须是你根据上述上下文做出的推理，不要复述本说明。",
  ].join("\n");
}

/** Planner 先让模型在合法选项里决策；模型失败或选出非法步骤时，回退到规则 planNext / explainPlan。 */
export async function decidePlanner(
  env: LlmEnv,
  input: PlannerInput,
  ctx: { name: string; idea: string; job?: string; jobLabel?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<PlannerDecision> {
  const fallback = ruleDecision(input, ctx);
  const result = await completeChat(
    env,
    [
      { role: "system", content: PLANNER_AGENT.prompt },
      { role: "user", content: plannerContext(input, ctx) },
    ],
    fetcher,
  );
  if (!result) return fallback;
  const parsed = extractJson(result.text);
  if (!parsed) return fallback;
  const plan = matchLegalPlan(input, parsed);
  const why = textField(parsed.why);
  const requirements = textField(parsed.requirements);
  const goals = textField(parsed.goals);
  const progress = textField(parsed.progress);
  const nextAction = textField(parsed.nextAction);
  if (!plan || !why || !requirements || !goals || !progress || !nextAction) return fallback;

  const rule = explainPlan(input, ctx);
  return {
    plan,
    source: result.source,
    reasoning: {
      requirements,
      goals,
      progress,
      nextWorkerId: plan.kind === "handoff" || plan.kind === "track" || plan.kind === "wait-worker" ? plan.workerId : rule.nextWorkerId,
      nextWorkerTitle:
        plan.kind === "handoff" || plan.kind === "track" || plan.kind === "wait-worker"
          ? workerTitle(plan.workerId)
          : rule.nextWorkerTitle,
      nextAction,
      why,
      planKind: plan.kind,
      source: result.source,
      model: result.model,
    },
  };
}

function pendingNotice(project: ProjectState, input: PlannerInput): string {
  const pending = pendingCeoDecisions(project.stage, input.present, input.decisions);
  if (!pending.length) return "";
  const titles = pending.map((id) => `${id} ${DECISION_TITLES[id as DecisionId] ?? ""}`.trim());
  return `待你批准：${titles.join("、")}。请在「等待 CEO 拍板」作决定，对话不能代替门禁，也不能跳过 slug 确认。`;
}

/** Main 用自己的提示词回答 CEO。模型失败时回退到原规则汇报。门禁提醒由代码补上，不交给模型决定。 */
export async function composeMainReply(
  env: LlmEnv,
  project: ProjectState,
  input: PlannerInput,
  ceoText: string | undefined,
  history: { from: string; text: string }[],
  reasoning: PlannerReasoning,
  fetcher: typeof fetch = fetch,
): Promise<{ text: string; source: DecisionSource; model: string | null }> {
  const fallback = replyToCeo(project, input, ceoText);
  const pending = pendingCeoDecisions(project.stage, input.present, input.decisions);
  const recent = history
    .slice(-8)
    .map((m) => `${m.from}: ${m.text}`)
    .join("\n");
  const result = await completeChat(
    env,
    [
      { role: "system", content: MAIN_AGENT.prompt },
      {
        role: "user",
        content: [
          `项目：${project.name}（${project.slug}）`,
          `阶段：${project.stage}`,
          `CEO 想法：${project.idea}`,
          `当前任务：${project.job}${project.jobLabel ? ` / ${project.jobLabel}` : ""}`,
          project.lastError ? `上次失败：${project.lastError}` : "",
          `待批准（由代码判定，不可更改）：${pending.join("、") || "无"}`,
          `CEO 决定：${input.decisions.map((d) => `${d.id} ${d.outcome}：${d.note}`).join("；") || "无"}`,
          `Planner 最新判断：下一步 ${reasoning.nextAction}。原因：${reasoning.why}`,
          recent ? `最近对话：\n${recent}` : "",
          ceoText?.trim() ? `CEO 刚才说：${ceoText.trim()}` : "请向 CEO 做一次当前进展说明。",
          "请直接回答 CEO。说明进展、待批准事项和下一步。不要假装门禁已经通过。",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ],
    fetcher,
  );
  if (!result) return { text: fallback, source: "rule-fallback", model: null };
  let text = result.text;
  const notice = pendingNotice(project, input);
  if (notice && !pending.every((id) => text.includes(id))) text = `${text}\n${notice}`;
  if (notice && !text.includes("对话不能代替门禁")) text = `${text}\n对话不能代替门禁。`;
  return { text, source: result.source, model: result.model };
}

/** Worker 在写交接物或开工前，先用自己的提示词做一次决策。失败时回退到职责说明。门禁仍由调用方代码检查。 */
export async function decideWorker(
  env: LlmEnv,
  worker: WorkerDef | undefined,
  task: string,
  context: string,
  fetcher: typeof fetch = fetch,
): Promise<{ decision: string; source: DecisionSource; model: string | null }> {
  const fallback = worker ? `按职责执行：${worker.duty}` : `按任务执行：${task}`;
  if (!worker) return { decision: fallback, source: "rule-fallback", model: null };
  const result = await completeChat(
    env,
    [
      {
        role: "system",
        content: `${worker.prompt}\n你先根据任务做决策，再执行。只输出 JSON：{"decision":"你决定怎么做以及为什么"}。不能批准门禁，不能声称已经对外执行。不要输出密钥。`,
      },
      { role: "user", content: `任务：${task}\n${context}` },
    ],
    fetcher,
  );
  if (!result) return { decision: fallback, source: "rule-fallback", model: null };
  const parsed = extractJson(result.text);
  const decision = textField(parsed?.decision) || result.text.trim();
  if (!decision) return { decision: fallback, source: "rule-fallback", model: null };
  return { decision, source: result.source, model: result.model };
}

export function workerForRole(role: string): WorkerDef | undefined {
  return workerById(role);
}
