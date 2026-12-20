import { completeChat, DEFAULT_MODEL, type LlmEnv } from "../llm";
import type { ProjectSummary } from "../domain/types";

/**
 * CEO 群消息意图识别：纯查进展回状态报告；新想法/调研请求先匹配已有项目
 * （相似则续接），没有相似的登记新项目进入调研流程。LLM 优先，失败回退规则。
 */

export type CeoIntent =
  | { kind: "list-projects" }
  | { kind: "progress" }
  | { kind: "new-idea"; topic: string; matchedSlug: string | null };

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

/** 规则回退：项目名/slug 直接出现在消息里，或与项目名/想法有足够的关键词重合。 */
const GENERIC_GRAMS = new Set([
  // 「调研一下」「做个」「我有个想法」这类请求措辞的 2 字滑窗，不算主题相似
  "调研", "研一", "一下", "研究", "究一", "了解", "解一", "分析", "评估", "调查", "看看", "查查", "查一",
  "做个", "做一", "搞个", "搞一", "一个", "我想", "想搞", "想要", "要一", "有个", "个想", "想法", "新项",
  "帮我", "帮忙", "请帮", "继续", "把它", "这个", "那个", "什么", "怎么", "如何", "现在", "进展", "状态",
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

function ruleIntent(text: string, projects: ProjectSummary[]): IntentDecision {
  if (LIST_RE.test(text)) {
    return { intent: { kind: "list-projects" }, source: "rule-fallback", model: null, reason: "消息是要项目列表" };
  }
  if (NEW_IDEA_RE.test(text)) {
    const topic = stripTopic(text) || text;
    const matched = ruleMatchProject(text, projects);
    return {
      intent: { kind: "new-idea", topic, matchedSlug: matched },
      source: "rule-fallback",
      model: null,
      reason: matched
        ? `消息像新想法/调研请求，且与已有项目 ${matched} 相似`
        : "消息像新想法/调研请求，且没有相似的已有项目",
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
  const result = await completeChat(
    env,
    [
      {
        role: "system",
        content:
          "你是虚拟软件公司的消息路由。判断 CEO 群消息的意图，并判断它是否和某个已有项目相似。只输出一个 JSON 对象，不要输出其他文字。不要输出密钥或令牌。",
      },
      {
        role: "user",
        content: [
          `CEO 消息：「${text}」`,
          projects.length ? `已有项目：\n${catalog}` : "还没有任何项目。",
          "意图只能是：new-idea（新想法/调研/开发请求，想启动或继续做某件事）、progress（纯查进展/闲聊/其他）、list-projects（要项目列表）。",
          "如果是 new-idea：topic 是这件事的简短名字（去掉「调研一下」「做个」这类动词）；matched_slug 是相似项目的 slug（消息和项目讲的是同一件事或同一主题时才算相似，拿不准就留空），没有相似项目就留空。",
          "输出格式：{\"intent\":\"new-idea|progress|list-projects\",\"topic\":\"...\",\"matched_slug\":\"...\",\"reason\":\"一句话理由\"}",
        ].join("\n"),
      },
    ],
    fetcher,
  );
  if (!result?.text.trim()) return fallback;
  const parsed = parseLlmIntent(result.text, projects);
  return parsed ? { ...parsed, model: result.model || DEFAULT_MODEL } : fallback;
}
