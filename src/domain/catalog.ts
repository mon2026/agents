import { MAIN_AGENT, PLANNER_AGENT, WORKERS, workerById } from "../harness/registry";
import type { RoleId, Stage } from "./types";

export interface RoleDef {
  id: RoleId;
  title: string;
  duty: string;
}

/** 岗位展示用。worker 名单来自注册表，另含 main / planner。 */
export const ROLES: Record<string, RoleDef> = Object.fromEntries(
  [MAIN_AGENT, PLANNER_AGENT, ...WORKERS].map((r) => [r.id, { id: r.id, title: r.title, duty: r.duty }]),
);

export function roleTitle(id: string): string {
  return ROLES[id]?.title ?? workerById(id)?.title ?? id;
}

export interface HandoffDef {
  key: string;
  title: string;
  role: RoleId;
  /** 在哪个阶段由谁生成。 */
  stage: Exclude<Stage, "operate" | "stopped" | "ceo-external"> | "operate";
  path: string;
  template: string;
  /** 生成时作为上下文喂给模型的前置交接物。 */
  dependsOn: string[];
  /** 交给模型的额外写作要求。 */
  guidance: string;
  /** 调研类交接物：生成前先联网搜索真实信息（DeepSeek Search API），失败降级不中断。 */
  research?: boolean;
  /** 发现类交接物：产出后从中提取可行动意图（fix/follow-up），交 Planner 统一规划（可跨角色派工）。 */
  extractIntents?: boolean;
  /** 需 CEO 过目/审批的交接物：产出后推送 TG 群（摘要 + Notion 完整文档链接）。 */
  ceoReview?: boolean;
}

const FACT_RULE =
  "你无法联网。凡是竞品名称、定价、数据，都只能写成「待核实」的假设，并写明需要人工到哪类公开来源核对；不得编造链接或具体数字冒充事实。";

