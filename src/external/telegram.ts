import { ServiceError } from "../engineering";
import { telegramMissing, type ExternalEnv } from "./config";
import { missingMessage } from "./limits";

/** Telegram Bot API 客户端。凭据只从 Worker secret 读取，不写进提示词。 */

export interface TelegramKeyboardButton {
  text: string;
  data: string;
}

/** HTML 转义：parse_mode=HTML 时所有裸文本必须先过这个。 */
export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 把交接物/回复用的 Markdown 渲染成 Telegram HTML：标题加粗、引用斜体、
 * 行内代码用 <code>（点按即复制）、链接可点、列表去掉裸露的 #、>、反引号。
 * 逐行累积到 limit 为止（不切断标签），超出加节选提示。
 */
export function markdownToTelegramHtml(md: string, limit = 3600): string {
  const inline = (s: string): string =>
    escapeTelegramHtml(s)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  const lines: string[] = [];
  let length = 0;
  let truncated = false;
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim() || /^-{3,}$/.test(line.trim())) continue;
    let html: string;
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const quote = line.match(/^>\s?(.*)$/);
    const todo = line.match(/^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/);
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (heading) html = `<b>${inline(heading[2])}</b>`;
    else if (quote) html = quote[1].trim() ? `<i>${inline(quote[1])}</i>` : "";
    else if (todo) html = `${todo[1].toLowerCase() === "x" ? "☑" : "☐"} ${inline(todo[2])}`;
    else if (bullet) html = `• ${inline(bullet[1])}`;
    else if (line.startsWith("|")) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
      html = inline(cells.join(" ｜ "));
    } else html = inline(line);
    if (!html) continue;
    // Telegram 按（实体解析后的）可见字符数计长，这里按去标签长度估算，留足余量。
    const visible = html.replace(/<[^>]+>/g, "").length;
    if (length + visible + 1 > limit) {
      truncated = true;
      break;
    }
    lines.push(html);
    length += visible + 1;
  }
  return (
    lines.join("\n") +
    (truncated ? "\n\n…（以上为节选）" : "") +
    ""
  ).replace(/（([a-z0-9][a-z0-9-]{0,40})）/g, "（<code>$1</code>）")
    .replace(/【([a-z0-9][a-z0-9-]{0,40})】/g, "【<code>$1</code>】")
    .replace(/(^|[^a-z0-9-])@([a-z0-9][a-z0-9-]{0,40})/g, "$1<code>@$2</code>");
}

/**
 * 短通知的 HTML 化：转义后把项目 slug 模式（（slug）、【slug】、@slug）包进 <code>，
 * 点按即复制。用于 Main 回复、门禁确认等不含完整 Markdown 结构的消息。
 */
export function telegramNoticeHtml(text: string): string {
  return escapeTelegramHtml(text)
    .replace(/（([a-z0-9][a-z0-9-]{0,40})）/g, "（<code>$1</code>）")
    .replace(/【([a-z0-9][a-z0-9-]{0,40})】/g, "【<code>$1</code>】")
    .replace(/@([a-z0-9][a-z0-9-]{0,40})/g, "<code>@$1</code>");
}

export interface TelegramChat {
  id: number;
}

export interface TelegramUser {
  id: number;
}

export interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export function telegramApiUrl(env: ExternalEnv, method: string): string {
  return `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
}

function configError(action: string, env: ExternalEnv): ServiceError {
  return new ServiceError(
    `${missingMessage(action, telegramMissing(env))}请在 Cloudflare dashboard 打开 Worker virtual-software-company 的 Settings → Variables and Secrets，添加 secret TELEGRAM_BOT_TOKEN。令牌在 Telegram 里找 @BotFather 发 /newbot 创建机器人后签发。`,
    409,
  );
}

async function callTelegram<T>(
  env: ExternalEnv,
  method: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch,
): Promise<T> {
  const res = await fetcher(telegramApiUrl(env, method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  let body: { ok?: boolean; result?: T; description?: string } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    body = { description: raw.slice(0, 200) };
  }
  if (!res.ok || !body.ok) {
    throw new ServiceError(`Telegram ${method} 失败（${res.status}）：${body.description || raw.slice(0, 200)}`, 502);
  }
  return body.result as T;
}

/** 给绑定群发消息；buttons 非空时附内联键盘（每行一组批准/拒绝按钮）。parseMode=HTML 时文本须已转义。 */
export async function sendTelegramMessage(input: {
  env: ExternalEnv;
  chatId: string;
  text: string;
  parseMode?: "HTML";
  buttons?: TelegramKeyboardButton[][];
  fetcher?: typeof fetch;
}): Promise<{ messageId: number }> {
  if (telegramMissing(input.env).length) throw configError("Telegram 通知", input.env);
  const result = await callTelegram<{ message_id: number }>(
    input.env,
    "sendMessage",
    {
      chat_id: input.chatId,
      text: input.text,
      ...(input.parseMode ? { parse_mode: input.parseMode } : {}),
      ...(input.buttons?.length
        ? { reply_markup: { inline_keyboard: input.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } }
        : {}),
    },
    input.fetcher ?? fetch,
  );
  return { messageId: result.message_id };
}

/** 回应按钮点击（Telegram 会在 CEO 客户端弹提示）。 */
export async function answerTelegramCallbackQuery(input: {
  env: ExternalEnv;
  callbackQueryId: string;
  text: string;
  fetcher?: typeof fetch;
}): Promise<void> {
  if (telegramMissing(input.env).length) throw configError("Telegram 回应", input.env);
  await callTelegram<boolean>(
    input.env,
    "answerCallbackQuery",
    { callback_query_id: input.callbackQueryId, text: input.text.slice(0, 200) },
    input.fetcher ?? fetch,
  );
}

/** 注册 webhook；secret_token 由 Telegram 在每次推送时回传，回调端点据此验证。 */
export async function setTelegramWebhook(input: {
  env: ExternalEnv;
  url: string;
  secret: string;
  fetcher?: typeof fetch;
}): Promise<{ url: string; pendingUpdateCount: number }> {
  if (telegramMissing(input.env).length) throw configError("Telegram webhook 注册", input.env);
  return callTelegram(input.env, "setWebhook", {
    url: input.url,
    secret_token: input.secret,
    allowed_updates: ["message", "callback_query"],
  }, input.fetcher ?? fetch);
}

export async function getTelegramWebhookInfo(input: {
  env: ExternalEnv;
  fetcher?: typeof fetch;
}): Promise<{ url: string; pending_update_count: number; last_error_message?: string }> {
  if (telegramMissing(input.env).length) throw configError("Telegram webhook 查询", input.env);
  return callTelegram(input.env, "getWebhookInfo", {}, input.fetcher ?? fetch);
}
