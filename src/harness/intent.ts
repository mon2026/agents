import { completeChat, DEFAULT_MODEL, type LlmEnv } from "../llm";
import type { ProjectSummary } from "../domain/types";

/**
 * CEO 群消息意图识别。LLM 优先，失败回退规则。按意图路由：
 * - progress：纯查进展 → 最近更新项目的状态报告
 * - list-projects：要项目列表
 * - new-idea（无相似项目）：登记新项目进入调研流程
 * - continue（有相似项目，同一件事继续推进）：续接该项目并推进流水线
 * - redirect（对已有项目澄清/修改方向）：把新方向写进项目记录并按新方向重做已有文档
 */

export type CeoIntent =
  | { kind: "list-projects" }
  | { kind: "progress" }
  | { kind: "new-idea"; topic: string; matchedSlug: string | null }
  | { kind: "continue"; matchedSlug: string }
  | { kind: "redirect"; matchedSlug: string }
  | { kind: "work-order"; matchedSlug: string };

export interface IntentDecision {
  intent: CeoIntent;
  source: "llm" | "rule-fallback";
  model: string | null;
  /** 给 CEO 看的判断理由（走哪条路径、为什么）。 */
  reason: string;
}

const LIST_RE = /^(\/projects|\/list|项目列表|列一下项目|列出项目|列项目|有哪些项目|有什么项目|全部项目|所有项目)/;
const NEW_IDEA_RE =
  /(调研|研究|了解|分析|评估|调查|看看|查一下|查查)一下|^(做个|做一个|搞个|搞一个|开发|立项|启动|新建|开个|开一个|我想做|我想搞|想要一个|我有个想法|有个想法|新想法|新项目|帮我想|计划做|准备做)/;
/** 澄清/修改已有项目方向的措辞。 */
const REDIRECT_RE = /(指的是|意思[是]|不是[^，。]*而是|方向(改|是|调整|明确)|改成|应该是|其实是|重新定义|重新理解|准确[的得]说|换句话说)/;
/** 让已有项目继续推进的行动指令。 */
const CONTINUE_RE = /^(开始|继续|接着|推进|动手|开工|做完|把它做完|继续做|接着做|按这个方向|就按|就这么)/;
/** 对已有项目的具体工作要求：点名项目 + 工作动词 + 具体交付物/深化措辞（区别于单纯「继续推进」）。 */
const WORK_ORDER_VERB_RE = /(调研|研究|分析|评估|调查|查|核实|补充|深化|细化|写|出|整理|对比|测试|验证)/;
const WORK_ORDER_OBJECT_RE = /(方案|文档|数据|报告|名单|对比|清单|细节|深入|详细|再|补)/;

/** 规则回退：项目名/slug 直接出现在消息里，或与项目名/想法有足够的关键词重合。 */
const GENERIC_GRAMS = new Set([
  // 「调研一下」「做个」「我有个想法」这类请求措辞的 2 字滑窗，不算主题相似
  "调研", "研一", "一下", "研究", "究一", "了解", "解一", "分析", "评估", "调查", "看看", "查查", "查一",
  "做个", "做一", "搞个", "搞一", "一个", "我想", "想搞", "想要", "要一", "有个", "个想", "想法", "新项",
  "帮我", "帮忙", "请帮", "继续", "把它", "这个", "那个", "什么", "怎么", "如何", "现在", "进展", "状态",
  "开始", "指的", "方向", "不是", "而是", "先不", "保持", "记下",
]);

export function ruleMatchProject(text: string, projects: ProjectSummary[]): string | null {
  for (const p of projects) {
    if (p.name.length >= 2 && text.includes(p.name)) return p.slug;
  }
  for (const p of projects) {
    if (new RegExp(`(^|[^a-z0-9])${p.slug}([^a-z0-9]|$)`).test(text)) return p.slug;
  }
  // 2 字滑窗重合：消息与项目名/想法共享的主题片段足够多才算相似。
  // 「调研一下」这类通用措辞的滑窗先剔除，避免任何调研请求都误匹配到带同样措辞的旧项目。
  const grams = new Set<string>();
  const clean = text.replace(/\s+/g, "");
  for (let i = 0; i + 1 < clean.length; i++) {
    const g = clean.slice(i, i + 2);
    if (!GENERIC_GRAMS.has(g)) grams.add(g);
  }
  let best: { slug: string; hits: number } | null = null;
  for (const p of projects) {
    const target = `${p.name}${p.idea ?? ""}`.replace(/\s+/g, "");
    const targetGrams = new Set<string>();
    for (let i = 0; i + 1 < target.length; i++) {
      const g = target.slice(i, i + 2);
      if (!GENERIC_GRAMS.has(g)) targetGrams.add(g);
    }
    let hits = 0;
    for (const g of targetGrams) if (grams.has(g)) hits++;
    if (hits >= 4 && (!best || hits > best.hits)) best = { slug: p.slug, hits };
  }
  return best?.slug ?? null;
}

