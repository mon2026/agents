import { HANDOFFS, HANDOFF_BY_KEY, type HandoffDef } from "../domain/catalog";
import { MAX_ENGINEERING_RETRIES, MAX_EXTERNAL_RETRIES, canAutoFixExternal, isApproved, pendingCeoDecisions, pendingContext } from "../domain/gates";
import type { AgentIntent, Decision, DecisionId, EngineeringState, ExternalActionKind, ProjectState, Stage } from "../domain/types";
import type { ExternalExecution } from "../external";
import { SOCIAL_CHANNELS } from "../external/social-channels";
import { WORKERS, workerById } from "./registry";

export type GenerationStage = "intake" | "feasibility" | "build" | "operate";

export interface PlannerInput {
  stage: Stage;
  present: ReadonlySet<string>;
  decisions: Decision[];
  engineering: EngineeringState;
  testVerdict: ProjectState["testVerdict"];
  /** 重做指定交接物时传入；这些 key 即使已存在也要再做。 */
  forceKeys?: string[] | null;
  /** 对外动作执行记录。失败时 Planner 必须看到原因和重试次数。 */
  executions?: Partial<Record<string, ExternalExecution>> | null;
  /** 各社媒渠道是否开启、草稿是否就绪；就绪后才把对应门禁交给 CEO。 */
  socialChannels?: Record<string, { enabled: boolean; draftReady: boolean }> | null;
  /** Planner 意图队列里待处理的意图（方向调整、跟进任务等），由 Planner 统一规划落地。 */
  intents?: AgentIntent[] | null;
  /** 项目 slug：从工作指令原文里剥离，避免残留在文档标题里。 */
  slug?: string | null;
}

export type Plan =
  | { kind: "stopped"; report: string }
  | { kind: "handoff"; workerId: string; key: string; title: string }
  | { kind: "engineering-start"; report: string }
  | { kind: "intent-fix"; intentSeq: number; report: string }
  | { kind: "intent-work"; intentSeq: number; workerId: string; title: string; report: string }
  | { kind: "track"; workerId: string; activity: string }
  | { kind: "wait-ceo"; pending: string[]; report: string }
  | { kind: "wait-worker"; workerId: string; activity: string }
  | { kind: "idle"; report: string };

function workerForExternal(kind: ExternalActionKind): string {
  if (kind === "ad_spend") return "growth";
  if (kind === "external_quote") return "sales";
  if (kind.startsWith("social_post:")) return "marketing";
  return "ops";
}

function failedApprovedExternal(input: PlannerInput): ExternalExecution | null {
  const executions = input.executions;
  if (!executions) return null;
  const approved: { kind: ExternalActionKind; decision: DecisionId }[] = [
    { kind: "public_deploy", decision: "D2" },
    { kind: "ad_spend", decision: "D3" },
    { kind: "external_quote", decision: "D4" },
    ...SOCIAL_CHANNELS.map((c) => ({ kind: c.actionKind as ExternalActionKind, decision: c.decisionId as DecisionId })),
  ];
  for (const item of approved) {
    if (!isApproved(input.decisions, item.decision)) continue;
    const execution = executions[item.kind];
    if (execution?.status === "failed") return execution;
  }
  return null;
}

function ceoHelpForExternal(reason: string): string {
  // 特定凭据/计费问题放前面：缺凭据的报错文案里也含「Cloudflare Worker secret」字样，先匹配通用分支会给出错误指引。
  for (const channel of SOCIAL_CHANNELS) {
    if (channel.missingReasonPattern.test(reason)) return channel.configHelp;
  }
  if (/额度不足/.test(reason)) {
    return "请按失败原因里的地址充值 X API credits，然后告诉 Main 是否重试。";
  }
  if (/404|工作流|workflow|写权限|没有写权限/.test(reason)) {
    return "请确认 GITHUB_TOKEN 能写项目记录的仓库，并检查 Cloudflare 部署权限。修好后在门禁里让系统重试，或说明下一步。";
  }
  if (/CLOUDFLARE|Cloudflare|Worker/.test(reason)) {
    return "请检查 Cloudflare 账号、Worker 名称和部署权限，然后告诉 Main 是否重试。";
  }
  return "请根据失败原因补齐权限或配置，然后告诉 Main 是否重试。";
}

