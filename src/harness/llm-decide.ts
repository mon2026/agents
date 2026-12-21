import { pendingCeoDecisions, pendingContext } from "../domain/gates";
import { DECISION_TITLES, type DecisionId, type ProjectState } from "../domain/types";
import { completeChat, type LlmEnv } from "../llm";
import { replyToCeo, GATE_DECISION_RE } from "./main";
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

const PLAN_KINDS = new Set(["handoff", "wait-ceo", "engineering-start", "track", "wait-worker", "idle", "stopped"]);
/** 模型常把阶段名或角色名误写成 kind。这些值可以归一到当前合法选项，但不能用来跳过门禁。 */
const CONFUSED_KINDS = new Set([
  "intake",
  "feasibility",
  "build",
  "ceo-external",
  "operate",
  "planner",
  "main",
  "planner-agent",
]);

function planLabel(plan: Plan): string {
  if (plan.kind === "handoff") return `handoff key=${plan.key} worker=${plan.workerId} title=${plan.title}`;
  if (plan.kind === "wait-ceo") return `wait-ceo pending=${plan.pending.join(",")}`;
  if (plan.kind === "intent-fix") return `intent-fix intentSeq=${plan.intentSeq} ${plan.report}`;
  if (plan.kind === "intent-work") return `intent-work intentSeq=${plan.intentSeq} worker=${plan.workerId} title=${plan.title}`;
  if (plan.kind === "track" || plan.kind === "wait-worker") return `${plan.kind} worker=${plan.workerId} ${plan.activity}`;
  return `${plan.kind} ${plan.report}`;
}

function findLegalPlan(legal: Plan[], kind: string, key: string, workerId: string): Plan | null {
  return (
    legal.find((plan) => {
      if (plan.kind !== kind) return false;
      if (plan.kind === "handoff") return plan.key === key;
      if (plan.kind === "track" || plan.kind === "wait-worker") return !workerId || plan.workerId === workerId;
      return true;
    }) ?? null
  );
}

/**
 * 把模型选出的下一步对回代码认定的合法选项。
 * intake / planner 这类误写的 kind，若能唯一对上当前合法选项就归一；对不上则返回 null，由调用方重试。
 * engineering-start 这类真实步骤名若当前不合法，不归一，避免把跳过门禁的输出收成合法决定。
 */
