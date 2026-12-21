import { MAX_ENGINEERING_RETRIES, MAX_EXTERNAL_RETRIES, pendingCeoDecisions, pendingContext } from "../domain/gates";
import { DECISION_TITLES, type Decision, type DecisionId, type ProjectState } from "../domain/types";
import { explainPlan, planNext, type PlannerInput, type PlannerReasoning } from "./planner";

export interface CeoReport {
  waitingForCeo: boolean;
  pending: string[];
  summary: string;
}

/** Main 只根据项目状态给 CEO 写汇报，不派工。 */
export function reportToCeo(project: ProjectState, input: PlannerInput): CeoReport {
  const pending = pendingCeoDecisions(project.stage, input.present, input.decisions, pendingContext(input.engineering, input.testVerdict, input.socialChannels ?? undefined));
  const plan = planNext(input);
  if (project.stage === "stopped") {
    return { waitingForCeo: false, pending: [], summary: `项目「${project.name}」已停止。` };
  }
  if (input.engineering.status === "failed" && (input.engineering.retries ?? 0) >= MAX_ENGINEERING_RETRIES) {
    return {
      waitingForCeo: true,
      pending: pending.length ? pending : ["D5"],
      summary: `研发多次失败，需要 CEO 决定是否继续。${input.engineering.reason ? `原因：${input.engineering.reason}` : ""}`.trim(),
    };
  }
  if (pending.length) {
    return {
      waitingForCeo: true,
      pending,
      summary: `项目「${project.name}」停在门禁，需要 CEO 决定 ${pending.join("、")}。`,
    };
  }
  const failedExternal = Object.values(input.executions ?? {}).find((item) => item?.status === "failed");
  if (failedExternal && plan.kind === "wait-ceo") {
    const err = failedExternal.lastError || failedExternal.message;
    const report = err && plan.report.includes(err) ? plan.report.split(err).join("（原因见上）") : plan.report;
    return {
      waitingForCeo: true,
      pending: plan.pending,
      summary: `项目「${project.name}」${failedExternal.action || failedExternal.kind}失败：${err}。${report}`,
    };
  }
  if (failedExternal) {
    return {
      waitingForCeo: false,
      pending: [],
      summary: `项目「${project.name}」${failedExternal.action || failedExternal.kind}失败：${failedExternal.lastError || failedExternal.message}。将自动修正后重试（已重试 ${failedExternal.retries ?? 0}/${MAX_EXTERNAL_RETRIES}）。`,
    };
  }
  if (input.engineering.status === "failed") {
    return {
      waitingForCeo: false,
      pending: [],
      summary: `项目「${project.name}」研发失败：${input.engineering.reason || project.lastError || "Cursor 运行未正常结束"}。将回炉重试（已重试 ${input.engineering.retries ?? 0}/${MAX_ENGINEERING_RETRIES}）。`,
    };
  }
  if (project.job === "running") {
    return {
      waitingForCeo: false,
      pending: [],
      summary: `项目「${project.name}」正在推进：${project.jobLabel ?? "岗位工作中"}。`,
    };
  }
  if (plan.kind === "track" || plan.kind === "wait-worker") {
    return { waitingForCeo: false, pending: [], summary: `项目「${project.name}」：${plan.activity}。` };
  }
  return {
    waitingForCeo: false,
    pending: [],
    summary: `项目「${project.name}」当前阶段 ${project.stage}。${plan.kind === "idle" ? plan.report : ""}`.trim(),
  };
}

export function ceoNotes(decisions: Decision[]): string[] {
  return decisions.map((d) => `${d.id} ${d.outcome}：${d.note}`);
}

export interface ChatMessage {
  seq: number;
  at: string;
  from: "ceo" | "main";
  text: string;
}

/** 想用聊天做门禁批准/拒绝的措辞：只有这类消息才提醒「对话不能代替门禁」。 */
export const GATE_DECISION_RE = /(批准|同意|批一下|准了|通过|不批|不批准|拒绝|驳回|否了|准许)/;