function workStages(stage: Stage, decisions: Decision[]): GenerationStage[] {
  if (stage === "stopped") return [];
  if (stage === "intake") return ["intake"];
  if (stage === "feasibility") return ["feasibility"];
  if (isApproved(decisions, "D1") && (stage === "build" || stage === "ceo-external" || stage === "operate")) {
    // 竞品长期监控（名单/基线/周报）等运营期交接物，等产品公开上线运营（operate）后再做。
    return stage === "operate" ? ["build", "operate"] : ["build"];
  }
  return [];
}

function depsReady(def: HandoffDef, present: ReadonlySet<string>): boolean {
  return def.dependsOn.every((k) => present.has(k));
}

/** 从工作指令原文定岗位与文档标题：调研/数据类给竞品调研，技术/方案类给研发，其余给产品经理。 */
export function workOrderTarget(text: string, projectSlug?: string | null): { workerId: string; title: string } {
  const workerId = /(技术|架构|实现|接口|性能|部署)/.test(text)
    ? "engineering"
    : /(竞品|市场|对手|行业|数据|价格|定价)/.test(text)
      ? "research"
      : /(调研|研究|分析|评估|调查)/.test(text)
        ? "research"
        : "product";
  const cleaned = text
    // 项目 slug（连字符 id 与本项目名）与请求措辞去掉，留下指令的核心交付物做标题
    .replace(/[a-z][a-z0-9]*(?:-[a-z0-9]+)+/gi, "")
    .replace(projectSlug ? new RegExp(`(^|[^a-z0-9])${projectSlug}([^a-z0-9]|$)`, "gi") : /^\b$/, "")
    .replace(/((再去|再|请|帮我|麻烦|详细|深入|仔细)+(?:一下)?)?(调研|研究|分析|评估|调查|查|核实|补充|深化|细化|写|出|整理|对比)(?:一下)?/g, "")
    .replace(/(的|了|去)/g, "")
    .replace(/\s+/g, "")
    .slice(0, 24);
  const title = cleaned.length >= 4 ? `${cleaned}（工作指令）` : `CEO 工作指令（${text.slice(0, 16)}…）`;
  return { workerId, title };
}

/** 当前阶段里前置已齐、可以交给 worker 的交接物。角色来自注册表，不写死名单。 */
export function readyHandoffs(input: PlannerInput): HandoffDef[] {
  const stages = new Set(workStages(input.stage, input.decisions));
  const force = input.forceKeys?.length ? new Set(input.forceKeys) : null;
  const ready: HandoffDef[] = [];
  for (const def of HANDOFFS) {
    // force 是 CEO 明确要求重做的交接物，不受当前阶段限制（比如改方向后重做 intake 的想法卡）；
    // build 阶段交接物仍由 assertCanGenerate 的 D1 门禁把关。
    if (force) {
      if (!force.has(def.key)) continue;
    } else {
      if (!stages.has(def.stage)) continue;
      if (input.present.has(def.key)) continue;
    }
    if (!workerById(def.role)) continue;
    if (!depsReady(def, input.present)) continue;
    ready.push(def);
  }
  return ready;
}

/** 按交接物目录顺序，找出下一份该做、且前置已齐的活。角色来自注册表，不写死名单。 */
export function nextHandoff(input: PlannerInput): HandoffDef | null {
  return readyHandoffs(input)[0] ?? null;
}

/**
 * 代码认定的合法下一步。LLM 只能从这里面选；门禁、依赖和阶段由这些规则强制。
 * 还有可做的交接物时，合法选项就是这些交接物，不能改去开工或跳过门禁。
 */
