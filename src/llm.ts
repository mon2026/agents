import { ROLES, type HandoffDef } from "./domain/catalog";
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
  source: "workers-ai" | "template";
  warning?: string;
}

export const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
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
  const role = ROLES[def.role];
  const system = [
    `你是一家虚拟软件公司的「${role.title}」岗位 agent。职责：${role.duty}`,
    `你只为项目「${ctx.name}」（slug: ${ctx.slug}）工作，不得引用或混入其他项目。`,
    "公司铁律：未经 CEO 在控制台明确批准，不得公开部署、不得花钱、不得对外发信、报价或收款。你写的一切都是草稿。",
    "只输出 Markdown 正文，不要输出解释或代码围栏。用简体中文。保留模板的标题结构，把 `<待填>` 换成实际内容。",
  ].join("\n");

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
    `> 模板占位稿：${reason}。请配置 Workers AI 后重新生成，或由「${ROLES[def.role].title}」人工补全。`,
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
}

export async function generateHandoff(env: LlmEnv, def: HandoffDef, ctx: GenerationContext): Promise<Generated> {
  if (env.LLM_MODE === "template" || !env.AI) {
    return { content: templateDraft(def, ctx, "当前为模板模式（LLM_MODE=template）"), source: "template" };
  }
  const { system, user } = buildPrompt(def, ctx);
  const model = env.AI_MODEL || DEFAULT_MODEL;
  try {
    const result = await env.AI.run(model as keyof AiModels, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: 2048,
      temperature: 0.4,
    } as never);
    const text = cleanOutput(extractText(result));
    if (!text) throw new Error("模型返回为空");
    return { content: text, source: "workers-ai" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: templateDraft(def, ctx, `Workers AI 调用失败（${msg.slice(0, 200)}）`),
      source: "template",
      warning: msg,
    };
  }
}
