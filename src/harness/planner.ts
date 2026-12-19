import { HANDOFFS, HANDOFF_BY_KEY, type HandoffDef } from "../domain/catalog";
import { isApproved, pendingCeoDecisions } from "../domain/gates";
import type { Decision, EngineeringState, ProjectState, Stage } from "../domain/types";
import { WORKERS, workerById } from "./registry";

export type GenerationStage = "intake" | "feasibility" | "build";

export interface PlannerInput {
  stage: Stage;
  present: ReadonlySet<string>;
  decisions: Decision[];
  engineering: EngineeringState;
  testVerdict: ProjectState["testVerdict"];
  /** 重做指定交接物时传入；这些 key 即使已存在也要再做。 */
  forceKeys?: string[] | null;
}

export type Plan =
  | { kind: "stopped"; report: string }
  | { kind: "handoff"; workerId: string; key: string; title: string }
  | { kind: "engineering-start"; report: string }
  | { kind: "track"; workerId: string; activity: string }
  | { kind: "wait-ceo"; pending: string[]; report: string }
  | { kind: "wait-worker"; workerId: string; activity: string }
  | { kind: "idle"; report: string };

function workStages(stage: Stage, decisions: Decision[]): GenerationStage[] {
  if (stage === "stopped") return [];
  if (stage === "intake") return ["intake"];
  if (stage === "feasibility") return ["feasibility"];
  if (isApproved(decisions, "D1") && (stage === "build" || stage === "ceo-external" || stage === "operate")) {
    return ["build"];
  }
  return [];
}

function depsReady(def: HandoffDef, present: ReadonlySet<string>): boolean {
  return def.dependsOn.every((k) => present.has(k));
}

/** 按交接物目录顺序，找出下一份该做、且前置已齐的活。角色来自注册表，不写死名单。 */
export function nextHandoff(input: PlannerInput): HandoffDef | null {
  const stages = new Set(workStages(input.stage, input.decisions));
  const force = input.forceKeys?.length ? new Set(input.forceKeys) : null;
  for (const def of HANDOFFS) {
    if (!stages.has(def.stage)) continue;
    if (!workerById(def.role)) continue;
    if (force) {
      if (!force.has(def.key)) continue;
    } else if (input.present.has(def.key)) {
      continue;
    }
    if (!depsReady(def, input.present)) continue;
    return def;
  }
  return null;
}

export function planNext(input: PlannerInput): Plan {
  if (input.stage === "stopped") {
    return { kind: "stopped", report: "项目已停止，不再派工。" };
  }

  const handoff = nextHandoff(input);
  if (handoff) {
    return { kind: "handoff", workerId: handoff.role, key: handoff.key, title: handoff.title };
  }

  const pending = pendingCeoDecisions(input.stage, input.present, input.decisions);
  const eng = input.engineering;

  if (
    isApproved(input.decisions, "D1") &&
    input.present.has("requirements-acceptance") &&
    input.present.has("engineering-delivery") &&
    eng.status === "not-started"
  ) {
    return { kind: "engineering-start", report: "需求和研发计划已齐，派研发建仓写代码。" };
  }

  if (eng.status === "creating-repo" || eng.status === "coding") {
    return { kind: "track", workerId: "engineering", activity: eng.reason || "研发正在建仓或写代码" };
  }
  if (eng.status === "committed") {
    return { kind: "track", workerId: "engineering", activity: "PR 已开，等 CI 通过后自动合并" };
  }
  if (eng.status === "testing") {
    return { kind: "wait-worker", workerId: "qa", activity: "已合并，等测试岗按验收标准实测并登记结论" };
  }
  if (eng.status === "test-passed" && !eng.deployUrl) {
    return { kind: "wait-worker", workerId: "ops", activity: "测试已通过，等运维部署内部预览并登记地址" };
  }

  if (pending.length) {
    return {
      kind: "wait-ceo",
      pending,
      report: `需要 CEO 决定：${pending.join("、")}。Main 已停下，等批准后再继续。`,
    };
  }

  if (isApproved(input.decisions, "D2") && input.testVerdict === "通过" && !input.engineering.publicUrl) {
    return { kind: "track", workerId: "ops", activity: "D2 已批准，运维正在把本项目公开部署到独立 Worker" };
  }
  if (isApproved(input.decisions, "D3")) {
    return { kind: "track", workerId: "growth", activity: "D3 已批准，投放在预算内执行或等待补齐广告账户" };
  }
  if (isApproved(input.decisions, "D4")) {
    return { kind: "track", workerId: "sales", activity: "D4 已批准，销售在价格边界内对外报价或等待补齐收款/发信通道" };
  }

  if (eng.status === "waiting-config" || eng.status === "failed") {
    return { kind: "idle", report: eng.reason || "研发停住，等待配置或人工处理。" };
  }

  return { kind: "idle", report: "当前没有可派的 worker，进展已同步给 CEO。" };
}