function stripTopic(text: string): string {
  return text
    .replace(/^(请|麻烦|帮我?|帮忙)?(帮忙)?/, "")
    .replace(/^(调研|研究|了解|分析|评估|调查|看看|查一下|查查)一下?/, "")
    .replace(/^(做个|做一个|搞个|搞一个|开发|立项|启动|新建|开个|开一个|我想做|我想搞|想要一个|我有个想法|有个想法|新想法|新项目|帮我想|计划做|准备做)(一个)?/, "")
    .replace(/^[的，。,.\s]+/, "")
    .trim();
}

export function ruleIntent(text: string, projects: ProjectSummary[]): IntentDecision {
  if (LIST_RE.test(text)) {
    return { intent: { kind: "list-projects" }, source: "rule-fallback", model: null, reason: "消息是要项目列表" };
  }
  const latest = [...projects].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.slug ?? null;
  const matched = ruleMatchProject(text, projects) ?? latest;
  // 对已有项目的方向澄清/修改：写进项目记录并按新方向重做文档
  if (REDIRECT_RE.test(text) && matched) {
    return {
      intent: { kind: "redirect", matchedSlug: matched },
      source: "rule-fallback",
      model: null,
      reason: `消息在澄清或修改项目 ${matched} 的方向`,
    };
  }
  // 行动指令：让已有项目继续推进
  if (CONTINUE_RE.test(text) && matched) {
    return {
      intent: { kind: "continue", matchedSlug: matched },
      source: "rule-fallback",
      model: null,
      reason: `消息是让项目 ${matched} 继续推进的行动指令`,
    };
  }
  // 工作指令：点名某个已有项目（名字或 slug），要求岗位实际做一件具体的事
  // （深入调研某主题、补充某文档、查某数据、出某方案）。区别于「继续推进」：
  // 这里要有具体交付物或深化措辞，而不只是让项目按原计划走。
  const explicit = projects.find(
    (p) =>
      (p.name.length >= 2 && text.includes(p.name)) ||
      new RegExp(`(^|[^a-z0-9])${p.slug}([^a-z0-9]|$)`).test(text),
  );
  if (explicit && WORK_ORDER_VERB_RE.test(text) && WORK_ORDER_OBJECT_RE.test(text)) {
    return {
      intent: { kind: "work-order", matchedSlug: explicit.slug },
      source: "rule-fallback",
      model: null,
      reason: `消息点名了项目 ${explicit.slug} 并要求做一件具体的工作`,
    };
  }
  if (NEW_IDEA_RE.test(text)) {
    const topic = stripTopic(text) || text;
    const similar = ruleMatchProject(text, projects);
    if (similar) {
      return {
        intent: { kind: "continue", matchedSlug: similar },
        source: "rule-fallback",
        model: null,
        reason: `消息和已有项目 ${similar} 是同一件事，续接推进`,
      };
    }
    return {
      intent: { kind: "new-idea", topic, matchedSlug: null },
      source: "rule-fallback",
      model: null,
      reason: "消息像新想法/调研请求，且没有相似的已有项目",
    };
  }
  return { intent: { kind: "progress" }, source: "rule-fallback", model: null, reason: "消息像进展询问，回最近更新项目的状态" };
}

interface LlmIntent {
  intent?: string;
  topic?: string;
  matched_slug?: string;
  reason?: string;
}

function parseLlmIntent(raw: string, projects: ProjectSummary[]): IntentDecision | null {
  const jsonText = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  let parsed: LlmIntent;
  try {
    parsed = JSON.parse(jsonText) as LlmIntent;
  } catch {
    return null;
  }
  const known = new Set(projects.map((p) => p.slug));
  const matchedSlug = parsed.matched_slug && known.has(parsed.matched_slug) ? parsed.matched_slug : null;
  const reason = (parsed.reason ?? "").slice(0, 200);
  if (parsed.intent === "list-projects") {
    return { intent: { kind: "list-projects" }, source: "llm", model: null, reason: reason || "消息是要项目列表" };
  }
  if (parsed.intent === "redirect") {
    if (!matchedSlug) return null;
    return { intent: { kind: "redirect", matchedSlug }, source: "llm", model: null, reason: reason || `消息在澄清项目 ${matchedSlug} 的方向` };
  }
  if (parsed.intent === "continue") {
    if (!matchedSlug) return null;
    return { intent: { kind: "continue", matchedSlug }, source: "llm", model: null, reason: reason || `消息是让项目 ${matchedSlug} 继续推进` };
  }
  if (parsed.intent === "work-order") {
    if (!matchedSlug) return null;
    return { intent: { kind: "work-order", matchedSlug }, source: "llm", model: null, reason: reason || `消息是对项目 ${matchedSlug} 的具体工作要求` };
  }
  if (parsed.intent === "new-idea") {
    const topic = (parsed.topic ?? "").trim().slice(0, 80);
    if (!topic) return null;
    return {
      intent: { kind: "new-idea", topic, matchedSlug },
      source: "llm",
      model: null,
      reason: reason || (matchedSlug ? `与已有项目 ${matchedSlug} 相似` : "没有相似的已有项目"),
    };
  }
  if (parsed.intent === "progress") {
    return { intent: { kind: "progress" }, source: "llm", model: null, reason: reason || "消息像进展询问" };
  }
  return null;
}

