import { pendingCeoDecisions } from "../domain/gates";
import type { Decision, ProjectState } from "../domain/types";
import { planNext, type PlannerInput } from "./planner";

export interface CeoReport {
  waitingForCeo: boolean;
  pending: string[];
  summary: string;
}

/** Main 只根据项目状态给 CEO 写汇报，不派工。 */
export function reportToCeo(project: ProjectState, input: PlannerInput): CeoReport {
  const pending = pendingCeoDecisions(project.stage, input.present, input.decisions);
  const plan = planNext(input);
  if (project.stage === "stopped") {
    return { waitingForCeo: false, pending: [], summary: `项目「${project.name}」已停止。` };
  }
  if (pending.length) {
    return {
      waitingForCeo: true,
      pending,
      summary: `项目「${project.name}」停在门禁，需要 CEO 决定 ${pending.join("、")}。`,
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
