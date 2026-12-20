import { roleTitle, type HandoffDef } from "./domain/catalog";
import { workerById } from "./harness/registry";
import type { HandoffSource } from "./domain/types";
import { deepseekWebSearch, formatSearchResults } from "./external/deepseek-search";
import { TEMPLATES } from "./templates.generated";

export interface GenerationContext {
  slug: string;
  name: string;
  idea: string;
  date: string;
  ceoNotes: string[];
  previous: { title: string; content: string }[];
}

export interface Generated {
  content: string;
  source: HandoffSource;
  /** 实际使用的模型；模板占位稿为 null。 */
  model: string | null;
  warning?: string;
}

export const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-chat";
const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const MAX_CONTEXT_CHARS_PER_DOC = 2500;

export function fillTemplate(def: HandoffDef, ctx: GenerationContext): string {
  const raw = TEMPLATES[def.template] ?? `# ${def.title}\n`;
  return raw
    .replace(/^# (.+?)模板$/m, `# ${def.title}（草稿）`)
    .replaceAll("`<slug>`", `\`${ctx.slug}\``)
    .replace(/(想法名称：)`<待填>`/, `$1${ctx.name}`)
    .replaceAll("`<YYYY-MM-DD>`", ctx.date);
}

export function buildPrompt(def: HandoffDef, ctx: GenerationContext): { system: string; user: string } {
  const worker = workerById(def.role);
  const system = [
    worker?.prompt ?? `你是一家虚拟软件公司的「${roleTitle(def.role)}」岗位 agent。`,
    worker ? `职责：${worker.duty}` : "",
    `你只为项目「${ctx.name}」（slug: ${ctx.slug}）工作，不得引用或混入其他项目。`,
    "公司铁律：未经 CEO 在控制台明确批准，不得公开部署、不得花钱、不得对外发信、报价或收款。你写的一切都是草稿。",
    "只输出 Markdown 正文，不要输出解释或代码围栏。用简体中文。保留模板的标题结构，把 `<待填>` 换成实际内容。",
  ]
    .filter(Boolean)
    .join("\n");

  const prev = ctx.previous
    .map((p) => `### ${p.title}\n${p.content.slice(0, MAX_CONTEXT_CHARS_PER_DOC)}`)
    .join("\n\n");

  const user = [
    `CEO 想法原文：\n${ctx.idea}`,
    ctx.ceoNotes.length ? `CEO 已有决定与原文：\n${ctx.ceoNotes.map((n) => `- ${n}`).join("\n")}` : "",
    prev ? `本项目已有交接物（节选）：\n${prev}` : "",
    `写作要求：${def.guidance}`,
    `今天日期：${ctx.date}`,
    `请按下面模板写「${def.title}」：\n\n${fillTemplate(def, ctx)}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  return { system, user };
}

function templateDraft(def: HandoffDef, ctx: GenerationContext, reason: string): string {
  return [
    fillTemplate(def, ctx).trimEnd(),
    "",
    "---",
    "",
    `> 模板占位稿：${reason}。请检查 Workers AI 或 DeepSeek 后重新生成，或由「${roleTitle(def.role)}」人工补全。`,
    ">",
    `> CEO 想法原文：${ctx.idea.replace(/\n/g, " ")}`,
  ].join("\n");
}

function extractText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    if (typeof r.response === "string") return r.response;
    const choices = r.choices as { message?: { content?: string } }[] | undefined;
    const content = choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
  }
  return "";
}

function cleanOutput(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^```(?:markdown|md)?\s*\n/, "")
    .replace(/\n```\s*$/, "")
    .trim();
}

export interface LlmEnv {
  AI?: Ai;
  LLM_MODE?: string;
  AI_MODEL?: string;
  DEEPSEEK_KEY?: string;
  DEEPSEEK_MODEL?: string;
}

type Messages = { role: "system" | "user"; content: string }[];

async function runWorkersAi(ai: Ai, model: string, messages: Messages): Promise<string> {
  const result = await ai.run(model as keyof AiModels, { messages, max_tokens: 2048, temperature: 0.4 } as never);
  const text = cleanOutput(extractText(result));
  if (!text) throw new Error("模型返回为空");
  return text;
}

async function runDeepSeek(key: string, model: string, messages: Messages, fetcher: typeof fetch): Promise<string> {
  const res = await fetcher(DEEPSEEK_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, max_tokens: 2048, temperature: 0.4, stream: false }),
  });
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}：${(await res.text().catch(() => "")).slice(0, 200)}`);
  const text = cleanOutput(extractText(await res.json()));
  if (!text) throw new Error("DeepSeek 返回为空");
  return text;
}

const short = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200);