/** 意图识别 + 相似项目匹配，一次 LLM 调用完成；失败或模板模式回退规则。 */
export async function classifyCeoMessage(
  env: LlmEnv,
  text: string,
  projects: ProjectSummary[],
  fetcher: typeof fetch = fetch,
): Promise<IntentDecision> {
  const fallback = ruleIntent(text, projects);
  if (env.LLM_MODE === "template") return fallback;
  const catalog = projects
    .slice(0, 30)
    .map((p) => `- ${p.slug}｜${p.name}｜阶段 ${p.stage}｜想法：${(p.idea ?? "").slice(0, 80)}`)
    .join("\n");
  const result = await completeChat(env, [
    {
      role: "system",
      content:
        "你是虚拟软件公司的消息路由。判断 CEO 群消息的意图，并判断它针对哪个已有项目。只输出一个 JSON 对象，不要输出其他文字。不要输出密钥或令牌。",
    },
    {
      role: "user",
      content: [
        `CEO 消息：「${text}」`,
        projects.length ? `已有项目：\n${catalog}` : "还没有任何项目。",
        "意图只能是：new-idea（新想法/调研/开发请求，想启动一件和已有项目都不同的事）、redirect（对某个已有项目的方向澄清或修改，比如「X 指的是 Y」「不是 A 是 B」「改成 Z」，或在此基础上让项目按新理解重做）、continue（让某个已有项目按原计划继续推进的行动指令，比如「开始」「继续」「接着做」）、work-order（对某个已有项目提出的具体工作要求：要岗位实际去做一件新的事并给出交付物，比如「深入调研某主题」「补充/深化某份文档」「查某项数据」「出某份方案」——区别于 continue 只是让项目按原计划走）、progress（纯查进展/闲聊/其他）、list-projects（要项目列表）。",
        "如果是 new-idea：topic 是这件事的简短名字（去掉「调研一下」「做个」这类动词）；matched_slug 留空。",
        "如果是 redirect、continue 或 work-order：matched_slug 是目标项目的 slug（redirect 拿不准目标时选最近更新的项目），没有合适项目就改判 progress。",
        "输出格式：{\"intent\":\"new-idea|redirect|continue|work-order|progress|list-projects\",\"topic\":\"...\",\"matched_slug\":\"...\",\"reason\":\"一句话理由\"}",
      ].join("\n"),
    },
  ], fetcher);
  if (!result?.text.trim()) return fallback;
  const parsed = parseLlmIntent(result.text, projects);
  return parsed ? { ...parsed, model: result.model || DEFAULT_MODEL } : fallback;
}

/**
 * 从角色交接物里提取可行动意图（如运维发现线上报错→修复意图、测试发现缺陷→修复意图、
 * 监控发现竞品大动作→跟进意图），交给 Planner 统一规划（可跨角色派工）。
 * LLM 失败或没有可行动发现时返回空数组，不阻塞交接物流程。
 */
export async function extractActionableIntents(
  env: LlmEnv,
  input: { roleTitle: string; title: string; content: string },
  fetcher: typeof fetch = fetch,
): Promise<{ kind: "fix" | "follow-up"; text: string }[]> {
  if (env.LLM_MODE === "template") return [];
  const result = await completeChat(env, [
    {
      role: "system",
      content:
        "你是虚拟软件公司的意图提取器。从岗位交接物里找出需要其他岗位跟进的可行动发现。只输出一个 JSON 数组，不要输出其他文字。",
    },
    {
      role: "user",
      content: [
        `岗位：${input.roleTitle}`,
        `交接物：${input.title}`,
        `内容节选：\n${input.content.slice(0, 3000)}`,
        "只提取「需要别的岗位接下来做具体动作」的发现：fix=发现了缺陷/线上报错/需要研发修复的问题；follow-up=需要跟进核实或推进的事项（如竞品大动作、待核实的风险）。",
        "没有可行动发现就输出 []。每条一句话，写清现象和需要做什么。最多 3 条。",
        '输出格式：[{"kind":"fix|follow-up","text":"..."}]',
      ].join("\n"),
    },
  ], fetcher);
  if (!result?.text.trim()) return [];
  const jsonText = result.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    const parsed = JSON.parse(jsonText) as { kind?: string; text?: string }[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x.text === "string" && x.text.trim() && (x.kind === "fix" || x.kind === "follow-up"))
      .slice(0, 3)
      .map((x) => ({ kind: x.kind as "fix" | "follow-up", text: String(x.text).slice(0, 300) }));
  } catch {
    return [];
  }
}
