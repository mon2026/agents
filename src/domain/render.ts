import { HANDOFFS, ROLES } from "./catalog";
import { latestDecisions, pendingCeoDecisions } from "./gates";
import { SOCIAL_CHANNELS } from "../external/social-channels";
import {
  DECISION_TITLES,
  EMPTY_ENGINEERING,
  type Decision,
  type DecisionId,
  type EngineeringState,
  type Handoff,
  type ProjectState,
} from "./types";

const ENGINEERING_LABEL: Record<EngineeringState["status"], string> = {
  "not-started": "未开始",
  "waiting-config": "等待配置",
  "creating-repo": "建仓中",
  coding: "Cursor 研发中",
  committed: "PR 已开，等 CI 通过后自动合并",
  testing: "已合并，测试中",
  "test-passed": "测试通过，可部署内部预览",
  failed: "失败",
};

function repoLine(e: EngineeringState): string {
  if (!e.repoUrl) return "GitHub 待建（CEO 批准开发后由研发流水线建立）";
  return `GitHub ${e.repoUrl}${e.prUrl ? `，代码 PR ${e.prUrl}` : ""}`;
}

function deployLine(e: EngineeringState): string {
  if (e.publicUrl) return `公开上线 ${e.publicUrl}`;
  return e.deployUrl ? `内部预览 ${e.deployUrl}（非公开上线）` : "Cloudflare 待部署";
}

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

export function renderReadme(p: ProjectState, e: EngineeringState = EMPTY_ENGINEERING): string {
  return `# ${p.name}

- slug：\`${p.slug}\`
- 想法名称：${p.name}
- 启动日期：${shanghaiDate(new Date(p.createdAt))}
- 当前阶段：\`${p.stage}\`
- 正式文档：Notion 页面 ${p.notionPageId ? `\`${p.notionPageId}\`` : "待建（配置 NOTION_TOKEN 后自动建立）"}
- 代码仓库：${repoLine(e)}
- 部署项目：${deployLine(e)}；公开上线须 CEO 批准 D2

## CEO 想法原文

${p.idea}

## 本项目边界

- 本项目的文档、代码、部署只服务这一个想法。
- 交接物、监控、决定记录不得写入其他项目。
- 公开上线、花钱投放、对外报价和收款，必须等本项目的 CEO 书面决定。
`;
}

export function renderStatus(
  p: ProjectState,
  present: ReadonlySet<string>,
  history: Decision[],
  e: EngineeringState = EMPTY_ENGINEERING,
): string {
  const latest = latestDecisions(history);
  const has = (k: string) => present.has(k);
  const buildKeys = HANDOFFS.filter((h) => h.stage === "build" && !["requirements-acceptance", "engineering-delivery", "test-report", "weekly-report"].includes(h.key));
  const pending = pendingCeoDecisions(p.stage, present, history, {
    engineeringStatus: e.status,
    engineeringRetries: e.retries ?? 0,
    testVerdict: p.testVerdict,
  });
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
- GitHub：${e.repoUrl ?? "未建仓"}
- 研发：${ENGINEERING_LABEL[e.status]}${e.reason ? `（${e.reason}）` : ""}
- Cloudflare：${deployLine(e)}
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
${box(has("engineering-delivery"), "研发计划与交付说明草稿完成")}
${box(Boolean(e.repoUrl), "本项目独立 GitHub 仓库已建立")}
${box(Boolean(e.mergedPrUrl), "Cursor 研发的 PR 已在 CI 通过后合并")}
${box(e.status === "test-passed", "测试岗实测通过")}
${box(Boolean(e.deployUrl), "已部署到本项目独立 Worker 的内部预览")}
${box(Boolean(e.publicUrl), "D2 批准后已公开部署到本项目独立 Worker")}
${box(p.testVerdict !== "未测试", "测试报告给出结论")}
${box(buildKeys.every((h) => has(h.key)), "运维、投放、销售、市场准备材料完成")}
${box(has("weekly-report"), "至少一份竞品周报完成")}
${box(Boolean(latest.D2 && latest.D3 && latest.D4), "CEO 已分别决定公开上线、花钱投放、对外报价收款")}
`;
}

export function renderExecutions(
  p: ProjectState,
  executions: { kind: string; status: string; executed: boolean; message: string; url: string | null; at: string | null }[],
): string {
  const rows = executions.length
    ? executions
        .map(
          (e) =>
            `- ${e.kind}：${e.status}；${e.executed ? "已实际执行" : "未执行"}；${e.message}${e.url ? `；${e.url}` : ""}${e.at ? `；${e.at}` : ""}`,
        )
        .join("\n")
    : "- 暂无";
  return `# 对外动作执行记录

- slug：\`${p.slug}\`
- 想法名称：${p.name}

CEO 批准后系统会真正执行对应动作。缺账号或接口时记为失败，不会假装已执行。

${rows}
`;
}

/** 决定记录的「记录人」按来源显示：Telegram 按钮/控制台表单分别标注。 */
function decisionRecorder(recordedBy?: string): string {
  if (recordedBy === "ceo-telegram") return "CEO（Telegram 按钮）";
  if (recordedBy === "ceo-console") return "CEO 控制台";
  return recordedBy ?? "CEO 控制台";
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
    lines.push(`- CEO 原文：${d ? d.note : "无"}`, `- 记录人：${d ? decisionRecorder(d.recordedBy) : "无"}`);
    return lines.join("\n");
  };
  const historyLines = history.length
    ? history.map((d) => `- ${shanghaiDateTime(new Date(d.decidedAt))} ${d.id} ${d.outcome}${d.limit ? `（${d.limit}）` : ""}：${d.note}`).join("\n")
    : "- 暂无";
  return `# CEO 决定记录

- slug：\`${p.slug}\`
- 想法名称：${p.name}

每条决定单独记录。没有 CEO 原文或明确结论，视为未批准。

${([
  ...(["D1", "D2", "D3", "D4", "D5"] as const),
  ...SOCIAL_CHANNELS.map((c) => c.decisionId),
] as DecisionId[])
  .map(section)
  .join("\n\n")}

## 历史

${historyLines}
`;
}

export const SOURCE_LABEL: Record<Handoff["source"], string> = {
  "workers-ai": "Workers AI",
  deepseek: "DeepSeek（Workers AI 不可用时的备用）",
  template: "模板占位",
};

export function banner(p: Pick<ProjectState, "slug" | "name">, h: Pick<Handoff, "role" | "source" | "model">): string {
  const how = h.source === "template" ? SOURCE_LABEL.template : `${SOURCE_LABEL[h.source]} 生成${h.model ? `，模型 ${h.model}` : ""}`;
  return `> 项目：${p.name}（\`${p.slug}\`）｜岗位：${ROLES[h.role]?.title ?? h.role}｜${how}｜状态：草稿，未经 CEO 批准不得对外使用\n\n`;
}
