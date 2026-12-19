import type { RoleId, Stage } from "./types";

export interface RoleDef {
  id: RoleId;
  title: string;
  duty: string;
}

export const ROLES: Record<RoleId, RoleDef> = {
  coordinator: {
    id: "coordinator",
    title: "协调者",
    duty: "登记项目、派工、收交接物、在 CEO 门禁处停住。",
  },
  product: {
    id: "product",
    title: "产品经理",
    duty: "写想法卡、可行性备忘录、需求与验收；统一本项目的产品事实和禁止承诺清单。",
  },
  research: {
    id: "research",
    title: "竞品调研",
    duty: "在可行性阶段整理同类产品、定价、渠道、用户抱怨和差异化机会，为做不做提供证据。",
  },
  monitor: {
    id: "monitor",
    title: "竞品长期监控",
    duty: "基于调研名单建立监控名单、节奏和基线，按周写变化周报；不另起一套互相矛盾的名单。",
  },
  engineering: {
    id: "engineering",
    title: "研发",
    duty: "按已批准需求写研发计划与交付说明（Workers AI 草稿）；CEO 批准开发后，在本项目独立 GitHub 仓库里由 Cursor Cloud Agent 写最小可用代码并开 PR；产品仓库的 PR 不需要 CEO 批准，CI 通过后由研发侧合并，再交测试。不部署、不公开上线。",
  },
  qa: {
    id: "qa",
    title: "测试",
    duty: "研发 PR 合并后，按验收清单实测并在控制台登记结论；不通过就退回研发修复，通过后才能部署内部预览。没有实测过时结论只能是未测试。",
  },
  ops: {
    id: "ops",
    title: "运维",
    duty: "准备 Cloudflare 发布检查单、环境与回滚说明；测试通过后，把代码部署到本项目独立 Worker 的内部预览并登记地址；未经 CEO 批准 D2 不公开上线。",
  },
  growth: {
    id: "growth",
    title: "推广投放",
    duty: "写投放计划、素材草稿、预算申请和合格线索标准；未经 CEO 批准不花钱投放。",
  },
  sales: {
    id: "sales",
    title: "销售",
    duty: "写销售手册、演示脚本、报价草稿和线索表；未经 CEO 批准不对外报价收款。",
  },
};

export interface HandoffDef {
  key: string;
  title: string;
  role: RoleId;
  /** 在哪个阶段由谁生成。 */
  stage: Exclude<Stage, "intake" | "operate" | "stopped" | "ceo-external"> | "intake";
  path: string;
  template: string;
  /** 生成时作为上下文喂给模型的前置交接物。 */
  dependsOn: string[];
  /** 交给模型的额外写作要求。 */
  guidance: string;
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
  },
  {
    key: "watchlist",
    title: "竞品监控名单与节奏",
    role: "monitor",
    stage: "feasibility",
    path: "monitoring/watchlist.md",
    template: "watchlist",
    dependsOn: ["competitor-research"],
    guidance: `名单必须只来自竞品调研里的初始名单。${FACT_RULE}`,
  },
  {
    key: "baseline",
    title: "竞品监控基线",
    role: "monitor",
    stage: "feasibility",
    path: "monitoring/baseline.md",
    template: "baseline",
    dependsOn: ["competitor-research", "watchlist"],
    guidance: `基线只记录监控名单内的对象。${FACT_RULE}`,
  },
  {
    key: "feasibility",
    title: "可行性备忘录",
    role: "product",
    stage: "feasibility",
    path: "handoffs/feasibility.md",
    template: "feasibility",
    dependsOn: ["idea-card", "competitor-research", "baseline"],
    guidance: "给出建议做、建议不做或建议先做更小验证之一，并明确写「本建议不是 CEO 决定」。",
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
    stage: "build",
    path: "monitoring/weekly/first.md",
    template: "weekly-report",
    dependsOn: ["watchlist", "baseline"],
    guidance: `${FACT_RULE} 无法联网复查时，本周变化写「未复查：需人工按监控名单核对公开来源」。`,
  },
];

export const HANDOFF_BY_KEY = new Map(HANDOFFS.map((h) => [h.key, h]));

export function handoffsForStage(stage: HandoffDef["stage"]): HandoffDef[] {
  return HANDOFFS.filter((h) => h.stage === stage);
}
