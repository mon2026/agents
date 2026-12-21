import { getAgentByName } from "agents";
import { withAssetContentType } from "./assets";
import {
  DECISION_OUTCOMES,
  isExternalActionKind,
  type DecisionId,
  type ExternalActionKind,
} from "./domain/types";
import { channelStatus } from "./external";
import { socialChannelStatus } from "./external/social-channels";
import { ServiceError } from "./engineering";
import { notionEnabled } from "./notion";
import { handleTelegramWebhook, telegramWebhookSecret } from "./telegram-webhook";
import { makeSlug, SLUG_RE } from "./domain/slug";
import { setTelegramWebhook } from "./external/telegram";
import type { Result } from "./agents/project";

export { CompanyAgent } from "./agents/company";
export { ProjectAgent } from "./agents/project";

const MAX_IDEA = 4000;
const MAX_NAME = 80;
const MAX_NOTE = 2000;
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function error(status: number, message: string): Response {
  return json({ error: message }, status);
}

function fromResult<T>(r: Result<T>, status = 200): Response {
  return r.ok ? json(r.value, status) : error(r.status, r.error);
}

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}

async function isCeo(request: Request, env: Env): Promise<boolean> {
  const expected = env.CEO_TOKEN;
  if (!expected) return false;
  const header = request.headers.get("Authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.headers.get("Content-Type")?.includes("application/json")) return null;
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

async function project(env: Env, slug: string) {
  return getAgentByName(env.ProjectAgent, slug);
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean).slice(1);
  const method = request.method;

  if (parts[0] === "health" && method === "GET") {
    return json({
      ok: true,
      llm: env.LLM_MODE === "template" ? "template" : "workers-ai",
      model: env.AI_MODEL,
      notion: notionEnabled(env),
      ceoTokenConfigured: Boolean(env.CEO_TOKEN),
      deepseekConfigured: Boolean(env.DEEPSEEK_KEY),
      cursorConfigured: Boolean(env.CURSOR_API_KEY),
      githubConfigured: Boolean(env.GITHUB_TOKEN),
      ...channelStatus(env),
      socialChannels: socialChannelStatus(env),
    });
  }

  // Telegram webhook 用 setWebhook 时约定的 secret_token 验证，不走 CEO 令牌。
  if (parts[0] === "telegram" && parts[1] === "webhook") {
    return handleTelegramWebhook(request, env);
  }

  if (!env.CEO_TOKEN) return error(503, "服务端未配置 CEO_TOKEN，控制台不可用");
  if (!(await isCeo(request, env))) return error(401, "需要 CEO 令牌");

  // CEO 配好 TELEGRAM_BOT_TOKEN 后调用一次，向 Telegram 注册 webhook。
  if (parts[0] === "telegram" && parts[1] === "setup" && method === "POST") {
    const secret = telegramWebhookSecret(env);
    if (!env.TELEGRAM_BOT_TOKEN) {
      return error(409, "未配置 TELEGRAM_BOT_TOKEN：请在 Telegram 找 @BotFather 创建机器人，把令牌配到 Cloudflare dashboard 的 Worker secret 后重试");
    }
    if (!secret) return error(409, "未配置 webhook secret（TELEGRAM_WEBHOOK_SECRET 或 CEO_TOKEN）");
    try {
      const url = `${new URL(request.url).origin}/api/telegram/webhook`;
      const r = await setTelegramWebhook({ env, url, secret });
      return json({ webhookUrl: url, pendingUpdateCount: r.pendingUpdateCount });
    } catch (err) {
      return error(err instanceof ServiceError ? err.status : 502, err instanceof Error ? err.message : String(err));
    }
  }

  if (parts[0] !== "projects") return error(404, "没有这个接口");
  const hq = await getAgentByName(env.CompanyAgent, "hq");

  if (parts.length === 1) {
    if (method === "GET") return json(await hq.list());
    if (method !== "POST") return error(405, "不支持的方法");
    const body = await readJson(request);
    if (!body) return error(400, "请求体必须是 JSON");
    const name = str(body.name).trim();
    const idea = str(body.idea).trim();
    if (!name || name.length > MAX_NAME) return error(400, `想法名称必填，最多 ${MAX_NAME} 字`);
    if (!idea || idea.length > MAX_IDEA) return error(400, `想法原文必填，最多 ${MAX_IDEA} 字`);
    const slug = makeSlug(str(body.slug), name);
    if (!SLUG_RE.test(slug) || slug.length > 40) {
      return error(400, "slug 只能用小写英文、数字和连字符，最多 40 字符");
    }
    const now = new Date().toISOString();
    if (!(await hq.reserve(slug, name, idea, now))) return error(409, `slug「${slug}」已被占用，请换一个`);
    const stub = await project(env, slug);
    const r = await stub.init({ slug, name, idea });
    if (!r.ok) await hq.release(slug);
    return fromResult(r, 201);
  }

  const slug = parts[1];
  if (!SLUG_RE.test(slug) || !(await hq.has(slug))) return error(404, "项目不存在");
  const stub = await project(env, slug);
  const action = parts[2];

  if (!action && method === "GET") return fromResult(await stub.snapshot());

  if (action === "export" && method === "GET") {
    const r = await stub.snapshot();
    return r.ok ? json({ slug, files: r.value.workspace }) : error(r.status, r.error);
  }

  if (method !== "POST") return error(405, "不支持的方法");
  const body = await readJson(request);
  if (!body) return error(400, "请求体必须是 JSON");

  if (action === "decisions") {
    const id = str(body.id) as DecisionId;
    if (!(id in DECISION_OUTCOMES)) return error(400, "未知的决定编号");
    const oneClick = body.oneClick === true;
    const approveOutcome = id === "D1" ? "做" : id === "D5" ? "继续" : "批准";
    // 一键批准只记录 CEO 在控制台点了批准；拒绝和其他结论仍要原文和 slug 确认。
    if (!oneClick && str(body.confirm) !== slug) return error(400, "请输入本项目 slug 以确认这是 CEO 的明确决定");
    const outcome = oneClick ? approveOutcome : str(body.outcome);
    const note = oneClick ? "控制台一键批准" : str(body.note);
    if (note.length > MAX_NOTE) return error(400, `CEO 原文最多 ${MAX_NOTE} 字`);
    return fromResult(
      await stub.decide({ id, outcome, note, limit: str(body.limit) || undefined }),
    );
  }

  if (action === "regenerate") {
    const stage = str(body.stage);
    if (!["intake", "feasibility", "build", "operate"].includes(stage)) return error(400, "stage 不合法");
    const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === "string") : undefined;
    return fromResult(await stub.regenerate({ stage: stage as "intake" | "feasibility" | "build" | "operate", keys }));
  }

  if (action === "actions") {
    const kind = str(body.kind);
    if (!isExternalActionKind(kind)) return error(400, "未知的对外动作");
    return fromResult(
      await stub.requestExternalAction({
        kind,
        note: str(body.note).slice(0, MAX_NOTE),
        recipient: str(body.recipient).slice(0, 200),
        amount: str(body.amount).slice(0, 50),
      }),
    );
  }

  if (action === "channels") {
    const channels = Array.isArray(body.channels) ? body.channels.filter((c): c is string => typeof c === "string") : null;
    if (!channels) return error(400, "channels 必须是渠道 id 数组");
    return fromResult(await stub.setSocialChannels({ channels }));
  }

  if (action === "intents") {
    const kind = str(body.kind);
    const text = str(body.text);
    if (!text.trim()) return error(400, "必须写清意图内容");
    if (text.length > MAX_NOTE) return error(400, `意图内容最多 ${MAX_NOTE} 字`);
    return fromResult(await stub.submitIntentAndPlan({ fromActor: "ceo-console", kind: kind || "follow-up", text }));
  }

  if (action === "telegram-catchup") {
    // 补推：把已产出的需 CEO 过目交接物与当前待批门禁推到 TG 群。
    // 用于旧版本产出的文档补推、推送格式升级后重发带按钮的待批消息；force 强制重发待批。
    return fromResult(await stub.telegramCatchup({ force: body.force === true }));
  }

  if (action === "intents-cleanup") {
    // 清理历史遗留的排队意图（仅标记完成，不触发执行、不推送）
    return fromResult(await stub.clearStaleIntents());
  }

  if (action === "messages") {
    const text = str(body.text);
    if (text.length > MAX_NOTE) return error(400, `消息最多 ${MAX_NOTE} 字`);
    return fromResult(await stub.talkToMain(text));
  }

  if (action === "engineering") {
    const op = str(body.op);
    if (op === "refresh") return fromResult(await stub.refreshEngineering());
    if (op !== "start" && op !== "record-test" && op !== "record-deploy" && op !== "record-production") {
      return error(400, "op 只能是 start、refresh、record-test、record-deploy 或 record-production");
    }
    // 建仓、调用 Cursor（产生费用）、登记测试结论、登记部署和登记生产问题都要手动输入 slug 确认。
    if (str(body.confirm) !== slug) return error(400, "请输入本项目 slug 以确认");
    if (op === "start") {
      return fromResult(await stub.startEngineering({ repoUrl: str(body.repoUrl).slice(0, 200), repoName: str(body.repoName).slice(0, 100) }));
    }
    if (op === "record-test") {
      return fromResult(await stub.recordTest({ verdict: str(body.verdict), note: str(body.note).slice(0, MAX_NOTE) }));
    }
    if (op === "record-production") {
      return fromResult(await stub.recordProductionIssue({ note: str(body.note).slice(0, MAX_NOTE) }));
    }
    return fromResult(await stub.recordDeployment({ url: str(body.url).slice(0, 300), note: str(body.note).slice(0, MAX_NOTE) }));
  }

  return error(404, "没有这个接口");
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        console.error(JSON.stringify({ msg: "api error", path: url.pathname, error: String(err) }));
        return error(500, "服务端错误");
      }
    }
    return withAssetContentType(request, await env.ASSETS.fetch(request));
  },
} satisfies ExportedHandler<Env>;
