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
    return {
      waitingForCeo: true,
      pending: plan.pending,
      summary: `项目「${project.name}」${failedExternal.action || failedExternal.kind}失败：${failedExternal.lastError || failedExternal.message}。${plan.report}`,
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

function pendingLine(pending: string[]): string {
  if (!pending.length) return "当前没有待你批准的事项。";
  const titles = pending.map((id) => `${id} ${DECISION_TITLES[id as DecisionId] ?? ""}`.trim());
  return `待你批准：${titles.join("、")}。请在下方「等待 CEO 拍板」点批准，对话不能代替门禁。`;
}

function nextLine(reasoning: PlannerReasoning): string {
  const action = reasoning.nextAction.replace(/[。．.]+$/, "");
  return `下一步：${action}。原因：${reasoning.why}`;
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
  const lines = [
    ceoText?.trim() ? `收到：「${ceoText.trim()}」。` : `我是 Main，只和你沟通项目「${project.name}」。`,
    `进展：${report.summary}`,
    pendingLine(report.pending),
    nextLine(reasoning),
  ];
  const eng = input.engineering;
  lines.push(
    `研发：${eng.status}${eng.runStatus ? `，Cursor ${eng.runStatus}` : ""}${eng.reason ? `，${eng.reason}` : ""}。重试 ${eng.retries ?? 0} 次。${eng.prUrl ? `PR：${eng.prUrl}` : "尚无 PR。"}`,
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
  if (project.lastError) {
    lines.push(`上次失败：${project.lastError}`);
  }
  lines.push("开发、上线、花钱、报价和各社媒渠道发帖仍须你在门禁表单里逐项明确批准；批准后才会真正执行。");
  return lines.join("\n");
}