export interface ChatResult {
  text: string;
  source: "workers-ai" | "deepseek";
  model: string;
  warning?: string;
}

/**
 * 通用对话补全。先用 Workers AI；失败或没有绑定时改用 DeepSeek。
 * 模板模式或两路都失败时返回 null，由调用方回退到规则逻辑。
 * 提示词由调用方提供，这里不读取、不拼接任何密钥。
 */
export async function completeChat(
  env: LlmEnv,
  messages: Messages,
  fetcher: typeof fetch = fetch,
): Promise<ChatResult | null> {
  if (env.LLM_MODE === "template") return null;
  const failures: string[] = [];

  if (env.AI) {
    const model = env.AI_MODEL || DEFAULT_MODEL;
    try {
      return { text: await runWorkersAi(env.AI, model, messages), source: "workers-ai", model };
    } catch (err) {
      failures.push(`Workers AI 调用失败（${short(err)}）`);
    }
  } else {
    failures.push("没有 Workers AI 绑定");
  }

  if (env.DEEPSEEK_KEY) {
    const model = env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL;
    try {
      const text = await runDeepSeek(env.DEEPSEEK_KEY, model, messages, fetcher);
      return { text, source: "deepseek", model, warning: `${failures.join("；")}，已改用 DeepSeek` };
    } catch (err) {
      failures.push(`DeepSeek 调用失败（${short(err)}）`);
    }
  }

  return null;
}

/** 先用 Workers AI；额度用完或调用失败时改用 DeepSeek；都不可用时回退为模板占位稿，流程不中断。 */
export async function generateHandoff(
  env: LlmEnv,
  def: HandoffDef,
  ctx: GenerationContext,
  fetcher: typeof fetch = fetch,
): Promise<Generated> {
  if (env.LLM_MODE === "template") {
    return { content: templateDraft(def, ctx, "当前为模板模式（LLM_MODE=template）"), source: "template", model: null };
  }
  // 调研类交接物：先联网搜索真实信息（DeepSeek Search API），失败降级为无搜索生成，流程不中断。
  let searchContext = "";
  let searchNote: string | undefined;
  if (def.research && env.DEEPSEEK_KEY) {
    try {
      const query = `${ctx.name}。背景：${ctx.idea.slice(0, 60)}`.slice(0, 120);
      const results = await deepseekWebSearch(env, query, { count: 6, fetcher });
      if (results.length) {
        searchContext = `联网搜索到的真实资料（优先于写作要求里「无法联网」的限制；引用时必须用 [标题](url) 标注来源；资料里没有的信息仍按「待核实」处理，不得编造）：\n${formatSearchResults(results)}`;
      } else {
        searchNote = "联网搜索没有结果，本次未引用外部来源";
      }
    } catch (err) {
      searchNote = `联网搜索失败（${err instanceof Error ? err.message : String(err)}），本次未引用外部来源`;
    }
  }
  const { system, user } = buildPrompt(def, ctx);
  const messages: Messages = [
    { role: "system", content: system },
    { role: "user", content: searchContext ? `${user}\n\n${searchContext}` : user },
  ];
  const failures: string[] = [];

  if (env.AI) {
    const model = env.AI_MODEL || DEFAULT_MODEL;
    try {
      return {
        content: await runWorkersAi(env.AI, model, messages),
        source: "workers-ai",
        model,
        warning: searchNote,
      };
    } catch (err) {
      failures.push(`Workers AI 调用失败（${short(err)}）`);
    }
  } else {
    failures.push("没有 Workers AI 绑定");
  }

  if (env.DEEPSEEK_KEY) {
    const model = env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL;
    try {
      const content = await runDeepSeek(env.DEEPSEEK_KEY, model, messages, fetcher);
      return {
        content,
        source: "deepseek",
        model,
        warning: [failures.join("；"), searchNote].filter(Boolean).join("；") || undefined,
      };
    } catch (err) {
      failures.push(`DeepSeek 调用失败（${short(err)}）`);
    }
  }

  const reason = [...failures, searchNote].filter(Boolean).join("；");
  return { content: templateDraft(def, ctx, reason), source: "template", model: null, warning: reason };
}