export function legalPlans(input: PlannerInput): Plan[] {
  if (input.stage === "stopped") return [planNext(input)];
  const ready = readyHandoffs(input);
  if (ready.length) {
    return ready.map((def) => ({ kind: "handoff" as const, workerId: def.role, key: def.key, title: def.title }));
  }
  return [planNext(input)];
}

export function planNext(input: PlannerInput): Plan {
  if (input.stage === "stopped") {
    return { kind: "stopped", report: "项目已停止，不再派工。" };
  }

  // 修复意图优先：已上线的项目发现缺陷/线上报错（来源可以是运维/测试/监控等任何岗位），
  // Planner 把问题交回研发修复（跨角色派工），修复→测试→重新部署走生产问题回炉链路。
  const fixIntent = (input.intents ?? []).find((i) => i.status === "queued" && i.kind === "fix");
  if (
    fixIntent &&
    input.engineering.publicUrl &&
    input.engineering.cursorAgentId &&
    input.engineering.status === "test-passed" &&
    isApproved(input.decisions, "D2")
  ) {
    return {
      kind: "intent-fix",
      intentSeq: fixIntent.seq,
      report: `按修复意图 #${fixIntent.seq} 把生产问题交回研发修复：${fixIntent.text.slice(0, 120)}`,
    };
  }

  // 工作指令优先：CEO/岗位对已有项目提出的具体工作要求（深入调研某主题、补充文档、查数据等）。
  // 阶段内调研/文档深化不需要门禁，Planner 直接派岗执行并产出文档；涉及开发/对外/花钱的
  // 要求会写进文档但不在这一步执行（那些仍走门禁）。
  const workIntent = (input.intents ?? []).find((i) => i.status === "queued" && i.kind === "work-order");
  if (workIntent) {
    const { workerId, title } = workOrderTarget(workIntent.text, input.slug);
    return {
      kind: "intent-work",
      intentSeq: workIntent.seq,
      workerId,
      title,
      report: `按工作指令 #${workIntent.seq} 派${workerById(workerId)?.title ?? workerId}产出「${title}」：${workIntent.text.slice(0, 100)}`,
    };
  }

  const handoff = nextHandoff(input);
  if (handoff) {
    return { kind: "handoff", workerId: handoff.role, key: handoff.key, title: handoff.title };
  }

  const pending = pendingCeoDecisions(
    input.stage,
    input.present,
    input.decisions,
    pendingContext(input.engineering, input.testVerdict, input.socialChannels ?? undefined),
  );
  const eng = input.engineering;
  const retries = eng.retries ?? 0;

  if (
    isApproved(input.decisions, "D1") &&
    input.present.has("requirements-acceptance") &&
    input.present.has("engineering-delivery") &&
    eng.status === "not-started"
  ) {
    return { kind: "engineering-start", report: "需求和研发计划已齐，派研发建仓写代码。" };
  }

  if (
    isApproved(input.decisions, "D1") &&
    eng.status === "failed" &&
    retries < MAX_ENGINEERING_RETRIES &&
    !eng.prUrl
  ) {
    return {
      kind: "engineering-start",
      report: `研发失败，回炉重试（已重试 ${retries}/${MAX_ENGINEERING_RETRIES}）`,
    };
  }

  if (eng.status === "failed" && eng.prUrl && retries < MAX_ENGINEERING_RETRIES) {
    return { kind: "track", workerId: "engineering", activity: `研发运行未正常结束，但已有 PR ${eng.prUrl}，继续检查 CI 并合并` };
  }

  if (eng.status === "failed" && retries >= MAX_ENGINEERING_RETRIES) {
    return {
      kind: "wait-ceo",
      pending: pending.length ? pending : ["D5"],
      report: `研发多次失败，需要 CEO 决定是否继续。原因：${eng.reason || "研发失败"}`,
    };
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
  if (eng.status === "test-passed" && !eng.deployUrl && !eng.publicUrl) {
    return { kind: "wait-worker", workerId: "ops", activity: "测试已通过，等运维部署内部预览并登记地址" };
  }

  const failedExternal = failedApprovedExternal(input);
  if (failedExternal) {
    const retries = failedExternal.retries ?? 0;
    const reason = failedExternal.lastError || failedExternal.message;
    const action = failedExternal.action || failedExternal.kind;
    if (retries < MAX_EXTERNAL_RETRIES && canAutoFixExternal(reason)) {
      return {
        kind: "track",
        workerId: workerForExternal(failedExternal.kind),
        activity: `${action}失败，准备自动修正后重试（已重试 ${Math.min(retries, MAX_EXTERNAL_RETRIES)}/${MAX_EXTERNAL_RETRIES}）。原因：${reason}`,
      };
    }
    return {
      kind: "wait-ceo",
      pending: pending.length ? pending : ["D5"],
      report: `${action}失败，需要 CEO 处理。原因：${reason}。已重试 ${Math.min(retries, MAX_EXTERNAL_RETRIES)}/${MAX_EXTERNAL_RETRIES}。${ceoHelpForExternal(reason)}`,
    };
  }

  if (pending.length) {
    return {
      kind: "wait-ceo",
      pending,
      report: `需要 CEO 决定：${pending.join("、")}。Main 已停下，等批准后再继续。`,
    };
  }

  if (
    input.engineering.productionIssue &&
    input.testVerdict === "通过" &&
    eng.status === "test-passed" &&
    isApproved(input.decisions, "D2")
  ) {
    return { kind: "track", workerId: "ops", activity: "生产问题已修好，运维正在把修复后的版本重新公开部署" };
  }

  const missingDrafts = SOCIAL_CHANNELS.filter((c) => {
    const state = input.socialChannels?.[c.id];
    return state?.enabled && !state?.draftReady;
  });
  if (input.testVerdict === "通过" && input.present.has("social-drafts") && missingDrafts.length) {
    return {
      kind: "track",
      workerId: "marketing",
      activity: `测试已通过，市场与社交媒体运营正在生成${missingDrafts.map((c) => c.name).join("和")}发帖草稿`,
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
  const pending = pendingCeoDecisions(
    input.stage,
    input.present,
    input.decisions,
    pendingContext(input.engineering, input.testVerdict, input.socialChannels ?? undefined),
  );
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

const STAGE_GOAL: Record<Stage, string> = {
  intake: "把 CEO 想法收成想法卡，明确给谁用、解决什么、怎样才算值得继续。",
  feasibility: "用调研、监控和可行性备忘录判断值不值得开发；材料齐后停下来等 CEO 作 D1。",
  build: "在 CEO 批准开发后，准备需求、研发、测试、运维、投放、销售和市场草稿，再进入研发流水线。",
  "ceo-external": "开发准备已齐，等待 CEO 分别决定是否公开上线、花钱投放、对外报价收款、推特发帖。",
  operate: "已有对外批准。对应 worker 在批准范围内执行，未批准的动作仍然拦住。",
  stopped: "项目已停止，不再派工。",
};

export type DecisionSource = "workers-ai" | "deepseek" | "rule-fallback";

export interface PlannerReasoning {
  requirements: string;
  goals: string;
  progress: string;
  nextWorkerId: string | null;
  nextWorkerTitle: string | null;
  nextAction: string;
  why: string;
  planKind: Plan["kind"];
  /** 这次推理来自哪条通道。旧记录可能没有这个字段。 */
  source?: DecisionSource;
  model?: string | null;
}

export interface PlannerDecisionRecord extends PlannerReasoning {
  seq: number;
  at: string;
}

function executionProgress(input: PlannerInput): string {
  const executions = input.executions ? Object.values(input.executions).filter(Boolean) : [];
  if (!executions.length) return "对外动作：尚无执行记录";
  return `对外动作：${executions
    .map((item) => {
      const fail = item!.status === "failed" ? `，失败原因 ${item!.lastError || item!.message}，已重试 ${Math.min(item!.retries ?? 0, MAX_EXTERNAL_RETRIES)} 次` : "";
      return `${item!.action || item!.kind} ${item!.status}${fail}`;
    })
    .join("；")}`;
}

function titlesOf(keys: Iterable<string>): string[] {
  const set = keys instanceof Set ? keys : new Set(keys);
  const ordered = HANDOFFS.filter((h) => set.has(h.key)).map((h) => h.title);
  for (const k of set) {
    if (!HANDOFF_BY_KEY.has(k)) ordered.push(k);
  }
  return ordered;
}

function stageHandoffs(input: PlannerInput): HandoffDef[] {
  const stages = new Set(workStages(input.stage, input.decisions));
  if (input.stage === "feasibility") {
    return HANDOFFS.filter((h) => h.stage === "intake" || h.stage === "feasibility");
  }
  if (stages.has("build")) return HANDOFFS.filter((h) => h.stage === "build" || stages.has(h.stage));
  return HANDOFFS.filter((h) => stages.has(h.stage));
}

function nextActionOf(plan: Plan): { workerId: string | null; action: string } {
  if (plan.kind === "handoff") {
    return { workerId: plan.workerId, action: `派${workerById(plan.workerId)?.title ?? plan.workerId}写「${plan.title}」` };
  }
  if (plan.kind === "engineering-start") return { workerId: "engineering", action: plan.report };
  if (plan.kind === "intent-fix") return { workerId: "engineering", action: plan.report };
  if (plan.kind === "intent-work") return { workerId: plan.workerId, action: plan.report };
  if (plan.kind === "track" || plan.kind === "wait-worker") {
    return { workerId: plan.workerId, action: plan.activity };
  }
  if (plan.kind === "wait-ceo") return { workerId: null, action: plan.report };
  return { workerId: null, action: plan.report };
}

function whyOf(plan: Plan, input: PlannerInput): string {
  if (plan.kind === "stopped") return "项目已停止，Planner 不再选 worker。";
  if (plan.kind === "intent-fix") {
    return "意图队列里有修复意图（岗位执行中发现缺陷/线上报错），项目已上线且研发空闲，所以跨角色把问题交回研发修复，修复后测试并重新部署。";
  }
  if (plan.kind === "intent-work") {
    return "意图队列里有 CEO/岗位的工作指令：阶段内的调研、文档深化不需要门禁，Planner 直接派对应岗位产出交付文档；涉及开发、对外、花钱的要求只写进文档，执行仍走门禁。";
  }
  if (plan.kind === "handoff") {
    const def = HANDOFF_BY_KEY.get(plan.key);
    const deps = def?.dependsOn.length ? titlesOf(def.dependsOn).join("、") : "无前置依赖";
    const title = workerById(plan.workerId)?.title ?? plan.workerId;
    return `按交接物目录顺序，下一份该做的是「${plan.title}」。前置（${deps}）已齐，所以派 ${title}。角色来自注册表，不写死名单。`;
  }
  if (plan.kind === "engineering-start") {
    if (input.engineering.status === "failed") {
      // 原因只在汇报里说一次（见 replyToCeo），why 不再内嵌，避免同一条错误重复多遍。
      return `研发失败但未到重试上限（已重试 ${input.engineering.retries ?? 0}/${MAX_ENGINEERING_RETRIES}），所以回炉重试。`;
    }
    return "CEO 已批准开发（D1=做），「第一期需求与验收」和「研发计划与交付说明」已齐，研发流水线尚未开始，所以派研发建仓写代码。";
  }
  if (plan.kind === "wait-ceo") {
    if (input.engineering.status === "failed" && (input.engineering.retries ?? 0) >= MAX_ENGINEERING_RETRIES) {
      return `研发多次失败，需要 CEO 决定是否继续。原因：${input.engineering.reason || "研发失败"}。`;
    }
    const failed = failedApprovedExternal(input);
    if (failed) {
      return `${failed.action || failed.kind}失败：${failed.lastError || failed.message}。已重试 ${Math.min(failed.retries ?? 0, MAX_EXTERNAL_RETRIES)}/${MAX_EXTERNAL_RETRIES} 次，无法自动解决，所以停下来等 CEO。`;
    }
    return `本阶段该做的交接物已齐。门禁要求 CEO 决定 ${plan.pending.join("、")}，Main 必须停下，Planner 不能自行开工。`;
  }
  if (plan.kind === "track") {
    const failed = failedApprovedExternal(input);
    if (failed && (failed.retries ?? 0) < MAX_EXTERNAL_RETRIES) {
      return `${failed.action || failed.kind}失败：${failed.lastError || failed.message}。已重试 ${Math.min(failed.retries ?? 0, MAX_EXTERNAL_RETRIES)}/${MAX_EXTERNAL_RETRIES} 次，问题可以自动修正，所以安排重试。`;
    }
    return `当前没有新的交接物可派。${workerById(plan.workerId)?.title ?? plan.workerId} 的工作还在进行或等待同步：${plan.activity}。`;
  }
  if (plan.kind === "wait-worker") {
    return `上一环节已完成，下一步必须由 ${workerById(plan.workerId)?.title ?? plan.workerId} 接手：${plan.activity}。`;
  }
  if (input.engineering.status === "waiting-config" || input.engineering.status === "failed") {
    return `研发停住：${input.engineering.reason || "等待配置或人工处理"}。补齐后再由 Planner 继续。`;
  }
  if (!isApproved(input.decisions, "D1") && (input.stage === "feasibility" || input.stage === "intake")) {
    return "没有 CEO 的 D1「做」，build 阶段 worker 不得开工。";
  }
  return plan.report;
}

/** 把 Planner 此刻的判断写成 CEO 能看懂的需求、目标、进展、下一步和原因。 */
export function explainPlan(
  input: PlannerInput,
  ctx: { name: string; idea: string; job?: string; jobLabel?: string | null },
): PlannerReasoning {
  const plan = planNext(input);
  const present = titlesOf(input.present);
  const expected = stageHandoffs(input);
  const missing = expected.filter((h) => !input.present.has(h.key)).map((h) => h.title);
  const latest = input.decisions.length
    ? input.decisions.map((d) => `${d.id} ${d.outcome}`).join("；")
    : "尚无 CEO 决定";
  const { workerId, action } = nextActionOf(plan);
  const progressParts = [
    `阶段 ${input.stage}`,
    present.length ? `已完成：${present.join("、")}` : "还没有交接物",
    missing.length ? `未完成：${missing.join("、")}` : "本阶段交接物已齐",
    `研发：${input.engineering.status}${input.engineering.runStatus ? ` / Cursor ${input.engineering.runStatus}` : ""}${input.engineering.reason ? `（${input.engineering.reason}）` : ""}`,
    `研发重试：${input.engineering.retries ?? 0}/${MAX_ENGINEERING_RETRIES}`,
    input.engineering.prUrl ? `PR：${input.engineering.prUrl}` : "PR：尚无",
    `测试结论：${input.testVerdict}`,
    `CEO 决定：${latest}`,
    executionProgress(input),
  ];
  if (ctx.job === "running") progressParts.push(`正在执行：${ctx.jobLabel || "岗位工作中"}`);

  return {
    requirements: `项目「${ctx.name}」。CEO 想法原文：${ctx.idea}`,
    goals: STAGE_GOAL[input.stage],
    progress: progressParts.join("。") + "。",
    nextWorkerId: workerId,
    nextWorkerTitle: workerId ? (workerById(workerId)?.title ?? workerId) : null,
    nextAction: action,
    why: whyOf(plan, input),
    planKind: plan.kind,
  };
}