function pendingLine(pending: string[], ceoText?: string): string {
  if (!pending.length) return "当前没有待你批准的事项。";
  const titles = pending.map((id) => `${id} ${DECISION_TITLES[id as DecisionId] ?? ""}`.trim());
  const list = `待你批准：${titles.join("、")}。`;
  // 只有 CEO 想用聊天直接批准/拒绝时才强调对话不能代替门禁；
  // 工作指令、进展询问等普通消息只告知哪里可以批，不说这句话。
  if (ceoText && GATE_DECISION_RE.test(ceoText)) {
    return `${list}对话不能代替门禁：请在 Telegram 群点「批准/拒绝」按钮，或到控制台「等待 CEO 拍板」正式决定。`;
  }
  return `${list}可在 Telegram 群点按钮或到控制台「等待 CEO 拍板」决定。`;
}

function nextLine(reasoning: PlannerReasoning, reasonText: string | null): string {
  // 原因已在「进展」里说过时，下一步和原因里再出现就折叠，避免同一条错误刷屏。
  const collapse = (s: string) =>
    reasonText && reasonText.length >= 16 && s.includes(reasonText)
      ? s
          .split(reasonText)
          .join("（原因见上）")
          .replace(/（原因见上）[。，、\s]*(（原因见上）)+/g, "（原因见上）")
      : s;
  const action = collapse(reasoning.nextAction).replace(/[。．.]+$/, "");
  return `下一步：${action}。原因：${collapse(reasoning.why)}`;
}

/** Main 根据项目状态回复 CEO：进展、待批准事项、下一步。不派工，不代替门禁。 */
export function replyToCeo(
  project: ProjectState,
  input: PlannerInput,
  ceoText?: string,
): string {
  const report = reportToCeo(project, input);
  const reasoning = explainPlan(input, {
    name: project.name,
    idea: project.idea,
    job: project.job,
    jobLabel: project.jobLabel,
  });
  const eng = input.engineering;
  const reasonText = eng.reason || project.lastError || null;
  const lines = [
    ceoText?.trim() ? `收到：「${ceoText.trim()}」。` : `我是 Main，只和你沟通项目「${project.name}」。`,
    `进展：${report.summary}`,
    pendingLine(report.pending, ceoText),
    nextLine(reasoning, reasonText && report.summary.includes(reasonText) ? reasonText : null),
  ];
  const shown = lines.join("\n");
  lines.push(
    `研发：${eng.status}${eng.runStatus ? `，Cursor ${eng.runStatus}` : ""}${
      eng.reason && !shown.includes(eng.reason) ? `，${eng.reason}` : ""
    }。重试 ${eng.retries ?? 0} 次。${eng.prUrl ? `PR：${eng.prUrl}` : "尚无 PR。"}`,
  );
  const executions = Object.values(input.executions ?? {}).filter(Boolean);
  if (executions.length) {
    lines.push(
      `对外动作：${executions
        .map((item) => {
          const fail = item!.status === "failed" ? `，原因：${item!.lastError || item!.message}，已重试 ${item!.retries ?? 0} 次` : "";
          if (item!.status === "succeeded") {
            return `${item!.action || item!.kind} 已成功${item!.url ? `，地址 ${item!.url}` : ""}`;
          }
          return `${item!.action || item!.kind} ${item!.status}${fail}`;
        })
        .join("；")}`,
    );
  }
  const shownAll = lines.join("\n");
  if (project.lastError && !shownAll.includes(project.lastError) && !(reasonText && project.lastError.includes(reasonText) && shownAll.includes(reasonText))) {
    lines.push(`上次失败：${project.lastError}`);
  }
  lines.push("开发、上线、花钱、报价和各社媒渠道发帖仍须你在门禁表单里逐项明确批准；批准后才会真正执行。");
  return lines.join("\n");
}
