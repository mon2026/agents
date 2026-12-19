import { HANDOFFS, ROLES } from "./catalog";
import { latestDecisions, pendingCeoDecisions } from "./gates";
import { DECISION_TITLES, type Decision, type DecisionId, type Handoff, type ProjectState } from "./types";

export function shanghaiDate(d = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(d);
}

export function shanghaiDateTime(d: Date): string {
  return `${new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    dateStyle: "short",
    timeStyle: "short",
  }).format(d)}（北京时间）`;
}

export function renderReadme(p: ProjectState): string {
  return `# ${p.name}

- slug：\`${p.slug}\`
- 想法名称：${p.name}
- 启动日期：${shanghaiDate(new Date(p.createdAt))}
- 当前阶段：\`${p.stage}\`
- 正式文档：Notion 页面 ${p.notionPageId ? `\`${p.notionPageId}\`` : "待建（配置 NOTION_TOKEN 后自动建立）"}
- 代码仓库：GitHub 待建（CEO 批准开发并批准建仓后填写）
- 部署项目：Cloudflare 待建（公开部署须 CEO 批准 D2）

## CEO 想法原文

${p.idea}

## 本项目边界

- 本项目的文档、代码、部署只服务这一个想法。
- 交接物、监控、决定记录不得写入其他项目。
- 公开上线、花钱投放、对外报价和收款，必须等本项目的 CEO 书面决定。
`;
}

export function renderStatus(p: ProjectState, present: ReadonlySet<string>, history: Decision[]): string {
  const latest = latestDecisions(history);
  const has = (k: string) => present.has(k);
  const buildKeys = HANDOFFS.filter((h) => h.stage === "build" && !["requirements-acceptance", "engineering-delivery", "test-report", "weekly-report"].includes(h.key));
  const pending = pendingCeoDecisions(p.stage, present, history);
  const box = (b: boolean, text: string) => `- [${b ? "x" : " "}] ${text}`;
  const blocker =
    p.stage === "stopped"
      ? "项目已停止"
      : pending.length
        ? `等待 CEO 决定 ${pending.join("、")}`
        : latest.D1?.outcome === "只验证先不开发"
          ? "CEO 要求只验证、先不开发"
          : p.job === "running"
            ? `岗位工作中：${p.jobLabel ?? ""}`
            : "无";
  return `# 项目状态

- slug：\`${p.slug}\`
- 想法名称：${p.name}
- 当前阶段：\`${p.stage}\`
- 更新日期：${shanghaiDate(new Date(p.updatedAt))}
- Notion：${p.notionPageId ? "已同步" : "未同步"}
- GitHub：未建仓
- Cloudflare：未部署
- 测试结论：${p.testVerdict}
- 阻塞：${blocker}

## 阶段检查

${box(true, "独立项目已登记")}
${box(has("idea-card"), "想法卡完成")}
${box(has("competitor-research"), "竞品调研完成")}
${box(has("watchlist") && has("baseline"), "监控名单和基线完成")}
${box(has("feasibility"), "可行性完成")}
${box(Boolean(latest.D1), "CEO 已决定做不做")}
${box(has("requirements-acceptance"), "需求与验收完成")}
${box(has("engineering-delivery"), "研发计划与交付说明草稿完成（本期不建仓、不写产品代码）")}
${box(p.testVerdict !== "未测试", "测试报告给出结论")}
${box(buildKeys.every((h) => has(h.key)), "运维、投放、销售准备材料完成")}
${box(has("weekly-report"), "至少一份竞品周报完成")}
${box(Boolean(latest.D2 && latest.D3 && latest.D4), "CEO 已分别决定公开上线、花钱投放、对外报价收款")}
`;
}

export function renderDecisions(p: ProjectState, history: Decision[]): string {
  const latest = latestDecisions(history);
  const section = (id: DecisionId) => {
    const d = latest[id];
    const lines = [
      `## ${id} ${DECISION_TITLES[id]}`,
      "",
      `- 日期：${d ? shanghaiDate(new Date(d.decidedAt)) : "无"}`,
      `- CEO 结论：${d ? d.outcome : "未决定"}`,
    ];
    if (id === "D3") lines.push(`- 批准预算上限：${d?.outcome === "批准" ? d.limit : "无"}`);
    if (id === "D4") lines.push(`- 批准的价格或折扣边界：${d?.outcome === "批准" ? d.limit : "无"}`);
    lines.push(`- CEO 原文：${d ? d.note : "无"}`, `- 记录人：${d ? "CEO 控制台" : "无"}`);
    return lines.join("\n");
  };
  const historyLines = history.length
    ? history.map((d) => `- ${shanghaiDateTime(new Date(d.decidedAt))} ${d.id} ${d.outcome}${d.limit ? `（${d.limit}）` : ""}：${d.note}`).join("\n")
    : "- 暂无";
  return `# CEO 决定记录

- slug：\`${p.slug}\`
- 想法名称：${p.name}

每条决定单独记录。没有 CEO 原文或明确结论，视为未批准。

${(["D1", "D2", "D3", "D4", "D5"] as const).map(section).join("\n\n")}

## 历史

${historyLines}
`;
}

export function banner(p: Pick<ProjectState, "slug" | "name">, h: Pick<Handoff, "role" | "source">): string {
  const how = h.source === "workers-ai" ? "Workers AI 生成" : "模板占位";
  return `> 项目：${p.name}（\`${p.slug}\`）｜岗位：${ROLES[h.role].title}｜${how}｜状态：草稿，未经 CEO 批准不得对外使用\n\n`;
}