export interface AgentActivity {
  id: string;
  title: string;
  kind: "main" | "planner" | "worker";
  duty: string;
  tools: string[];
  status: "idle" | "working" | "waiting" | "blocked";
  activity: string;
}

export interface HarnessView {
  main: AgentActivity;
  planner: AgentActivity;
  workers: AgentActivity[];
  plan: Plan;
}

export function describeHarness(
  project: Pick<ProjectState, "stage" | "job" | "jobLabel" | "currentWorker" | "testVerdict">,
  input: PlannerInput,
): HarnessView {
  const plan = planNext(input);
  const pending = pendingCeoDecisions(input.stage, input.present, input.decisions);
  const workingId = project.job === "running" ? project.currentWorker : null;

  const mainStatus = pending.length ? "waiting" : project.job === "running" ? "working" : "idle";
  const mainActivity = pending.length
    ? `等待 CEO 决定 ${pending.join("、")}`
    : project.job === "running"
      ? "向 CEO 汇报：岗位正在推进"
      : plan.kind === "stopped"
        ? "项目已停止"
        : "待命，等 CEO 提交想法或决定";

  const plannerStatus = project.job === "running" || plan.kind === "track" ? "working" : pending.length ? "waiting" : "idle";
  const plannerActivity =
    plan.kind === "handoff"
      ? `下一步：${workerById(plan.workerId)?.title ?? plan.workerId} · ${plan.title}`
      : plan.kind === "engineering-start"
        ? plan.report
        : plan.kind === "track" || plan.kind === "wait-worker"
          ? plan.activity
          : plan.kind === "wait-ceo"
            ? "停在 CEO 门禁，等 Main 带回决定"
            : plan.report;

  const workers: AgentActivity[] = WORKERS.map((w) => {
    let status: AgentActivity["status"] = "idle";
    let activity = "待命";
    if (workingId === w.id) {
      status = "working";
      activity = project.jobLabel || "正在执行";
    } else if (plan.kind === "handoff" && plan.workerId === w.id) {
      status = "waiting";
      activity = `即将接手：${plan.title}`;
    } else if ((plan.kind === "track" || plan.kind === "wait-worker") && plan.workerId === w.id) {
      status = plan.kind === "track" ? "working" : "waiting";
      activity = plan.activity;
    } else if (w.id === "engineering" && ["creating-repo", "coding", "committed"].includes(input.engineering.status)) {
      status = "working";
      activity = input.engineering.reason || input.engineering.status;
    } else if (w.id === "qa" && input.engineering.status === "testing") {
      status = "waiting";
      activity = "等待登记测试结论";
    } else if (pending.length && (w.id === "engineering" || w.id === "growth" || w.id === "sales" || w.id === "marketing")) {
      if (pending.includes("D1") && w.id === "engineering") {
        status = "blocked";
        activity = "未获 CEO 批准开发，不得开工";
      }
    }
    return {
      id: w.id,
      title: w.title,
      kind: "worker" as const,
      duty: w.duty,
      tools: w.tools,
      status,
      activity,
    };
  });

  return {
    main: {
      id: "main",
      title: "Main",
      kind: "main",
      duty: "只和 CEO 沟通：接收想法、汇报进展、在需要批准时停下来。",
      tools: [],
      status: mainStatus,
      activity: mainActivity,
    },
    planner: {
      id: "planner",
      title: "Planner",
      kind: "planner",
      duty: "根据需求、目标和当前进展，决定下一步找哪个 worker，并跟踪进度。",
      tools: [],
      status: plannerStatus,
      activity: plannerActivity,
    },
    workers,
    plan,
  };
}

export function knownHandoff(key: string): HandoffDef | undefined {
  return HANDOFF_BY_KEY.get(key);
}