export function matchLegalPlan(input: PlannerInput, raw: Record<string, unknown>): Plan | null {
  const legal = legalPlans(input);
  const kind = textField(raw.kind).toLowerCase();
  const key = textField(raw.key);
  const workerId = textField(raw.workerId);
  const exact = findLegalPlan(legal, kind, key, workerId);
  if (exact) return exact;
  if (PLAN_KINDS.has(kind) || !CONFUSED_KINDS.has(kind)) return null;

  const byKey = legal.filter((plan) => plan.kind === "handoff" && plan.key === key);
  if (byKey.length === 1) return byKey[0] ?? null;
  const byWorker = legal.filter(
    (plan) => (plan.kind === "handoff" || plan.kind === "track" || plan.kind === "wait-worker") && plan.workerId === workerId,
  );
  if (workerId && byWorker.length === 1) return byWorker[0] ?? null;
  if (legal.length === 1) return legal[0] ?? null;
  return null;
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
  const pending = pendingCeoDecisions(input.stage, input.present, input.decisions, pendingContext(input.engineering, input.testVerdict, input.socialChannels ?? undefined));
  const legal = legalPlans(input).map((plan, i) => `${i + 1}. ${planLabel(plan)}`);
  const eng = input.engineering;
  return [
    `项目：${ctx.name}`,
    `CEO 想法：${ctx.idea}`,
    `阶段：${input.stage}`,
    `已完成交接物：${[...input.present].join("、") || "无"}`,
    `CEO 决定：${input.decisions.map((d) => `${d.id} ${d.outcome}：${d.note}`).join("；") || "无"}`,
    `待批准：${pending.join("、") || "无"}`,
    `研发状态：${eng.status}`,
    `Cursor 运行状态：${eng.runStatus || "无"}`,
    `研发失败原因：${eng.status === "failed" ? eng.reason || "未记录" : "无"}`,
    `研发重试次数：${eng.retries ?? 0}`,
    `PR：${eng.prUrl || "无"}`,
    `测试结论：${input.testVerdict}`,
    executionContext(input),
    input.intents?.length
      ? `意图队列（Main/worker/CEO 消息产生的新意图，由你统一规划落地；处理完的会标记完成）：\n${input.intents
          .map((i) => `#${i.seq}［${i.kind}］来自 ${i.fromActor}：${i.text.slice(0, 120)}`)
          .join("\n")}`
      : "",
    `当前任务：${ctx.job === "running" ? ctx.jobLabel || "进行中" : "空闲"}`,
    `合法选项（只能选其中一个）：\n${legal.join("\n")}`,
    "kind 只能是：handoff、wait-ceo、engineering-start、intent-fix、intent-work、track、wait-worker、idle、stopped。",
    "不要把阶段名 intake、feasibility、build 或角色名 planner 写成 kind。",
    '示例 JSON：{"kind":"handoff","key":"idea-card","workerId":"product","requirements":"收成可验证的想法","goals":"写清给谁用","progress":"还没有交接物","nextAction":"派产品经理写想法卡","why":"intake 的第一份交接物还没写，前置已齐。"}',
    '输出 JSON：{"kind":"","key":"","workerId":"","requirements":"","goals":"","progress":"","nextAction":"","why":""}',
    "why 必须是你根据上述上下文做出的推理，不要复述本说明。",
  ].join("\n");
}

function acceptPlannerOutput(
  input: PlannerInput,
  ctx: { name: string; idea: string; job?: string; jobLabel?: string | null },
  result: { text: string; source: DecisionSource; model: string },
): PlannerDecision | null {
  const parsed = extractJson(result.text);
  if (!parsed) return null;
  const plan = matchLegalPlan(input, parsed);
  const why = textField(parsed.why);
  const requirements = textField(parsed.requirements);
  const goals = textField(parsed.goals);
  const progress = textField(parsed.progress);
  const nextAction = textField(parsed.nextAction);
  if (!plan || !why || !requirements || !goals || !progress || !nextAction) return null;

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

/** Planner 先让模型在合法选项里决策；输出非法时重试一次，仍失败才回退到规则 planNext / explainPlan。 */
export async function decidePlanner(
  env: LlmEnv,
  input: PlannerInput,
  ctx: { name: string; idea: string; job?: string; jobLabel?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<PlannerDecision> {
  const fallback = ruleDecision(input, ctx);
  const context = plannerContext(input, ctx);
  const ask = (user: string) =>
    completeChat(
      env,
      [
        { role: "system", content: PLANNER_AGENT.prompt },
        { role: "user", content: user },
      ],
      fetcher,
    );

  const first = await ask(context);
  if (first) {
    const accepted = acceptPlannerOutput(input, ctx, first);
    if (accepted) return accepted;
  }

  const retry = await ask(
    [
      context,
      "上一次输出不能采用。请重新选择，并且 kind 必须是合法枚举之一，同时对应上面某一个合法选项。",
      first ? `上一次输出：${first.text.slice(0, 800)}` : "上一次没有得到可用输出。",
      "只输出一个 JSON 对象，不要输出其他文字。",
    ].join("\n"),
  );
  if (!retry) return fallback;
  return acceptPlannerOutput(input, ctx, retry) ?? fallback;
}

function executionContext(input: PlannerInput): string {
  const executions = Object.values(input.executions ?? {}).filter(Boolean);
  if (!executions.length) return "对外动作执行状态：尚无记录";
  return `对外动作执行状态：${executions
    .map((item) => {
      const fail =
        item!.status === "failed"
          ? `，失败原因：${item!.lastError || item!.message}，已重试 ${item!.retries ?? 0} 次`
          : item!.status === "succeeded"
            ? `，已成功${item!.url ? `，地址 ${item!.url}` : ""}`
            : item!.message
              ? `，${item!.message}`
              : "";
      return `${item!.action || item!.kind} ${item!.status}${fail}`;
    })
    .join("；")}`;
}

function pendingNotice(project: ProjectState, input: PlannerInput): string {
  const pending = pendingCeoDecisions(project.stage, input.present, input.decisions, pendingContext(input.engineering, input.testVerdict, input.socialChannels ?? undefined));
  if (!pending.length) return "";
  const titles = pending.map((id) => `${id} ${DECISION_TITLES[id as DecisionId] ?? ""}`.trim());
  return `待你批准：${titles.join("、")}。可在 Telegram 群点按钮或到控制台「等待 CEO 拍板」决定。`;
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
  const pending = pendingCeoDecisions(project.stage, input.present, input.decisions, pendingContext(input.engineering, input.testVerdict, input.socialChannels ?? undefined));
  const eng = input.engineering;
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
          `研发状态：${eng.status}`,
          `Cursor 运行状态：${eng.runStatus || "无"}（运行中 / 成功 / 失败 / 取消以这里为准）`,
          `研发失败原因：${eng.status === "failed" || eng.runStatus === "CANCELLED" || eng.runStatus === "ERROR" ? eng.reason || project.lastError || "未记录" : "无"}`,
          `研发重试：已重试 ${eng.retries ?? 0} 次`,
          `PR：${eng.prUrl || "无"}`,
          eng.status === "failed" && (eng.retries ?? 0) >= 3 ? "研发多次失败，需要 CEO 决定是否继续。" : "",
          executionContext(input),
          `待批准（由代码判定，不可更改）：${pending.join("、") || "无"}`,
          `CEO 决定：${input.decisions.map((d) => `${d.id} ${d.outcome}：${d.note}`).join("；") || "无"}`,
          `Planner 最新判断：下一步 ${reasoning.nextAction}。原因：${reasoning.why}`,
          recent ? `最近对话：\n${recent}` : "",
          ceoText?.trim() ? `CEO 刚才说：${ceoText.trim()}` : "请向 CEO 做一次当前进展说明。",
          "请直接回答 CEO。说明进展、待批准事项和下一步。同一错误原因只说一次，不要重复同一段错误信息或链接。不要假装门禁已经通过。",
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
  // 只有 CEO 想用聊天直接批准/拒绝时才强调对话不能代替门禁；
  // 工作指令、进展询问等普通消息不说这句话。
  if (notice && ceoText && GATE_DECISION_RE.test(ceoText) && !text.includes("对话不能代替门禁")) {
    text = `${text}\n对话不能代替门禁：请在 Telegram 群点「批准/拒绝」按钮，或到控制台正式决定。`;
  }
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