export const HANDOFFS: HandoffDef[] = [
  {
    key: "idea-card",
    title: "想法卡",
    role: "product",
    stage: "intake",
    path: "handoffs/idea-card.md",
    template: "idea-card",
    dependsOn: [],
    guidance: "只根据 CEO 想法原文写，不扩写成另一个产品。信息不足之处列入「待 CEO 确认的问题」。",
    research: true,
    ceoReview: true,
  },
  {
    key: "competitor-research",
    title: "市场与竞品调研",
    role: "research",
    stage: "feasibility",
    path: "handoffs/competitor-research.md",
    template: "competitor-research",
    dependsOn: ["idea-card"],
    guidance: `${FACT_RULE} 末尾「交给监控的初始名单」列 3 到 6 个名称。`,
    research: true,
    extractIntents: true,
    ceoReview: true,
  },
  {
    key: "watchlist",
    title: "竞品监控名单与节奏",
    role: "monitor",
    stage: "operate",
    path: "monitoring/watchlist.md",
    template: "watchlist",
    dependsOn: ["competitor-research"],
    guidance: `名单必须只来自竞品调研里的初始名单。产品已上线运营，监控从现在开始。${FACT_RULE}`,
    research: true,
    extractIntents: true,
    ceoReview: true,
  },
  {
    key: "baseline",
    title: "竞品监控基线",
    role: "monitor",
    stage: "operate",
    path: "monitoring/baseline.md",
    template: "baseline",
    dependsOn: ["competitor-research", "watchlist"],
    guidance: `基线只记录监控名单内的对象。产品已上线运营，这是首份基线。${FACT_RULE}`,
    research: true,
    extractIntents: true,
    ceoReview: true,
  },
  {
    key: "feasibility",
    title: "可行性备忘录",
    role: "product",
    stage: "feasibility",
    path: "handoffs/feasibility.md",
    template: "feasibility",
    dependsOn: ["idea-card", "competitor-research"],
    guidance: "给出建议做、建议不做或建议先做更小验证之一，并明确写「本建议不是 CEO 决定」。竞品长期监控在产品上线运营后另行建立，不作为本备忘录的依据。",
    research: true,
    ceoReview: true,
  },
  {
    key: "requirements-acceptance",
    title: "第一期需求与验收",
    role: "product",
    stage: "build",
    path: "handoffs/requirements-acceptance.md",
    template: "requirements-acceptance",
    dependsOn: ["idea-card", "feasibility"],
    guidance: "验收清单用 A1、A2…编号，至少 4 条。写清禁止对外承诺清单，供研发、测试、运维、投放、销售共用。",
    ceoReview: true,
  },
  {
    key: "engineering-delivery",
    title: "研发计划与交付说明",
    role: "engineering",
    stage: "build",
    path: "handoffs/engineering-delivery.md",
    template: "engineering-delivery",
    dependsOn: ["requirements-acceptance"],
    guidance:
      "写研发计划与交付说明草稿：技术方案（Cloudflare Worker + Workers AI）、模块拆分、对应验收编号、本地运行方式。这份草稿会交给 Cursor 研发 agent 作为写代码的依据。代码仓库写「由研发流水线建立，见控制台研发进度」，不得编造仓库 URL 或提交号。环境变量只写名称。",
  },
  {
    key: "test-report",
    title: "测试计划与报告",
    role: "qa",
    stage: "build",
    path: "handoffs/test-report.md",
    template: "test-report",
    dependsOn: ["requirements-acceptance", "engineering-delivery"],
    guidance:
      "流程：Cursor 研发 agent 开 PR → CI 通过后研发侧合并 → 测试岗按本计划实测并登记结论（不通过退回研发）→ 通过后才部署内部预览。本草稿结论必须写「未测试（代码合并后实测），不得提交公开上线申请」。按验收编号写测试计划（主路径、失败路径、演示路径）。",
    extractIntents: true,
  },
  {
    key: "release-checklist",
    title: "发布检查单",
    role: "ops",
    stage: "build",
    path: "handoffs/release-checklist.md",
    template: "release-checklist",
    dependsOn: ["engineering-delivery", "test-report"],
    guidance: "Cloudflare Worker 名使用本项目 slug，与公司系统的 Worker 分开。分两步写：测试通过后先部署到内部预览（workers.dev，带 ACCESS_TOKEN 内部口令，不算公开上线）；公开上线必须测试通过并经 CEO 批准 D2。所有勾选项保持未勾选。申请公开上线写「否」，因为测试未通过。",
    extractIntents: true,
  },
  {
    key: "environment-rollback",
    title: "环境与回滚说明",
    role: "ops",
    stage: "build",
    path: "handoffs/environment-rollback.md",
    template: "environment-rollback",
    dependsOn: ["engineering-delivery"],
    guidance: "生产环境写「仅在 CEO 批准后」。不写任何密钥值。",
    extractIntents: true,
  },
  {
    key: "ads-plan",
    title: "投放计划",
    role: "growth",
    stage: "build",
    path: "handoffs/ads-plan.md",
    template: "ads-plan",
    dependsOn: ["requirements-acceptance", "competitor-research"],
    guidance: "写清合格线索标准交给销售。全文标注「草稿，未批准」。",
  },
  {
    key: "creative-drafts",
    title: "投放素材草稿",
    role: "growth",
    stage: "build",
    path: "handoffs/creative-drafts.md",
    template: "creative-drafts",
    dependsOn: ["requirements-acceptance", "ads-plan"],
    guidance: "只写需求里已确认能做到的能力，不写价格，不夸大。",
  },
  {
    key: "budget-request",
    title: "预算申请",
    role: "growth",
    stage: "build",
    path: "handoffs/budget-request.md",
    template: "budget-request",
    dependsOn: ["ads-plan"],
    guidance: "金额只是建议，状态写「待 CEO 批准」，未批准前不得花费。",
  },
  {
    key: "sales-handbook",
    title: "销售手册",
    role: "sales",
    stage: "build",
    path: "handoffs/sales-handbook.md",
    template: "sales-handbook",
    dependsOn: ["requirements-acceptance", "ads-plan"],
    guidance: "套餐只写产品经理确认过的范围；列出不能承诺的事项。",
  },
  {
    key: "demo-script",
    title: "演示脚本",
    role: "sales",
    stage: "build",
    path: "handoffs/demo-script.md",
    template: "demo-script",
    dependsOn: ["requirements-acceptance", "sales-handbook"],
    guidance: "每一步对应验收编号。内部演练用，未批准对外。",
  },
  {
    key: "quote-draft",
    title: "报价草稿",
    role: "sales",
    stage: "build",
    path: "handoffs/quote-draft.md",
    template: "quote-draft",
    dependsOn: ["sales-handbook"],
    guidance: "价格只是内部建议，标「草稿」。不写真实客户信息。",
  },
  {
    key: "lead-table",
    title: "线索与跟进表",
    role: "sales",
    stage: "build",
    path: "handoffs/lead-table.md",
    template: "lead-table",
    dependsOn: ["ads-plan"],
    guidance: "没有真实线索，只保留字段和合格标准，线索行写「暂无」，不得编造客户。",
  },
  {
    key: "weekly-report",
    title: "竞品周报（首份）",
    role: "monitor",
    stage: "operate",
    path: "monitoring/weekly/first.md",
    template: "weekly-report",
    dependsOn: ["watchlist", "baseline"],
    guidance: `${FACT_RULE} 无法联网复查时，本周变化写「未复查：需人工按监控名单核对公开来源」。产品已上线运营，这是首份周报。`,
    extractIntents: true,
  },
  {
    key: "marketing-plan",
    title: "市场与社交媒体计划",
    role: "marketing",
    stage: "build",
    path: "handoffs/marketing-plan.md",
    template: "marketing-plan",
    dependsOn: ["requirements-acceptance"],
    guidance: "只写计划和节奏，全文标「草稿，未批准」。未经 CEO 批准不得对外发布、发帖或群发。",
  },
  {
    key: "social-drafts",
    title: "社交媒体内容草稿",
    role: "marketing",
    stage: "build",
    path: "handoffs/social-drafts.md",
    template: "social-drafts",
    dependsOn: ["requirements-acceptance", "marketing-plan"],
    guidance: "只写需求里已确认能做到的能力，不写价格，不夸大，不说成已经发布。",
  },
];

export const HANDOFF_BY_KEY = new Map(HANDOFFS.map((h) => [h.key, h]));

export function handoffsForStage(stage: HandoffDef["stage"]): HandoffDef[] {
  return HANDOFFS.filter((h) => h.stage === stage);
}
